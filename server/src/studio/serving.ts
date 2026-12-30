// Serves a project to Studio with the game's own Rogen or Rojo, or finds the server that does already.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { get } from "node:http";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { config, log } from "../config.js";
import { StateFile } from "../own-files.js";
import { nameOf, readProject } from "./place-files.js";
import { START, isAlive, isSame, isStudio, listProcesses, pathKey, powershell, processesConnectedTo, quoted, readStarted, samePath, startedAt, type Started } from "./processes.js";

const ROGEN = "default.rogen.json";
const ROJO = "default.project.json";
/** Rojo's own, for a project that names none. */
const ROJO_PORT = 34872;
/** In the state folder: the servers Tart started. */
const RECORD = "serving.json";
const outputOf = (project: string) => join(config.stateDir, `serving-${createHash("sha256").update(pathKey(project)).digest("hex").slice(0, 8)}.log`);
const LOOK_EVERY_MS = 50;
const ANSWERS_WITHIN_MS = 1_000;

/** Which project a chat means, for the bridge, which knows neither its folder nor its tools. */
export interface Project {
	/** Its default.rogen.json, or its .project.json. */
	config: string;
	/** Where that chat finds its tools. */
	tools?: string;
}

export interface Serving {
	port: number;
	/** What the server calls the project. */
	name: string;
}

interface Server extends Serving, Started {
	config: string;
	/** The windows it was started for, by their sessions. */
	windows: string[];
}

/** A linked worktree has the name of the project it was cut from, and other files. */
export function isWorktree(project: string): boolean {
	for (let at = dirname(project); ; at = dirname(at)) {
		const git = join(at, ".git");
		if (existsSync(git)) return statSync(git).isFile();
		if (at === dirname(at)) return false;
	}
}

/** The project that `asked` means to a client in `folder`, or the nearest one there or above. Its files may never have been written: Rogen does that as it serves. */
export function findServable(asked?: string, folder = process.cwd(), by = "tart.sync"): Project | undefined {
	const inFolder = (at: string) => [ROGEN, ROJO].map((name) => join(at, name)).find((path) => existsSync(path));
	const tools = process.env.PATH;
	if (asked !== undefined) {
		const path = resolve(folder, asked);
		if (/^[\\/]{2}/.test(path)) throw new Error(`"${asked}" is on the network, and ${by} takes projects of this computer`);
		const found = existsSync(path) && statSync(path).isDirectory() ? inFolder(path) : /\.(project|rogen)\.json$/i.test(path) && existsSync(path) ? path : undefined;
		if (!found) throw new Error(`There is no Rojo or Rogen project at ${path}`);
		return { config: found, tools };
	}
	const named = process.env.TART_PROJECT && resolve(process.env.TART_PROJECT);
	// Rogen writes that one itself.
	if (named) return { config: (basename(named) === ROJO && inFolder(dirname(named))) || named, tools };
	for (let at = resolve(folder); ; at = dirname(at)) {
		const found = inFolder(at);
		if (found) return { config: found, tools };
		if (at === dirname(at)) return undefined;
	}
}

/** The name of the project that a Rojo server on this port serves, if there is one. */
export function askRojo(port: number): Promise<string | undefined> {
	return new Promise((done) => {
		const request = get({ host: "127.0.0.1", port, path: "/api/rojo", timeout: ANSWERS_WITHIN_MS }, (reply) => {
			const parts: Buffer[] = [];
			reply.on("data", (part: Buffer) => parts.push(part));
			reply.on("end", () => done(textAfter(Buffer.concat(parts), "projectName")));
			reply.on("error", () => done(undefined));
		});
		request.on("timeout", () => request.destroy());
		request.on("error", () => done(undefined));
	});
}

/** The text that a map packed as MessagePack has under `name`: https://github.com/msgpack/msgpack/blob/master/spec.md */
function textAfter(packed: Buffer, name: string): string | undefined {
	const found = packed.indexOf(name);
	if (found < 0) return undefined;
	const at = found + name.length;
	const kind = packed[at]!;
	const [size, from] = kind >> 5 === 0b101 ? [kind & 31, at + 1] : kind === 0xd9 ? [packed[at + 1]!, at + 2] : kind === 0xda ? [packed.readUInt16BE(at + 1), at + 3] : [0, at];
	return size > 0 ? packed.toString("utf8", from, from + size) : undefined;
}

const freePort = () =>
	new Promise<number>((done, fail) => {
		const probe = createServer();
		probe.once("error", fail);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as { port: number };
			probe.close(() => done(port));
		});
	});

/** Runs a command in `folder` that outlives this bridge, with all it says going to `output`. */
async function startApart(command: string, folder: string, output: string, tools: string | undefined): Promise<Started> {
	if (process.platform !== "win32") {
		const file = openSync(output, "w");
		const child = spawn("/bin/sh", ["-c", `exec ${command}`], { cwd: folder, detached: true, stdio: ["ignore", file, file], env: { ...process.env, PATH: tools } });
		closeSync(file);
		await new Promise((done, fail) => child.once("spawn", done).once("error", fail));
		child.unref();
		return { id: child.pid!, started: Date.now() };
	}
	// The paths go in as variables: cmd reads a & or a % in its own line as more than text.
	const answer = await powershell(`$variables = [string[]](Get-ChildItem env: | Where-Object Name -notin 'Path', 'TART_SAYS' | ForEach-Object { $_.Name + '=' + $_.Value }) + ${quoted(`Path=${tools ?? process.env.PATH ?? ""}`)} + ${quoted(`TART_SAYS=${output}`)}
$hidden = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; CreateFlags = [uint32]16; EnvironmentVariables = [string[]]$variables }
$with = @{ CommandLine = ${quoted(`cmd /d /c ${command} > "%TART_SAYS%" 2>&1`)}; CurrentDirectory = ${quoted(folder)}; ProcessStartupInformation = $hidden }
${START}`);
	return readStarted(answer);
}

/** Ends a server that Tart started, with whatever it started itself, and nothing that has its number by now. */
async function endTree(server: Started): Promise<void> {
	const { id } = server;
	if (process.platform !== "win32") process.kill(-id);
	else if (isSame(server, { id, started: await startedAt(id) })) await powershell(`$null = taskkill /PID ${id} /T /F`);
}

/** Whether a Studio is connected to this port. Rogen is as well, for as long as it serves. */
async function hasStudio(port: number): Promise<boolean> {
	if (process.platform !== "win32") return true;
	const [connected, processes] = await Promise.all([processesConnectedTo(port), listProcesses()]);
	const ids = new Set(connected.values());
	return processes.some((each) => isStudio(each) && ids.has(each.id));
}

/** What serving does to the machine and asks of it, for tests to stand in for. */
export const machine = { startApart, endTree, askRojo, freePort, isAlive, hasStudio, startsWithinMs: 60_000 };

interface Said {
	serving?: { project: string; port: number; alreadyRunning?: boolean };
	diagnostics?: { severity: string; code: string; message: string }[];
}

/** What has come of a server that was started, once it is known. */
interface Outcome {
	serving?: Serving;
	/** It was there before, so it's somebody else's. */
	isTheirs?: boolean;
	isPortTaken?: boolean;
	failure?: string;
}

function readRogen(said: string, isOver: boolean): Outcome {
	const lines = said.split("\n").flatMap((line) => {
		try {
			return [JSON.parse(line) as Said];
		} catch {
			return [];
		}
	});
	const serving = lines.find((line) => line.serving)?.serving;
	if (serving) return { serving: { port: serving.port, name: serving.project }, isTheirs: serving.alreadyRunning };
	if (!isOver) return {};
	const errors = lines.flatMap(({ diagnostics }) => diagnostics ?? []).filter(({ severity }) => severity === "error");
	return { failure: errors.map(({ message }) => message).join("\n") || said, isPortTaken: errors.some(({ code }) => code === "serve.portTaken") };
}

export class Servers {
	private readonly servers = new StateFile<Server[]>(RECORD, []);
	private readonly starting = new Map<string, Promise<Serving>>();

	constructor(private readonly on: typeof machine = machine) {}

	/** The server of this project: the one there is, or a new one. */
	serve(project: Project): Promise<Serving> {
		const own = pathKey(project.config);
		const work = this.starting.get(own) ?? this.find(project).finally(() => this.starting.delete(own));
		this.starting.set(own, work);
		return work;
	}

	private async find(project: Project): Promise<Serving> {
		const mine = this.servers.read().find((server) => samePath(server.config, project.config));
		// Its number can be some other process's by now, and its port another project's.
		if (mine && this.on.isAlive(mine.id) && (await this.on.askRojo(mine.port)) === mine.name) return { port: mine.port, name: mine.name };
		// It says itself when another of its kind serves this very project.
		if (basename(project.config).endsWith(".rogen.json")) return this.start(project, "rogen");
		const { servePort: port = ROJO_PORT } = readProject(project.config);
		const name = await this.on.askRojo(port);
		if (name === nameOf(project.config) && !isWorktree(project.config)) return { port, name };
		return this.start(project, "rojo", name === undefined ? port : await this.on.freePort());
	}

	private async start(project: Project, tool: "rogen" | "rojo", port?: number): Promise<Serving> {
		const file = basename(project.config);
		if (/["%!&|<>^\n]/.test(file)) throw new Error(`Tart can't serve a project file with that name: ${file}`);
		mkdirSync(config.stateDir, { recursive: true });
		const output = outputOf(project.config);
		rmSync(output, { force: true });
		const command = `${tool} serve "${file}"${tool === "rogen" ? " --json" : ""}${port === undefined ? "" : ` --port ${port}`}`;
		const started = await this.on.startApart(command, dirname(project.config), output, project.tools);
		const look = async (): Promise<Outcome> => {
			const isOver = !this.on.isAlive(started.id);
			const said = existsSync(output) ? readFileSync(output, "utf8") : "";
			if (tool === "rogen") return readRogen(said, isOver);
			if (isOver) return { failure: said };
			const name = await this.on.askRojo(port!);
			return name === undefined ? {} : { serving: { port: port!, name } };
		};
		for (const until = Date.now() + this.on.startsWithinMs; Date.now() < until; await sleep(LOOK_EVERY_MS)) {
			const { serving, isTheirs, isPortTaken, failure } = await look();
			if (serving) return isTheirs ? serving : this.keep(project, serving, started);
			if (isPortTaken && port === undefined) return this.start(project, tool, await this.on.freePort());
			if (failure !== undefined) throw new Error(`${tool} can't serve ${project.config}: ${failure.trim().slice(-1_000) || "it ended without a word"}`);
		}
		await this.on.endTree(started);
		throw new Error(`${tool} serve didn't get ${project.config} up in ${this.on.startsWithinMs / 1_000} s`);
	}

	private keep(project: Project, serving: Serving, started: Started): Serving {
		this.servers.write([...this.servers.read().filter((server) => !samePath(server.config, project.config)), { ...serving, ...started, config: project.config, windows: [] }]);
		log(`serving ${project.config} on port ${serving.port}`);
		return serving;
	}

	/** Notes that this window uses the server, if it is one of Tart's. */
	usedBy(project: string, window: string): void {
		const servers = this.servers.read();
		const mine = servers.find((server) => samePath(server.config, project));
		if (!mine || mine.windows.includes(window)) return;
		mine.windows.push(window);
		this.servers.write(servers);
	}

	/** Ends those of Tart's whose windows have all closed, unless some other Studio uses them. */
	async endUnused(isOpen: (window: string) => boolean): Promise<void> {
		for (const server of this.servers.read()) {
			if (server.windows.length === 0 || server.windows.some(isOpen)) continue;
			if (this.on.isAlive(server.id)) {
				if (await this.on.hasStudio(server.port)) continue;
				await this.on.endTree(server);
				log(`stopped serving ${server.config}: its windows are closed`);
			}
			rmSync(outputOf(server.config), { force: true });
			this.servers.write(this.servers.read().filter((each) => !isSame(each, server)));
		}
	}
}
