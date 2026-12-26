#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { WebSocket, WebSocketServer } from "ws";
import { BridgeLink, RefusedError, type Attempt } from "./bridge-link.js";
import { build } from "./build-stamp.js";
import { config, log } from "./config.js";
import { loadOrCreateToken } from "./auth.js";
import { initProject, refreshProject } from "./init.js";
import { Manifest } from "./manifest.js";
import { SessionRegistry } from "./bridge/registry.js";
import { startBridge } from "./bridge/server.js";
import { TartCloseCode } from "./protocol.js";
import { localService, startMcp, type ToolService } from "./mcp.js";
import { connectProxy, stopBridge } from "./proxy.js";
import { isApplyingServerUpdate } from "./server-update.js";
import { nextCallId } from "./bridge/calls.js";
import { isAlive, sleep } from "./studio/processes.js";
import { findServable } from "./studio/serving.js";

const CONNECT_DELAY_MS = 100;
const TURN_CHECK_MS = 50;
const SPAWN_CONNECT_ATTEMPTS = 50;
// A bridge that restarts itself is back within about a second, so give it that before starting another.
const RETURN_CONNECT_ATTEMPTS = 15;
const WMI_SPAWN_TIMEOUT_MS = 15_000;
const BUILD_CHECK_MS = 5_000;
/** For the next bridge to load, before the one that started it makes way. */
const LOADS_WITHIN_MS = 3_000;

/** Runs only the WebSocket bridge on ws://127.0.0.1:<port>, independent of any MCP client's stdio, once process `before` is gone. */
async function runBridgeDaemon(before?: number): Promise<void> {
	while (before && isAlive(before)) await sleep(TURN_CHECK_MS);
	loadOrCreateToken();
	const manifest = new Manifest();
	manifest.load();
	const registry = new SessionRegistry(manifest);
	const local = localService(registry);

	let bridge: WebSocketServer;
	try {
		bridge = await startBridge(registry, local);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
			// Another bridge already owns the port — nothing to do.
			process.exit(0);
		}
		throw err;
	}

	log(`bridge daemon pid ${process.pid} ready on ws://${config.host}:${config.port}`);

	const endRestarts = restartOnNewBuild(registry, bridge);
	registry.once("stop", (asker: WebSocket) => {
		log("asked to stop");
		const next = endRestarts();
		bridge.close(async () => {
			await endProcess(next);
			process.exit(0);
		});
		for (const client of bridge.clients) if (client !== asker) client.terminate();
		asker.close(TartCloseCode.Stopping);
	});
}

/** One that waits to take over would do so just when the user wants none. */
async function endProcess(starting: Promise<number | undefined> | undefined): Promise<void> {
	const id = await starting;
	if (!id) return;
	try {
		process.kill(id);
	} catch {
		// it has ended by itself
	}
}

/**
 * Only the bridge decides when it restarts: it alone knows whether a playtest is running, and the
 * sessions sharing it can be from different builds. Starting the next takes seconds on Windows, more than the
 * sessions wait before they start one themselves, so this one answers until that is done. Returns how to end this, which
 * gives the process id of a next one that was started already.
 */
function restartOnNewBuild(registry: SessionRegistry, bridge: WebSocketServer): () => Promise<number | undefined> | undefined {
	let next: Promise<number | undefined> | undefined;
	let isOver = false;
	const isInUse = () => registry.isBusy() || isApplyingServerUpdate();
	const timer = setInterval(async () => {
		if (!build.isReplaced() || isInUse()) return;

		clearInterval(timer);
		log("dist/ holds a different build — restarting the bridge");
		next = spawnBridgeDaemon(process.pid);
		await next;
		await sleep(LOADS_WITHIN_MS);
		while (isInUse()) await sleep(TURN_CHECK_MS);
		if (isOver) return;
		bridge.once("close", () => process.exit(0));
		bridge.close();
		for (const client of bridge.clients) client.terminate();
	}, BUILD_CHECK_MS);
	return () => {
		isOver = true;
		clearInterval(timer);
		return next;
	};
}

// `detached` alone isn't enough on Windows: MCP hosts end a conversation by killing its whole process
// tree, which includes the bridge. A process created through WMI has no parent in that tree.
const WMI_SPAWN_SCRIPT = `
$ErrorActionPreference = 'Stop'
$variables = [string[]](Get-ChildItem env: | Where-Object Name -ne 'TART_BRIDGE_COMMAND' | ForEach-Object { $_.Name + '=' + $_.Value })
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = $variables }
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:TART_BRIDGE_COMMAND; ProcessStartupInformation = $startup }
if ($result.ReturnValue -ne 0) { throw "Win32_Process.Create returned $($result.ReturnValue)" }
$result.ProcessId
`;

async function spawnBridgeOutsideTree(entry: string, args: string[]): Promise<number> {
	const { stdout } = await promisify(execFile)(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-Command", WMI_SPAWN_SCRIPT],
		{
			env: { ...process.env, TART_BRIDGE_COMMAND: `"${process.execPath}" "${entry}" ${args.join(" ")}` },
			timeout: WMI_SPAWN_TIMEOUT_MS,
			windowsHide: true,
		},
	);
	log(`spawned Tart bridge daemon outside the client's process tree (pid ${stdout.trim()})`);
	return Number(stdout);
}

/** One that comes after another waits for that one's process to end. Gives its own process id. */
async function spawnBridgeDaemon(before?: number): Promise<number | undefined> {
	const entry = fileURLToPath(import.meta.url);
	const args = ["--bridge", ...(before ? [String(before)] : [])];
	if (process.platform === "win32") {
		try {
			return await spawnBridgeOutsideTree(entry, args);
		} catch (err) {
			log("couldn't start the bridge through WMI, starting it as a child instead:", (err as Error).message);
		}
	}
	const child = spawn(process.execPath, [entry, ...args], {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
		env: process.env,
	});
	child.unref();
	log(`spawned detached Tart bridge daemon (pid ${child.pid ?? "?"})`);
	return child.pid;
}

async function connectWithin(attempts: number, onLost: () => void): Promise<ToolService> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await connectProxy(onLost);
		} catch (err) {
			if (attempt >= attempts) throw err;
			await new Promise((resolve) => setTimeout(resolve, CONNECT_DELAY_MS));
		}
	}
}

/**
 * Every MCP client spawns its own Tart process, while one detached --bridge daemon owns the port, so
 * Studio stays connected when a client restarts. This finds that daemon, or starts it, or stands in for it.
 */
async function attachToBridge({ again, onLost }: Attempt, serveHere: () => Promise<ToolService>): Promise<ToolService> {
	try {
		return await connectWithin(again && config.autoDaemon ? RETURN_CONNECT_ATTEMPTS : 1, onLost);
	} catch (err) {
		if (err instanceof RefusedError) throw err;
		// Nothing is listening yet.
	}
	if (config.autoDaemon) {
		try {
			await spawnBridgeDaemon();
			return await connectWithin(SPAWN_CONNECT_ATTEMPTS, onLost);
		} catch (err) {
			log("couldn't reach a detached bridge daemon, serving the bridge from this process:", (err as Error).message);
		}
	}
	return serveHere();
}

/** A game's AGENTS.md that can't be read or written is no reason not to start. */
function refreshed(): string | undefined {
	try {
		return refreshProject(process.cwd());
	} catch (err) {
		log("left Tart's block in AGENTS.md as it is:", (err as Error).message);
		return undefined;
	}
}

async function main(): Promise<void> {
	if (process.argv[2] === "init") {
		try {
			console.log(initProject(process.argv[3] ?? "."));
		} catch (err) {
			console.error((err as Error).message);
			process.exitCode = 1;
		}
		return;
	}
	if (process.argv.includes("--stop-bridge")) {
		loadOrCreateToken();
		console.log(await stopBridge());
		return;
	}
	const asked = process.argv.indexOf("--bridge");
	if (asked > 0) {
		await runBridgeDaemon(Number(process.argv[asked + 1]));
		return;
	}

	loadOrCreateToken();

	const manifest = new Manifest();
	manifest.load();
	const registry = new SessionRegistry(manifest);
	const local = localService(registry);

	const project = config.autoSync && !config.disabledTools.has("sync") ? findServable() : undefined;
	const link = new BridgeLink(async (attempt) => {
		const bridge = await attachToBridge(attempt, async () => {
			await startBridge(registry, local);
			return local;
		});
		// Each bridge anew, as none remembers what the one before was told.
		if (project) bridge.call("sync", { ...project, unasked: true }, undefined, undefined, { id: nextCallId(), again: false, process: process.pid }).catch((err: Error) => log("couldn't have this project synced by itself:", err.message));
		return bridge;
	});
	await startMcp(link, refreshed());
	log(`token at ${config.tokenPath}${config.listOfflineTools ? `, cached tools at ${config.manifestPath}` : ""}`);

	const shutdown = () => process.exit(0);
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	// All that some clients do to end a session, and all that is left of one that was killed.
	process.stdin.once("end", shutdown);
}

main().catch((err) => {
	log("failed to start:", err);
	process.exit(1);
});
