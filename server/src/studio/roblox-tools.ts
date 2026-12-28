import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ProgressUpdate } from "../bridge/session.js";
import type { OpenWindow } from "../bridge/windows.js";
import { ROBLOX_CALL_MS } from "../codemode/plugin-tools.js";
import { findArgumentProblem, searchCatalog, signatureOf, summarize } from "../codemode/schema-to-ts.js";
import { config, log, robloxFolder } from "../config.js";
import { untilAborted, type CallLimits } from "../limits.js";
import { errorResult, textOf } from "../results.js";

const START_MS = 20_000;
/** An agent that used it once tends to use it again soon, and a start costs less than keeping it all day. */
const IDLE_MS = 5 * 60_000;
const LEAVE_MS = 2_000;
const END_TREE = fileURLToPath(new URL("./end-tree.js", import.meta.url));
const MAX_LISTED_SUMMARY = 110;

/** Tart does these itself, in fewer words. They work, but the list only names them. */
const TART_HAS: ReadonlySet<string> = new Set([
	"character_navigation", "execute_luau", "get_console_output", "get_studio_state", "inspect_instance", "list_roblox_studios", "multi_edit", "screen_capture",
	"script_grep", "script_read", "script_search", "search_game_tree", "start_stop_play", "user_keyboard_input", "user_mouse_input",
]);
/** These only read, or act on the open place or this computer. Any other, one Roblox adds later too, waits for the user to name it in TART_ROBLOX_TOOLS. */
const ALLOWED: ReadonlySet<string> = new Set([
	"capture_plugin_gui", "get_best_practices", "get_permissions", "get_roblox_skill", "insert_asset", "list_place", "list_plugin_actions",
	"list_plugin_guis", "list_roblox_skills", "save_place", "search_asset", "video_capture", "wait_job_finished",
]);
/** What the user turned off when they turned off that tool of Tart's. */
const SAME_AS: ReadonlyMap<string, string> = new Map([["open_place", "open"], ["close_place", "close"], ["upload_image", "upload_image"], ["store_image", "upload_image"]]);

export interface Launch {
	command: string;
	args: string[];
}

export interface RobloxCall {
	/** Left out, the tools are listed. */
	tool?: string;
	args?: Record<string, unknown>;
	/** What the agent asked `tart.help` for, instead of a call. */
	help?: string;
	full?: boolean;
	/** The window it is for, as Tart knows it, or why there is none. Left out, the only one there is. */
	window?: Place | string;
	/** All that are connected to Tart. */
	windows?: Place[];
}

type Place = Pick<OpenWindow, "name" | "placeId">;

interface RobloxStudio {
	id: string;
	/** Null for one that doesn't answer, or has no place open. */
	name: string | null;
	placeId?: number;
	mode?: string;
}

interface Running {
	client: Client;
	tools: Tool[];
}

interface Server {
	ready: Promise<Running>;
	isStopped: boolean;
	/** There as soon as its process is, long before it is ready. */
	close?: () => Promise<void>;
}

/** As https://create.roblox.com/docs/studio/mcp gives it. */
function robloxServer(): Launch {
	const command = process.platform === "win32" ? robloxFolder("mcp.bat") : "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP";
	if (!existsSync(command)) throw new Error(`Roblox's own MCP server comes with Studio, and isn't at ${command}`);
	return { command, args: [] };
}

/** Its tools as an agent calls them: the window is found for them, and `datamodel_type` has a default. */
function asShown(tool: Tool): Tool {
	const { studio_id: _, ...properties } = (tool.inputSchema.properties ?? {}) as Record<string, object>;
	const required = (tool.inputSchema.required ?? []).filter((name) => name !== "studio_id" && name !== "datamodel_type");
	return { ...tool, name: `roblox.${tool.name}`, inputSchema: { ...tool.inputSchema, properties, required } };
}

function dataModelOf(tool: Tool): string | undefined {
	const choices = (tool.inputSchema.properties?.datamodel_type as { enum?: string[] } | undefined)?.enum ?? [];
	return choices.includes("Edit") ? "Edit" : choices[0];
}

function listOf(tools: readonly Tool[], isOff: (name: string) => boolean): string {
	const shown = tools.filter(({ name }) => !TART_HAS.has(name) && !isOff(name));
	const off = tools.map(({ name }) => name).filter(isOff);
	const better = tools.map(({ name }) => name).filter((name) => TART_HAS.has(name));
	return [
		'What Roblox\'s own server in Studio adds. Call one as tart.roblox.<tool>(args), and read its arguments with tart.help("roblox.<tool>").',
		...shown.map(({ name, description }) => `${name}: ${summarize(description, MAX_LISTED_SUMMARY)}`).sort(),
		...(better.length > 0 ? [`Better done with Tart's own tools: ${better.sort().join(", ")}`] : []),
		...(off.length > 0 ? [`Off until the user names them in TART_ROBLOX_TOOLS: ${off.sort().join(", ")}`] : []),
	].join("\n");
}

export interface RobloxOptions {
	launch?: () => Launch;
	/** Named by the user in TART_ROBLOX_TOOLS. */
	allowed?: ReadonlySet<string>;
	/** Tart's own that are turned off. */
	disabled?: ReadonlySet<string>;
	idleMs?: number;
	listMs?: number;
	leaveMs?: number;
}

const couldNotEnd = (problem: unknown) => log("couldn't end Roblox's MCP server:", problem);

/**
 * On Windows the server runs below the cmd.exe of mcp.bat, so whoever ends only that leaves a server that hangs. A helper
 * that outlives Tart ends all of it, as MCP clients kill Tart 2 s after they end its input.
 */
async function endTree(child: ChildProcess | undefined, from: number, leaveMs: number): Promise<void> {
	// Until Node has seen it exit, nothing else can have its number.
	if (!child?.pid || child.exitCode !== null || child.signalCode !== null || process.platform !== "win32") return;
	const left = new Promise<boolean>((resolve) => child.once("exit", () => resolve(true)));
	const helper = spawn(process.execPath, [END_TREE, JSON.stringify({ id: child.pid, from, until: Date.now(), leaveMs })], { detached: true, stdio: "ignore", windowsHide: true });
	const ended = new Promise<unknown>((resolve) => helper.once("exit", resolve).once("error", resolve));
	child.stdin?.end();
	if (await Promise.race([left, wait(leaveMs, false, { ref: false })])) return void helper.kill();
	const problem = await ended;
	if (problem !== 0) couldNotEnd(problem);
}

/** What a window is called without the place id or the file extension that only one of the two sides shows. */
const bareName = (name: string) => name.replace(/ \(placeId: \d+\)$/, "").replace(/\.rbxlx?$/, "");

/** Only where neither is published does the name tell: a local file may be called like a published place. */
function isSame(a: Place, b: Place): boolean {
	return [a, b].some(({ placeId }) => /^\d+$/.test(placeId)) ? a.placeId === b.placeId : bareName(a.name) === bareName(b.name);
}

const placeIn = ({ name, placeId }: RobloxStudio): Place | undefined => (name ? { name, placeId: placeId ? String(placeId) : "" } : undefined);
const hasNoPlace = ({ name, mode }: RobloxStudio) => !name && mode === "Unavailable";

/**
 * Roblox's own MCP server, for what only it can do: save the place, search and insert assets, generate them, record
 * video. It runs as a child of this chat's process from the first call that needs it until none has for a while.
 */
export class RobloxTools {
	private readonly launch: () => Launch;
	private readonly allowed: ReadonlySet<string>;
	private readonly disabled: ReadonlySet<string>;
	private readonly idleMs: number;
	private readonly listMs: number;
	private readonly leaveMs: number;
	private server: Server | undefined;
	private calls = 0;
	private idle: NodeJS.Timeout | undefined;

	constructor({ launch = robloxServer, allowed = config.robloxTools, disabled = config.disabledTools, idleMs = IDLE_MS, listMs = START_MS, leaveMs = LEAVE_MS }: RobloxOptions = {}) {
		this.launch = launch;
		this.allowed = allowed;
		this.disabled = disabled;
		this.idleMs = idleMs;
		this.listMs = listMs;
		this.leaveMs = leaveMs;
	}

	async call(asked: RobloxCall, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits): Promise<CallToolResult> {
		clearTimeout(this.idle);
		this.calls += 1;
		try {
			return await this.answer(asked, onProgress, limits?.signal);
		} catch (err) {
			return errorResult(((limits?.signal.aborted ? limits.signal.reason : err) as Error).message);
		} finally {
			this.calls -= 1;
			if (this.calls === 0) this.idle = setTimeout(() => void this.stop(), this.idleMs).unref();
		}
	}

	async stop(): Promise<void> {
		clearTimeout(this.idle);
		const server = this.server;
		if (!server) return;
		this.server = undefined;
		server.isStopped = true;
		await server.close?.().catch(() => {});
	}

	private async answer({ tool: name, args = {}, help, full, window, windows }: RobloxCall, onProgress?: (update: ProgressUpdate) => void, signal?: AbortSignal): Promise<CallToolResult> {
		const { client, tools } = await (signal ? untilAborted(this.started(), signal) : this.started());
		const isOff = (each: string) => !TART_HAS.has(each) && !ALLOWED.has(each) && !this.allowed.has(each);
		if (help || !name) {
			const offered = tools.filter((each) => !this.isTurnedOff(each.name));
			if (!help) return { content: [{ type: "text", text: listOf(offered, isOff) }] };
			const shown = offered.map(asShown).map((each, at) => (isOff(offered[at]!.name) ? { ...each, description: `(Off until named in TART_ROBLOX_TOOLS) ${each.description ?? ""}` } : each));
			return { content: [{ type: "text", text: searchCatalog(shown, help, full) }] };
		}

		const tool = tools.find((candidate) => candidate.name === name);
		if (!tool) return errorResult(`Roblox's server has no ${name}. tart.help("roblox") lists what it has.`);
		if (this.isTurnedOff(name)) return errorResult(`Some of Tart's own tools are turned off here, and with them Roblox's that do the same, such as ${name}.`);
		if (isOff(name)) return errorResult(`${name} may do more than read or change the open place, so it is off until the user adds it to TART_ROBLOX_TOOLS in Tart's MCP settings. Ask them first.`);
		if (typeof args !== "object" || args === null || Array.isArray(args)) return errorResult(`tart.roblox.${name} takes one options object. Use tart.${signatureOf(asShown(tool))}`);
		const { studio_id: given, ...own } = args;
		const problem = findArgumentProblem(asShown(tool), own);
		if (problem) return errorResult(`tart.roblox.${name} ${problem}. Use tart.${signatureOf(asShown(tool))}`);

		const takes = (key: string) => key in (tool.inputSchema.properties ?? {});
		const sent = { ...own };
		if (takes("datamodel_type")) sent.datamodel_type ??= dataModelOf(tool);
		if (takes("studio_id")) sent.studio_id = given ?? (await this.studioOf(client, window, windows, signal));

		const options: RequestOptions = { signal, timeout: ROBLOX_CALL_MS, resetTimeoutOnProgress: true, onprogress: (update) => onProgress?.(update) };
		try {
			return (await client.callTool({ name, arguments: sent }, undefined, options)) as CallToolResult;
		} catch (err) {
			const unsure = tool.annotations?.readOnlyHint ? "" : ". It may have run all the same, so look before you call it again";
			throw new Error(`Roblox's server didn't answer ${name}: ${(err as Error).message}${unsure}`);
		}
	}

	/** It would give back what the user took away, so naming it in TART_ROBLOX_TOOLS doesn't help. */
	private isTurnedOff(name: string): boolean {
		return (this.disabled.size > 0 && TART_HAS.has(name)) || this.disabled.has(SAME_AS.get(name) ?? "");
	}

	/** Asked anew each time, as a window gets another id whenever its place closes. */
	private async studioOf(client: Client, window: RobloxCall["window"], windows: Place[] = [], signal?: AbortSignal): Promise<string> {
		if (typeof window === "string") throw new Error(window);
		let text: string;
		try {
			text = textOf(((await client.callTool({ name: "list_roblox_studios", arguments: {} }, undefined, { signal, timeout: this.listMs })) as CallToolResult).content);
		} catch (err) {
			// It answers this at once, so it hangs. The next call gets a new one.
			if (!signal?.aborted && this.calls === 1) void this.stop();
			throw new Error(`Roblox's server didn't list its windows: ${(err as Error).message}`);
		}
		let studios: RobloxStudio[];
		try {
			studios = (JSON.parse(text) as { studios: RobloxStudio[] }).studios;
		} catch {
			throw new Error(`Roblox's server couldn't list its windows: ${text}`);
		}
		if (studios.length === 0) {
			throw new Error('Roblox\'s server sees no Studio window with a place open. Ask the user to turn on "Enable Studio as MCP server" in the Assistant panel\'s MCP settings.');
		}
		const matches = studios.filter((studio) => {
			const place = placeIn(studio);
			return place && (!window || isSame(place, window));
		});
		const silent = studios.filter((studio) => !placeIn(studio) && !hasNoPlace(studio)).length;
		const alike = window ? windows.filter((other) => isSame(other, window)).length : 0;
		// A window that didn't answer could be the one that is meant, unless Tart knows of just one like it.
		if (matches.length === 1 && (window ? alike <= 1 : silent === 0)) return matches[0]!.id;
		const which = matches.length === 0 ? `none of them is ${window ? window.name : "known to have a place open"}` : matches.length > 1 ? "it could be more than one of them" : alike > 1 ? `${alike} that Tart knows are called ${window!.name}` : "it may not be the one that answered";
		const unanswered = silent > 0 ? `. ${silent} of them did not answer, so it may be ${silent > 1 ? "one of those" : "that one"}` : "";
		const listed = studios.map((studio) => `${studio.name || (hasNoPlace(studio) ? "(no place open)" : "(did not answer)")} = ${studio.id}`);
		throw new Error(`Roblox's server lists these windows, and ${which}${unanswered}. Pass one's id as studio_id: ${listed.join("; ")}`);
	}

	private started(): Promise<Running> {
		if (this.server) return this.server.ready;
		const server = { isStopped: false } as Server;
		const ended = () => {
			if (this.server === server) this.server = undefined;
		};
		this.server = server;
		server.ready = this.start(server, ended);
		server.ready.catch(ended);
		return server.ready;
	}

	private async start(server: Server, ended: () => void): Promise<Running> {
		const { command, args } = this.launch();
		// Only a chat that needs them pays for loading these.
		const [{ Client }, { StdioClientTransport }] = await Promise.all([import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/stdio.js")]);
		if (server.isStopped) throw new Error("Roblox's MCP server didn't start: the chat ended");
		const running: Running = { client: new Client({ name: "tart", version: "0.1.0" }, { listChanged: { tools: { onChanged: (_err, tools) => void (running.tools = tools ?? running.tools) } } }), tools: [] };
		running.client.onclose = ended;
		const transport = new StdioClientTransport({ command, args, stderr: "ignore" });
		const close = transport.close.bind(transport);
		let closing: Promise<void> | undefined;
		const from = Date.now();
		// The client closes it by itself as well, when a start fails.
		transport.close = server.close = () => (closing ??= endTree(transport["_process"], from, this.leaveMs).catch(couldNotEnd).then(close));
		try {
			await running.client.connect(transport, { timeout: START_MS });
			running.tools = (await running.client.listTools(undefined, { timeout: START_MS })).tools;
		} catch (err) {
			await running.client.close().catch(() => {});
			throw new Error(`Roblox's MCP server didn't start: ${(err as Error).message}`);
		}
		return running;
	}
}
