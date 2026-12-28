import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, type TestContext } from "node:test";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { withWindows } from "../bridge/windows.js";
import { QuickJsExecutor } from "../codemode/executor.js";
import { pluginTools } from "../codemode/plugin-tools.js";
import { codeModeService } from "../codemode/service.js";
import { RequestLimits } from "../limits.js";
import { enhancedService } from "../mcp.js";
import { textOf } from "../results.js";
import { RobloxTools, type Launch } from "./roblox-tools.js";

const models = (...names: string[]) => ({ datamodel_type: { type: "string", enum: names } });
const tool = (name: string, properties: object = {}, required: string[] = [], annotations?: object) => ({
	name,
	description: `What ${name} does.`,
	inputSchema: { type: "object", properties: { ...properties, studio_id: { type: "string" } }, required: [...required, "studio_id"] },
	annotations,
});
const TOOLS = [
	{ name: "list_roblox_studios", description: "Lists windows.", inputSchema: { type: "object", properties: {} } },
	tool("save_place"),
	tool("insert_asset", { assetId: { type: "number" }, ...models("Edit") }, ["assetId", "datamodel_type"]),
	tool("video_capture", { is_start: { type: "boolean" }, ...models("Client") }, ["is_start", "datamodel_type"]),
	tool("search_asset", { query: { type: "string" } }, [], { readOnlyHint: true }),
	tool("take_picture"),
	tool("hang"),
	tool("jam"),
	tool("die"),
	tool("execute_luau", { code: { type: "string" }, ...models("Edit", "Client", "Server") }, ["code", "datamodel_type"]),
	tool("upload_image"),
	tool("store_image"),
	tool("open_place"),
	tool("close_place"),
	tool("added_later"),
	tool("http_get", { url: { type: "string" } }, ["url"]),
	tool("open_cloud_invoke", { endpoint: { type: "string" } }, ["endpoint"]),
];

/** Stands in for the server in Studio: each call answers with what it was sent, by which process and after which others. */
const SERVER = `
const [tools, studios] = JSON.parse(process.argv[1]);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const seen = [];
const answers = {
	initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "RobloxStudio", version: "1" } }),
	"tools/list": () => ({ tools }),
	"tools/call": ({ name, arguments: sent }) => {
		if (name === "die") process.exit(1);
		const text = JSON.stringify(name === "list_roblox_studios" ? { studios } : { name, sent, pid: process.pid, seen: [...seen] });
		seen.push(name);
		return { content: [{ type: "text", text }, ...(name === "take_picture" ? [{ type: "image", data: "aGk=", mimeType: "image/png" }] : [])] };
	},
};
let rest = "", isJammed = false;
process.stdin.on("data", (data) => {
	const lines = (rest + data).split("\\n");
	rest = lines.pop();
	for (const { id, method, params } of lines.filter(Boolean).map((line) => JSON.parse(line))) {
		if (method === "notifications/cancelled") seen.push("cancelled");
		isJammed ||= params?.name === "jam";
		if (id !== undefined && !isJammed && params?.name !== "hang") send({ id, result: answers[method](params) });
	}
});
process.stdin.on("end", () => (isJammed ? setInterval(() => {}, 1000) : process.exit(0)));
`;

const ISLAND = { id: "id-island", name: "Island (placeId: 42)", placeId: 42 };
const LOCAL = { id: "id-local", name: "arena.rbxl" };
// As Roblox's server lists them in agent-bench/records/four-way-full.
const SILENT = { id: "id-silent", name: null, responsive: false };
const EMPTY = { id: "id-empty", mode: "Unavailable", name: null, state: "Place is not open" };
const islandWindow = { handle: "Island_1a2b", name: "Island", placeId: "42", prefix: "" };

/** What only the server here has, for what a call can meet. */
const MADE_UP = ["take_picture", "hang", "jam", "die"];

const executor = new QuickJsExecutor();
const started: RobloxTools[] = [];
afterEach(async () => void (await Promise.all(started.splice(0).map((roblox) => roblox.stop()))));

interface Options {
	studios?: object[];
	windows?: (typeof islandWindow)[];
	allowed?: string[];
	disabled?: string[];
	idleMs?: number;
	listMs?: number;
	leaveMs?: number;
	command?: string;
	launch?: () => Launch;
}

function setUp({ studios = [ISLAND, LOCAL], windows = [islandWindow], allowed = MADE_UP, disabled = [], idleMs, listMs, leaveMs, command = process.execPath, launch }: Options = {}) {
	const server = () => ({ command, args: ["-e", SERVER, JSON.stringify([TOOLS, studios])] });
	const roblox = new RobloxTools({ launch: launch ?? server, allowed: new Set(allowed), disabled: new Set(disabled), idleMs, listMs, leaveMs });
	started.push(roblox);
	const [first, ...others] = pluginTools as [Tool, ...Tool[]];
	const inner = {
		list: () => [withWindows(first, { open: windows, returning: [], settlesAt: 0 }), ...others],
		call: async (name: string): Promise<CallToolResult> => {
			assert.equal(name, "open");
			windows.push(islandWindow);
			return { content: [], structuredContent: { handle: islandWindow.handle } };
		},
		onChanged() {},
		offChanged() {},
	};
	const service = codeModeService(enhancedService(inner, roblox), { disabledTools: new Set(disabled), executor });
	const run = async (code: string, limits?: RequestLimits) => {
		const { content, isError } = await service.call("execute", { code }, undefined, limits);
		return { text: textOf(content), isError: isError === true, images: content.filter(({ type }) => type === "image").length };
	};
	return { run, roblox, listed: async () => (await service.list())[0]!.description! };
}

/** The same server below an mcp.bat, as Studio has it. `more` runs in it as well. */
function batOf(t: TestContext, more = ""): Launch {
	const folder = mkdtempSync(join(tmpdir(), "tart-roblox-"));
	t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10 }));
	const [bat, script] = [join(folder, "mcp.bat"), join(folder, "server.cjs")];
	writeFileSync(script, `process.argv[1] = ${JSON.stringify(JSON.stringify([TOOLS, [ISLAND]]))};\n${SERVER}${more}`);
	writeFileSync(bat, `@"${process.execPath}" "${script}"\r\n`);
	return { command: bat, args: [] };
}

const isRunning = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};

describe("Roblox's own tools", () => {
	it("are listed without those Tart has its own for, and explained like Tart's", async () => {
		const { run } = setUp();
		const { text } = await run('return tart.help("roblox")');
		assert.match(text, /^save_place: What save_place does\.$/m);
		assert.match(text, /own tools: execute_luau, list_roblox_studios$/m);
		assert.match(text, /^Off until the user names them in TART_ROBLOX_TOOLS: added_later, close_place, http_get, open_cloud_invoke, open_place, store_image, upload_image$/m);
		assert.equal((await run("return tart.roblox()")).text, text);
		assert.match((await run('return tart.help("roblox.insert_asset")')).text, /^tart\.roblox\.insert_asset\(\{assetId,datamodel_type\?:'Edit'\}\)\n/);
		assert.match((await run('return tart.help("roblox.added_later")')).text, /Off until named in TART_ROBLOX_TOOLS/);
	});

	it("get the window's id and the DataModel by themselves", async () => {
		const { run } = setUp();
		const sent = async (code: string) => JSON.parse((await run(`return (await ${code}).data.sent`)).text);
		assert.deepEqual(await sent("tart.roblox.save_place()"), { studio_id: "id-island" });
		assert.deepEqual(await sent("tart.roblox.insert_asset({ assetId: 7 })"), { assetId: 7, datamodel_type: "Edit", studio_id: "id-island" });
		assert.deepEqual(await sent('tart.place("Island").roblox.video_capture({ is_start: true })'), { is_start: true, datamodel_type: "Client", studio_id: "id-island" });
		assert.deepEqual(await sent('tart.roblox.execute_luau({ code: "", datamodel_type: "Server", studio_id: "mine" })'), { code: "", datamodel_type: "Server", studio_id: "mine" });
	});

	it("find a local file by its name, and ask rather than guess", async () => {
		const arena = { handle: "arena_9f00", name: "arena", placeId: "file-arena-0a", prefix: "" };
		assert.match((await setUp({ windows: [arena] }).run("return tart.roblox.save_place()")).text, /id-local/);
		assert.match((await setUp({ windows: [], studios: [LOCAL] }).run("return tart.roblox.save_place()")).text, /id-local/);

		const twice = await setUp({ windows: [arena], studios: [LOCAL, { ...LOCAL, id: "id-other" }] }).run("return tart.roblox.save_place()");
		assert.ok(twice.isError);
		assert.match(twice.text, /more than one of them.*arena\.rbxl = id-local; arena\.rbxl = id-other/);
		assert.match((await setUp({ studios: [LOCAL] }).run("return tart.roblox.save_place()")).text, /none of them is Island.*arena\.rbxl = id-local/);
		const copy = await setUp({ studios: [{ id: "id-copy", name: "Island.rbxl" }] }).run("return tart.roblox.save_place()");
		assert.match(copy.text, /none of them is Island/, "a local file that is called like the published place");
		assert.match((await setUp({ studios: [] }).run("return tart.roblox.save_place()")).text, /Enable Studio as MCP server/);
	});

	it("never take a window that did not answer or has no place open for another, and name its id", async () => {
		const arena = { handle: "arena_9f00", name: "arena", placeId: "file-arena-0a", prefix: "" };
		const save = async (options: Options) => (await setUp(options).run("return tart.roblox.save_place()")).text;
		assert.match(await save({ windows: [arena], studios: [SILENT, SILENT, EMPTY, LOCAL] }), /id-local/);
		assert.match(await save({ windows: [], studios: [EMPTY, LOCAL] }), /"studio_id":"id-local"/);
		assert.match(await save({ windows: [arena], studios: [SILENT, EMPTY, ISLAND] }), /none of them is arena\. 1 of them did not answer, so it may be that one\. Pass one's id as studio_id: \(did not answer\) = id-silent; \(no place open\) = id-empty; Island/);
		assert.match(await save({ windows: [], studios: [SILENT, LOCAL] }), /may not be the one that answered.*studio_id: \(did not answer\) = id-silent/);
		assert.match(await save({ windows: [], studios: [SILENT] }), /none of them is known to have a place open/);
	});

	it("refuse where Tart knows more windows of that name than Roblox's server names", async () => {
		const [one, other] = ["arena_9f00", "arena_77aa"].map((handle) => ({ handle, name: "arena", placeId: `file-${handle}`, prefix: "" }));
		const save = async (studios: object[], windows = [one!, other!]) => (await setUp({ windows, studios }).run('return tart.place("arena_9f00").roblox.save_place()')).text;
		assert.match(await save([SILENT, LOCAL]), /2 that Tart knows are called arena\. 1 of them did not answer.*studio_id: .*arena\.rbxl = id-local/);
		assert.match(await save([LOCAL]), /2 that Tart knows are called arena\. Pass/);
		assert.match(await save([ISLAND, LOCAL], [one!, { ...islandWindow, name: "arena" }]), /"studio_id":"id-local"/, "a published place is told apart by its id");
	});

	it("go to no other window once the one their chat opened is gone", async () => {
		const windows: (typeof islandWindow)[] = [];
		const { run } = setUp({ windows, studios: [LOCAL] });
		const file = join(mkdtempSync(join(tmpdir(), "tart-roblox-")), "Island.rbxl");
		writeFileSync(file, "");
		assert.match((await run(`return tart.open(${JSON.stringify(file)})`)).text, /Island_1a2b is open/);
		windows.pop();
		assert.match((await run("return tart.roblox.save_place()")).text, /Island_1a2b, the window this chat opened, is gone/);
	});

	it("that are for no window run with several open", async () => {
		const { run } = setUp({ windows: [islandWindow, { ...islandWindow, handle: "Arena_9f00", name: "Arena", placeId: "43" }] });
		assert.match((await run("return tart.roblox.save_place()")).text, /Several places are open: .*Use tart\.place\("Island_1a2b"\)\.roblox\.save_place/);
		assert.deepEqual(JSON.parse((await run("return (await tart.roblox.list_roblox_studios()).data")).text), { studios: [ISLAND, LOCAL] });
		assert.match((await run('return tart.roblox.open_cloud_invoke({ endpoint: "x" })')).text, /TART_ROBLOX_TOOLS/);
	});

	it("show their pictures", async () => {
		assert.equal((await setUp().run("return tart.roblox.take_picture()")).images, 1);
	});

	it("get nothing sent that they can't take", async () => {
		const { run } = setUp();
		const { text, isError } = await run("return tart.roblox.insert_asset({ id: 7 })");
		assert.ok(isError);
		assert.match(text, /has no "id"\. Use tart\.roblox\.insert_asset\(\{assetId,datamodel_type\?:'Edit'\}\)/);
		assert.match((await run('return tart.roblox.save_place("now")')).text, /takes one options object/);
		assert.match((await run("return tart.roblox.publish()")).text, /has no publish\. tart\.help\("roblox"\)/);
		assert.deepEqual(JSON.parse((await run("return (await tart.roblox.save_place()).data.seen")).text), ["list_roblox_studios"]);
	});

	it("stay off until the user names them, where they aren't known to be harmless", async () => {
		const { run } = setUp();
		for (const name of ["http_get", "open_cloud_invoke", "upload_image", "open_place", "added_later"]) {
			assert.match((await run(`return tart.roblox.${name}({})`)).text, new RegExp(`${name} may .*off until the user adds it to TART_ROBLOX_TOOLS`));
		}
		assert.equal((await setUp({ allowed: ["added_later"] }).run("return tart.roblox.added_later()")).isError, false);
	});

	it("can all be turned off", async () => {
		const { run, listed } = setUp({ disabled: ["roblox"] });
		assert.doesNotMatch(await listed(), /save_place/);
		assert.match((await run("return tart.roblox.save_place()")).text, /"roblox" is disabled/);
		assert.match(await setUp().listed(), /save_place/);
	});

	it("don't stand in for a tool of Tart's that is turned off", async () => {
		const { run } = setUp({ disabled: ["run_luau"] });
		assert.match((await run('return tart.roblox.execute_luau({ code: "" })')).text, /turned off here.*execute_luau/);
		assert.equal((await run("return tart.roblox.save_place()")).isError, false);

		const same = { open: ["open_place"], close: ["close_place"], upload_image: ["upload_image", "store_image"] };
		for (const [own, theirs] of Object.entries(same)) {
			const { run } = setUp({ disabled: [own], allowed: Object.values(same).flat() });
			const list = (await run("return tart.roblox()")).text;
			for (const name of Object.values(same).flat()) {
				const { text, isError } = await run(`return tart.roblox.${name}()`);
				assert.equal(isError, theirs.includes(name), `${name} without ${own}: ${text}`);
				assert.equal(list.includes(`${name}:`), !theirs.includes(name), list);
			}
			assert.doesNotMatch(list, /execute_luau/);
		}
	});

	it("aren't what a search for Tart's own that begins with their name gets", async () => {
		const { run } = setUp();
		assert.match((await run('return tart.help("roblox api key")')).text, /^tart\.upload_image/m);
		for (const asked of ["tart.roblox.insert_asset({})", "roblox insert_asset"]) assert.match((await run(`return tart.help("${asked}")`)).text, /^tart\.roblox\.insert_asset/);
	});

	it("share one process, which ends when nobody has used it for a while and starts again when needed", async () => {
		const { run } = setUp({ idleMs: 0 });
		const pids = async () => JSON.parse((await run("return (await Promise.all([1, 2, 3].map(() => tart.roblox.save_place()))).map(({ data }) => data.pid)")).text) as number[];
		const [first, ...others] = await pids();
		assert.deepEqual(others, [first, first]);
		while (isRunning(first!)) await new Promise((resolve) => setTimeout(resolve, 5));
		assert.notEqual((await pids())[0], first);
	});

	it("say that a call may have run when its answer is lost, and work again after", async () => {
		const { run } = setUp();
		const { text } = await run("return tart.roblox.die()");
		assert.match(text, /didn't answer die: .*It may have run all the same/);
		assert.equal((await run("return tart.roblox.save_place()")).isError, false);
	});

	it("work again after their server got stuck", async () => {
		const { run } = setUp({ listMs: 1_000 });
		await run("return tart.roblox.save_place()");
		const caller = new AbortController();
		const jammed = run("return tart.roblox.jam()", new RequestLimits(caller.signal));
		setTimeout(() => caller.abort(), 50);
		await jammed;
		assert.match((await run("return tart.roblox.save_place()")).text, /Roblox's server didn't list its windows/);
		assert.equal((await run("return tart.roblox.save_place()")).isError, false);
	});

	it("end their server with the cmd.exe it runs below, also when it hangs", { skip: process.platform !== "win32" }, async (t) => {
		const bat = batOf(t);
		const { run, roblox } = setUp({ leaveMs: 50, launch: () => bat });
		const pid = Number((await run("return (await tart.roblox.save_place()).data.pid")).text);
		assert.ok(isRunning(pid));
		t.after(() => isRunning(pid) && process.kill(pid));
		const caller = new AbortController();
		const jammed = run("return tart.roblox.jam()", new RequestLimits(caller.signal));
		setTimeout(() => caller.abort(), 50);
		await jammed;
		await roblox.stop();
		for (let look = 0; look < 100 && isRunning(pid); look++) await new Promise((resolve) => setTimeout(resolve, 5));
		assert.ok(!isRunning(pid));
	});

	it("end a server that hangs also when Tart is killed the moment it leaves", { skip: process.platform !== "win32" }, async (t) => {
		const bat = batOf(t, "process.exit = () => {};\nsetInterval(() => {}, 1000);");
		const tools = new URL("./roblox-tools.js", import.meta.url).href;
		const code = `import { RobloxTools } from ${JSON.stringify(tools)};
			const roblox = new RobloxTools({ leaveMs: 50, launch: () => (${JSON.stringify(bat)}) });
			const { content } = await roblox.call({ tool: "save_place" });
			process.stdout.write(String(JSON.parse(content[0].text).pid), () => {
				void roblox.stop();
				process.kill(process.pid, "SIGKILL");
			});`;
		const tart = spawn(process.execPath, ["--input-type=module", "-e", code], { windowsHide: true });
		const pid = Number(String((await once(tart.stdout, "data"))[0]));
		assert.ok(pid > 0);
		t.after(() => isRunning(pid) && process.kill(pid));
		for (const deadline = Date.now() + 60_000; isRunning(pid) && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 5));
		assert.ok(!isRunning(pid));
	});

	it("don't hold up the end of a chat whose server never answered", async () => {
		const code = 'require("node:fs").writeFileSync(process.argv[1], ""); process.stdin.on("end", () => process.exit(0)).resume();';
		const file = join(mkdtempSync(join(tmpdir(), "tart-roblox-")), "started");
		const { run, roblox } = setUp({ launch: () => ({ command: process.execPath, args: ["-e", code, file] }) });
		const asked = run("return tart.roblox()");
		while (!existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 5));
		await roblox.stop();
		assert.match((await asked).text, /didn't start: .*Connection closed/);
	});

	it("start no server for a chat that ended meanwhile", async () => {
		const { roblox } = setUp({ command: "no-such-command-here" });
		const asked = roblox.call({});
		await roblox.stop();
		assert.match(textOf((await asked).content), /didn't start: the chat ended/);
	});

	it("are told when the caller gives up", async () => {
		const { run } = setUp();
		await run("return tart.roblox.save_place()");
		const caller = new AbortController();
		const hung = run("return tart.roblox.hang()", new RequestLimits(caller.signal));
		setTimeout(() => caller.abort(), 50);
		assert.match((await hung).text, /The call was cancelled/);
		assert.match((await run("return (await tart.roblox.save_place()).data.seen")).text, /"cancelled"/);
	});

	it("say what is missing where Studio has no such server", async () => {
		assert.match((await setUp({ command: "no-such-command-here" }).run("return tart.roblox()")).text, /Roblox's MCP server didn't start/);
		const problems = ["it isn't there", "it isn't there yet"];
		const { run } = setUp({
			launch: () => {
				throw new Error(problems.shift());
			},
		});
		assert.match((await run("return tart.roblox()")).text, /it isn't there$/m);
		assert.match((await run("return tart.roblox()")).text, /it isn't there yet/, "it looks anew each time");
	});
});
