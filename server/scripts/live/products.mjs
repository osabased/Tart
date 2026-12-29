// What compare.mjs compares: Tart, the build it is measured against and Roblox's own server, each called as an agent calls it.

import { stdioClient } from "../harness.mjs";
import { FIXTURE, IS_FIXTURE } from "./build.mjs";
import { Refused, Studio, sleep } from "./studio.mjs";

const CALL_MS = 60_000;

// As https://create.roblox.com/docs/studio/mcp gives them.
const ROBLOX_COMMAND = process.platform === "win32"
	? ["cmd.exe", ["/c", "%LOCALAPPDATA%\\Roblox\\mcp.bat"], { windowsVerbatimArguments: true, endsWithInput: true }]
	: ["/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP", [], { endsWithInput: true }];

export const bytes = (value) => Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));

async function within(ms, what, reply) {
	let timer;
	const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} didn't answer in ${ms / 1000} s`)), ms)));
	try {
		return await Promise.race([reply, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** `bill` is what an agent pays for one job: every call, with its arguments, and every reply, failed ones too. */
async function callTool(client, name, args, bill) {
	if (bill) {
		bill.calls += 1;
		bill.sent += bytes({ name, arguments: args });
	}
	const reply = await within(CALL_MS, name, client.request("tools/call", { name, arguments: args }));
	const text = (reply.content ?? []).map((block) => block.text ?? "").join("\n");
	if (bill) bill.received += bytes(text);
	if (reply.isError) throw new Error(text || `${name} failed`);
	return text;
}

/** Tart or an earlier build, on a port that only the fixture's plugin dials. */
export class CodeMode extends Studio {
	kind = "code";

	constructor(build) {
		super(build);
		this.builtFrom = build.builtFrom;
		this.label = build.label === "this" ? "tart" : build.product === "Gizmo" ? "gizmo" : "older tart";
	}

	async open() {
		this.hello ??= await this.client.initialize();
	}

	async connect(waitMs, onWaiting) {
		await this.open();
		const place = await this.find(waitMs, onWaiting);
		// The jobs name no place, so ask once more the way they do.
		const name = await this.call("execute", { code: `return (await ${this.global}.run_luau({code:"return game.Name"})).data.value` });
		if (!IS_FIXTURE.test(name)) throw new Refused(`${this.label} is connected to a place that isn't ${FIXTURE}`);
		return place;
	}

	call(name, args, bill) {
		return callTool(this.client, name, args, bill);
	}

	async guard() {}
}

/** Roblox's server reaches every open window, so nothing goes out but these tools, and only to the fixture's window. */
export class Roblox {
	static TOOLS = new Set(["execute_luau", "search_game_tree", "script_grep", "script_read", "multi_edit", "start_stop_play", "list_roblox_skills", "get_best_practices"]);
	kind = "roblox";
	label = "roblox";
	#id;

	/** `lookEveryMs` is how often it looks for the window. */
	constructor(client = stdioClient(...ROBLOX_COMMAND), { lookEveryMs = 500 } = {}) {
		this.client = client;
		this.lookEveryMs = lookEveryMs;
	}

	async open() {
		this.hello = await within(CALL_MS, "Roblox's server", this.client.initialize());
	}

	async #fixture() {
		const { studios = [] } = JSON.parse(await callTool(this.client, "list_roblox_studios", {}));
		const ours = studios.filter(({ name }) => typeof name === "string" && IS_FIXTURE.test(name));
		if (ours.length > 1) throw new Refused(`${FIXTURE} is open in ${ours.length} windows; close all but one`);
		return ours[0]?.id;
	}

	async connect(waitMs) {
		for (const until = Date.now() + waitMs; !(this.#id = await this.#fixture()); await sleep(this.lookEveryMs)) {
			if (Date.now() > until) throw new Refused(`Roblox's server doesn't list ${FIXTURE}. Is "Enable Studio as MCP server" on?`);
		}
		const name = await this.luau("return game.Name");
		if (!IS_FIXTURE.test(name.trim().replace(/^"|"$/g, ""))) {
			this.#id = undefined;
			throw new Refused(`Roblox's server lists a window as ${FIXTURE} that isn't it`);
		}
	}

	/** An id outlives neither its window nor its place, so it is looked up again before every call. */
	async guard() {
		let id;
		try {
			id = await this.#fixture();
		} catch (err) {
			this.#id = undefined;
			throw err instanceof Refused ? err : new Refused(`can't tell which window is ${FIXTURE}: ${err.message}`);
		}
		if (id === undefined || id !== this.#id) {
			this.#id = undefined;
			throw new Refused(`${FIXTURE} is no longer the window it was`);
		}
	}

	async call(name, args, bill) {
		if (!Roblox.TOOLS.has(name)) throw new Refused(`${name} isn't a tool this comparison may call`);
		if ("studio_id" in args) throw new Refused("the window isn't the job's to choose");
		if (!this.#id) throw new Refused(`no window is known to be ${FIXTURE}`);
		return callTool(this.client, name, { ...args, studio_id: this.#id }, bill);
	}

	async luau(source) {
		await this.guard();
		return this.call("execute_luau", { code: source, datamodel_type: "Edit" });
	}

	async stop() {
		await this.guard();
		return this.call("start_stop_play", { is_start: false });
	}

	close() {
		return this.client.stop();
	}
}
