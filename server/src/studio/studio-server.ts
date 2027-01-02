import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Playtest } from "../bridge/playtest.js";
import type { SessionRegistry } from "../bridge/registry.js";
import type { Session } from "../bridge/session.js";
import type { OpenWindow } from "../bridge/windows.js";
import { robloxFolder } from "../config.js";
import { untilAborted, type CallLimits } from "../limits.js";
import { textOf } from "../results.js";

/** Where https://create.roblox.com/docs/studio/mcp has it. Tests stand in for it. */
export const studioServer = {
	command: process.platform === "win32" ? robloxFolder("mcp.bat") : "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP",
	args: [] as string[],
	/** Has a file for each account that used Studio here. */
	settings: robloxFolder("AssistantSettings"),
	/** For 2 s after it starts it can list no window, or one without its name. */
	listedWithinMs: 8_000,
	lookEveryMs: 100,
};
const ANSWERS_WITHIN_MS = 20_000;
export const TURN_IT_ON = 'Ask the user to turn on "Enable Studio as MCP server" in the MCP settings of Studio\'s Assistant panel';

/** Whether every account that chose has it off. False when that can't be told, as Studio documents none of this. */
export function isTurnedOff(): boolean {
	try {
		const chosen = readdirSync(studioServer.settings)
			.map((name) => (JSON.parse(readFileSync(join(studioServer.settings, name), "utf8")) as { "mcp-server"?: { enabled?: unknown } })["mcp-server"]?.enabled)
			.filter((enabled) => enabled !== undefined);
		return chosen.length > 0 && chosen.every((enabled) => enabled === false);
	} catch {
		return false;
	}
}

type Place = Pick<OpenWindow, "name" | "placeId">;

interface Listed {
	id: string;
	/** Null for one that hasn't answered, or has no place open. */
	name: string | null;
	placeId?: number;
	mode?: string;
}

export const isPublished = ({ placeId }: Pick<Place, "placeId">) => /^[1-9]\d*$/.test(placeId);
const bareName = (name: string) => name.replace(/\.rbxlx?$/i, "");

/** As far as the server tells places apart. */
const isAlike = (a: Place, b: Place) => (isPublished(a) || isPublished(b) ? a.placeId === b.placeId : bareName(a.name) === bareName(b.name));
const placeOf = ({ name, placeId }: Listed): Place => ({ name: name ?? "", placeId: String(placeId ?? 0) });

/** Roblox's own MCP server, which comes with Studio, held to one window. It does what no plugin can: save a local file, and record video. */
export class StudioServer {
	private constructor(private readonly client: Client, private readonly pid: number | null, private studio: string) {}

	static async connect(window: Session, registry: SessionRegistry, limits?: CallLimits): Promise<StudioServer> {
		const place: Place = { name: window.placeName, placeId: window.placeId };
		if (registry.windows().open.filter((each) => isAlike(each, place)).length > 1) throw new Error(`${place.name} is open twice, and Studio's own server can't tell the windows apart. Close one`);
		return StudioServer.begin((server) => server.find(place, limits), limits);
	}

	/** Once it has every Studio of a playtest with several players, which may still be starting. They have no names. */
	static connectTo(test: Playtest): Promise<StudioServer> {
		return StudioServer.begin((server) => server.findAllOf(test));
	}

	private static async begin(find: (server: StudioServer) => Promise<string>, limits?: CallLimits): Promise<StudioServer> {
		const { command, args } = studioServer;
		if (!existsSync(command)) throw new Error(`Studio's own MCP server isn't at ${command}. It comes with Studio, so ask the user to update it`);
		// Nothing else in the bridge needs these.
		const [{ Client }, { StdioClientTransport }] = await Promise.all([import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/stdio.js")]);
		const client = new Client({ name: "tart", version: "0.1.0" });
		const transport = new StdioClientTransport({ command, args, stderr: "ignore" });
		const connecting = client.connect(transport, { timeout: ANSWERS_WITHIN_MS });
		const server = new StudioServer(client, transport.pid, "");
		try {
			await (limits ? untilAborted(connecting, limits.signal) : connecting);
			server.studio = await find(server);
			return server;
		} catch (err) {
			await server.close();
			throw err;
		}
	}

	private async find(place: Place, limits?: CallLimits): Promise<string> {
		for (const until = Date.now() + studioServer.listedWithinMs; ; await sleep(studioServer.lookEveryMs)) {
			limits?.signal.throwIfAborted();
			const studios = await this.list();
			const found = studios.filter((each) => each.name && isAlike(placeOf(each), place));
			// One that hasn't answered may be another of that name.
			const isSettled = studios.every(({ name, mode }) => name || mode === "Unavailable");
			if (found.length === 1 && isSettled) return found[0]!.id;
			if (Date.now() < until) continue;
			if (found.length > 1) throw new Error(`Studio's own server lists ${found.length} windows with ${place.name}. Close the others`);
			if (found.length === 1) throw new Error("another Studio window doesn't answer, so it isn't sure which one is meant. Ask the user to look for a dialog that is open there");
			throw new Error(`Studio's own server doesn't list ${place.name}. ${TURN_IT_ON}`);
		}
	}

	private async findAllOf(test: Playtest): Promise<string> {
		let until = Infinity;
		void test.launched().then(() => (until = Date.now() + studioServer.listedWithinMs));
		const playing = new Set<string>();
		const asked = new Set<string>();
		// Not waited for, as a window that doesn't answer would hold up the others.
		const look = async (id: string) => {
			asked.add(id);
			const state = await this.ask("get_studio_state", { studio_id: id }, studioServer.listedWithinMs).catch(() => undefined);
			if (state && /Studio Mode: Play/.test(textOf(state.content))) playing.add(id);
			else asked.delete(id);
		};
		for (;; await sleep(studioServer.lookEveryMs)) {
			for (const { id, name } of await this.list()) if (!name && !asked.has(id)) void look(id);
			const [first] = playing;
			if (first && playing.size >= test.studios) return first;
			if (!test.live) throw new Error("the playtest has ended");
			if (Date.now() >= until) throw new Error(`Studio's own server lists ${playing.size} of the playtest's ${test.studios} windows`);
		}
	}

	private async list(): Promise<Listed[]> {
		return (JSON.parse(textOf((await this.ask("list_roblox_studios", {}, ANSWERS_WITHIN_MS)).content)) as { studios: Listed[] }).studios;
	}

	private async ask(name: string, args: Record<string, unknown>, timeout: number): Promise<CallToolResult> {
		return (await this.client.callTool({ name, arguments: args }, undefined, { timeout })) as CallToolResult;
	}

	/** Its answer's data, which it gives as text. */
	async call(name: string, args: Record<string, unknown>, withinMs = ANSWERS_WITHIN_MS): Promise<Record<string, unknown>> {
		const { content, isError } = await this.ask(name, { ...args, studio_id: this.studio }, withinMs);
		const said = textOf(content);
		if (isError) throw new Error(said);
		const data = content.flatMap((block) => (block.type === "text" && block.text.startsWith("{") ? [block.text] : [])).at(-1);
		return data === undefined ? {} : (JSON.parse(data) as Record<string, unknown>);
	}

	async close(): Promise<void> {
		const ended = this.client.close().catch(() => {});
		if (process.platform !== "win32" || this.pid === null) return ended;
		// The batch file's cmd.exe ends when it's told to, but not what it started, if that hangs.
		const hangs = setTimeout(() => execFile("taskkill", ["/pid", String(this.pid), "/T", "/F"], { windowsHide: true }, () => {}), 1_000);
		await ended;
		clearTimeout(hangs);
	}
}
