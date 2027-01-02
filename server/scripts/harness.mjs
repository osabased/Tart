// An isolated server, a real stdio MCP client and a stand-in for the Studio plugin, for tests and benchmarks.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { PartJoiner } from "../dist/bridge/parts.js";
import { CARRY, peerFrame, readPeerFrame, say } from "../dist/bridge/peer-frames.js";
import { PROTOCOL_VERSION } from "../dist/protocol.js";

/** The playtest that a DataModel is part of unless it says another. */
export const PLAYTEST = "0".repeat(36);

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONNECT_TIMEOUT_MS = 10_000;
/** Studio has one id per machine for every place that was never saved. */
const UNSAVED = { placeId: "00000000-unsaved", placeName: "Unsaved Place" };
/** Studio's plugin takes a second, and then two more. Nothing here depends on how long it is, only that a window is gone for a while. */
const RETRY_MS = 250;
let nextPlaceId = 1_000;

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, what = String(check), ms = 10_000) {
	for (const deadline = Date.now() + ms; !(await check()); await wait(10)) if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
}
export const textOf = (reply) => reply.content.map((block) => block.text ?? "").join("\n");

/** The plugin's own tool definitions, as the snapshot test keeps them. */
export const pluginTools = JSON.parse(readFileSync(join(SERVER_ROOT, "plugin-tools.json"), "utf8"));

/** Outside what systems give out for port 0 and outgoing connections, or one of those could take it before the server does. */
const PORTS = { from: 20_000, to: 32_000 };

export async function freePort() {
	for (;;) {
		const port = randomInt(PORTS.from, PORTS.to);
		const isFree = await new Promise((resolve) => {
			const probe = createServer();
			probe.once("error", () => resolve(false));
			probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
		});
		if (isFree) return port;
	}
}

// With git on, every window that connects makes the server fetch from GitHub.
/** A state folder and port nothing else uses, so a run never meets the person's own Tart. */
export async function sandbox() {
	const home = mkdtempSync(join(tmpdir(), "tart-harness-"));
	const port = await freePort();
	return {
		home,
		port,
		env: { ...process.env, TART_HOME: home, TART_PORT: String(port), TART_NO_DAEMON: "1", TART_MODE: "", TART_GIT: "off", TART_AUTO_SYNC: "0", TART_FULL_RATE: "0" },
		remove: () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }),
	};
}

/** One of Tart's own servers. */
export function startClient(box, { dist = join(SERVER_ROOT, "dist"), env = {}, ...options } = {}) {
	return stdioClient(process.execPath, [join(dist, "index.js")], { ...options, env: { ...box.env, ...env } });
}

/** Spawns any server and speaks MCP to it over stdio. `endsWithInput` has `stop` end its stdin, as for one behind a shell, which killing the shell would leave running. */
export function stdioClient(file, args, { endsWithInput = false, ...options } = {}) {
	const child = spawn(file, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
	const waiting = new Map();
	const notifications = [];
	let buffered = "";
	let nextId = 1;
	let lastWords = "";
	child.stderr.on("data", (chunk) => (lastWords = (lastWords + chunk).slice(-2_000)));
	const gone = () => new Error(`the server exited (${child.signalCode ?? child.exitCode}): ${lastWords.trim() || "it said nothing"}`);
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		buffered += chunk;
		for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
			const line = buffered.slice(0, end).trim();
			buffered = buffered.slice(end + 1);
			if (!line) continue;
			const message = JSON.parse(line);
			if (message.id === undefined) {
				notifications.push(message);
				continue;
			}
			// Its answer can cross a cancel.
			const waiter = waiting.get(message.id);
			waiting.delete(message.id);
			if (message.error) waiter?.reject(new Error(message.error.message));
			else waiter?.resolve(message.result);
		}
	});

	const fail = (err) => {
		for (const { reject } of waiting.values()) reject(err);
		waiting.clear();
	};
	child.once("exit", () => fail(gone()));
	child.once("error", fail);
	child.stdin.on("error", () => {}); // its exit says more

	const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	/** The reply, which never comes once `cancel` was called on it. */
	const request = (method, params = {}) => {
		const id = nextId++;
		const reply = new Promise((resolve, reject) => {
			if (child.exitCode !== null || child.signalCode !== null) throw gone();
			waiting.set(id, { resolve, reject });
			write({ id, method, params });
		});
		const cancel = () => {
			waiting.delete(id);
			write({ method: "notifications/cancelled", params: { requestId: id } });
		};
		return Object.assign(reply, { cancel });
	};

	return {
		notifications,
		request,
		initialize: async () => {
			const result = await request("initialize", {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "harness", version: "0" },
			});
			write({ method: "notifications/initialized" });
			return result;
		},
		execute: (args) => request("tools/call", { name: "execute", arguments: args }),
		stop: () =>
			new Promise((resolve) => {
				if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return resolve();
				child.once("exit", resolve);
				if (!endsWithInput) return child.kill();
				child.stdin.end();
				setTimeout(() => child.kill(), 3_000).unref();
			}),
	};
}

/** Its tool list doesn't wait for the bridge, and the port goes to whichever process is first. */
export async function untilOwner(client) {
	await client.initialize();
	await client.execute({ code: "return tart.status();" });
}

/** Two server processes: `owner` has the bridge, and `session` goes through it. */
export async function ownerAndSession(t) {
	const box = await sandbox();
	const clients = [];
	t.after(async () => {
		await Promise.all(clients.map((client) => client.stop()));
		box.remove();
	});
	const start = (options) => {
		const client = startClient(box, options);
		clients.push(client);
		return client;
	};
	const owner = start();
	await untilOwner(owner);
	const session = start();
	await session.initialize();
	return { box, owner, session };
}

let sandboxes;
/** An agent on `service` in this process, without a client's stdio. All of them share their threads, as each takes longer to start than most scripts to run. */
export async function agentOf(service, options = {}) {
	const [{ codeModeService }, { enhancedService }, { RequestLimits }, { QuickJsExecutor }] = await Promise.all(["codemode/service", "mcp", "limits", "codemode/executor"].map((name) => import(`../dist/${name}.js`)));
	const tools = codeModeService(enhancedService(service), { executor: (sandboxes ??= new QuickJsExecutor()), ...options });
	const call = async (name, args, signal) => {
		const limits = new RequestLimits(signal);
		try {
			return await tools.call(name, args, undefined, limits);
		} finally {
			limits.close();
		}
	};
	/** `signal` aborts when the agent gives up. */
	return { call, execute: (args, signal) => call("execute", args, signal) };
}

/**
 * `options.opened` makes what opens and closes windows, which is Studio itself otherwise, and `options.syncing` what syncs them.
 *
 * A server in this process, for whatever doesn't need one to start, die or speak MCP: starting one takes half a second.
 * TART_HOME has to be set before anything of dist/ is imported, this file included, or it would use the person's own.
 */
export async function serveHere(t, options) {
	const names = ["config", "auth", "bridge/stand-ins.testing", "mcp", "bridge/server"];
	const [{ config }, { loadOrCreateToken }, { openRegistry }, { localService }, { startBridge }] = await Promise.all(names.map((name) => import(`../dist/${name}.js`)));
	if (config.stateDir !== process.env.TART_HOME) throw new Error("TART_HOME was set too late");
	config.port = 0;
	loadOrCreateToken();
	const registry = openRegistry();
	const opened = options?.opened?.(registry);
	const service = localService(registry, opened, options?.syncing?.(registry, opened));
	const bridge = await startBridge(registry, service);
	t.after(() => {
		for (const client of bridge.clients) client.terminate();
		bridge.close();
	});
	return { registry, service, bridge, box: { home: config.stateDir, port: bridge.address().port }, ...(await agentOf(service, options)) };
}

async function openSocket(box) {
	const deadline = Date.now() + CONNECT_TIMEOUT_MS;
	const tokenPath = join(box.home, "token");
	for (;;) {
		try {
			if (!existsSync(tokenPath)) throw new Error("no token yet");
			return await new Promise((resolve, reject) => {
				const socket = new WebSocket(`ws://127.0.0.1:${box.port}`);
				socket.once("open", () => resolve(socket));
				socket.once("error", reject);
			});
		} catch (err) {
			if (Date.now() > deadline) throw err;
			await wait(20);
		}
	}
}

/**
 * Connects as a Studio window. Without a `placeName` it is an unsaved place. `onCall` answers tool calls, after the
 * libraries that came along are stored, as in RunLuau.luau, and like Tool.Run may answer [result, job]. A call it was sent before gets its first answer, as in
 * Dispatch.luau. `playtest` links a DataModel of a playtest, which says hello over that link and goes on over a socket of its
 * own, as in Transport/Link.luau.
 */
export async function connectPlugin(box, { placeName, placeId, tools = pluginTools, onCall } = {}) {
	const place = placeName === undefined ? UNSAVED : { placeName, placeId: placeId ?? String(nextPlaceId++) };
	const token = () => readFileSync(join(box.home, "token"), "utf8").trim();
	const params = () => ({ token: token(), protocolVersion: PROTOCOL_VERSION, ...place, tools });
	let links = 0;
	const peers = new Map();
	const greet = async (hello) => {
		const socket = await openSocket(box);
		socket.send(hello());
		return socket;
	};
	const window = await connectSession(greet, params, onCall, (frame) => {
		const relayed = readPeerFrame(frame);
		peers.get(relayed?.number)?.(relayed);
		return relayed !== undefined;
	});
	const playtest = async ({ onCall: answer, player = 1, test = PLAYTEST, ...hello }) => {
		const number = ++links;
		const tell = (body) => window.send(peerFrame(number, body));
		let own;
		const address = new Promise((resolve) => {
			peers.set(number, ({ kind, url, body }) => {
				if (kind === "socket") resolve(url);
				else if (kind === "payload") own.emit("message", body);
			});
		});
		tell(say.opened);
		tell(say.ready(test, hello.role === "client" || hello.alsoClient ? player : undefined));
		const greetAndMove = async (said) => {
			own = new WebSocket(await address);
			await once(own, "open");
			tell(said());
			tell(say.moved);
			own.send(CARRY);
			return own;
		};
		const peer = await connectSession(greetAndMove, () => hello, answer);
		return { ...peer, close: () => tell(say.gone) };
	};
	return { ...window, playtest };
}

/** `greet` opens a socket and says hello for it, which needs the token that a new server writes first. */
async function connectSession(greet, hello, onCall, takes = () => false) {
	const sessionId = randomUUID();
	const calls = [];
	const cancelled = [];
	const heard = [];
	const libs = new Map();
	const answers = new Map();
	const asked = new Map();
	let socket;
	let largestFrame = 0;

	const run = async (id, params) => {
		const { name, arguments: args } = params;
		calls.push({ id, ...params });
		const syncs = name === "run_luau" && (args._libs !== undefined || args._libsDeleted !== undefined);
		for (const [lib, { source }] of Object.entries(args._libs ?? {})) libs.set(lib, source);
		for (const lib of args._libsDeleted ?? []) libs.delete(lib);
		if (args._defineLib) libs.set(args._defineLib.name, args._defineLib.source);
		const [result, job] = [(await onCall?.({ id, ...params })) ?? { content: [{ type: "text", text: "ok" }] }].flat();
		return { result: syncs ? { ...result, libsSynced: true } : result, job };
	};

	const connect = async () => {
		socket = await greet(() => JSON.stringify({ jsonrpc: "2.0", id: 0, method: "session/hello", params: { sessionId, ...hello() } }));
		const own = socket;
		const joiner = new PartJoiner(Infinity);
		const send = (message) => own.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
		own.on("error", () => {}); // the server is often killed first

		const accepted = new Promise((resolve, reject) => {
			own.on("message", async (raw) => {
				largestFrame = Math.max(largestFrame, raw.length);
				if (takes(raw.toString())) return;
				const whole = joiner.take(raw);
				if (!whole) return;
				const message = JSON.parse(whole.toString());
				if (message.id === 0 && message.method === undefined) {
					if (message.error) reject(new Error(message.error.message));
					else resolve(message.result);
					return;
				}
				heard.push(message);
				if (message.method === "tool/cancel") cancelled.push(message.params.id);
				if (asked.has(message.id) && message.method === undefined) {
					asked.get(message.id)(message);
					asked.delete(message.id);
				}
				if (message.method !== "tool/call") return;
				const { id, params } = message;
				if (!answers.has(id)) answers.set(id, run(id, params));
				send({ id, ...(await answers.get(id)) });
			});
		});
		return accepted;
	};
	const close = () =>
		new Promise((resolve) => {
			socket.once("close", resolve);
			socket.close();
		});

	return {
		sessionId,
		calls,
		cancelled,
		/** Every message after its welcome. */
		heard,
		libs,
		largestFrame: () => largestFrame,
		welcome: await connect(),
		send: (frame) => socket.send(frame),
		close,
		/** Of its end of the connection, by which the system knows whose it is. */
		localPort: () => socket._socket.localPort,
		/** The server's reply to a request of the plugin's own, made while it runs `call`. */
		request: (method, params, call) => {
			const id = `ask-${randomUUID()}`;
			const own = socket;
			const reply = new Promise((resolve) => asked.set(id, resolve));
			own.send(JSON.stringify({ jsonrpc: "2.0", id, method, params, call }));
			return Object.assign(reply, { cancel: () => own.send(JSON.stringify({ jsonrpc: "2.0", method: "tool/cancel", params: { id } })) });
		},
		/** Comes back after the bridge itself went away. */
		back: (ms = RETRY_MS) => wait(ms).then(connect),
		/** Loses the connection and comes back the way the plugin does: the same session, a moment later. */
		drop: async () => {
			await close();
			return { back: wait(RETRY_MS).then(connect) };
		},
	};
}
