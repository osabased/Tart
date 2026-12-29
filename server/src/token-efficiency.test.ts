import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { capDirectResult, type ToolService } from "./mcp.js";
import { codeModeService } from "./codemode/service.js";
import { QuickJsExecutor } from "./codemode/executor.js";
import { inWindows } from "./codemode/stand-in.js";
import { pluginTools } from "./codemode/plugin-tools.js";
import { renderReturn } from "./codemode/render.js";
import { Envelope } from "./codemode/wire.js";
import { searchCatalog } from "./codemode/schema-to-ts.js";
import { LibStore } from "./libs.js";
import { DEFAULT_MAX_RETURN_CHARS, SpillStore, defaultSpillStore } from "./spill.js";

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

/** Reads a reply the way an agent would: it is all of `text`, or says exactly which part it is and where the rest is. */
function readBack(store: SpillStore, reply: string, text: string): "whole" | "lines" | "characters" {
	if (reply === text) return "whole";
	const marker = /\n…\[(lines|characters) 1-(\d+) of (\d+)\. Return less, or tart\.out\("([\w-]+)",\{grep\}\); next page \{offset:(\d+)\}\]$/.exec(reply);
	assert.ok(marker, reply.slice(-200));
	const [, unit, shown, total, id, offset] = marker;
	const kept = reply.slice(0, marker.index);
	const parts = unit === "lines" ? text.split("\n") : text.split("");
	assert.equal(kept, parts.slice(0, Number(shown)).join(unit === "lines" ? "\n" : ""));
	assert.equal(Number(total), parts.length);
	assert.equal(store.read(id!, { limit: 40_000 }).text.slice(0, 1_000), text.slice(0, 1_000));
	assert.equal(kept + store.read(id!, { offset: Number(offset), limit: 40_000 }).text.slice(0, 500), text.slice(0, kept.length + 500));
	return unit as "lines" | "characters";
}

describe("SpillStore", () => {
	it("cuts at a line, says which lines are left, and keeps the rest until it is evicted", () => {
		const store = new SpillStore(20);
		const big = Array.from({ length: 1000 }, (_, i) => `line-${i + 1}: ${"x".repeat(45)}`).join("\n");
		const capped = store.cap(big, 8_000);
		const [, shown, id, offset] = /\n…\[lines 1-(\d+) of 1000\. Return less, or tart\.out\("(r1-\w+)",\{grep\}\); next page \{offset:(\d+)\}\]$/.exec(capped)!;
		assert.equal(capped.slice(0, capped.indexOf("\n…[")), big.split("\n").slice(0, Number(shown)).join("\n"));
		assert.equal(store.read(id!, { offset: Number(offset), limit: 200 }).text.split("\n")[1], big.split("\n")[Number(shown)]);
		assert.equal(store.read(id!, { offset: Number.NaN, limit: Number.NaN }).text, store.read(id!).text);
		assert.match(store.read(id!, { grep: "line-999" }).text, /^999: line-999:/);
		assert.match(store.cap("x".repeat(9_000), 8_000), /\n…\[characters 1-2500 of 9000\./);

		for (let i = 0; i < 20; i++) store.hold(`payload-${i}`);
		const gone = store.read(id!);
		assert.equal(gone.ok, false);
		assert.match(gone.text, /has expired.*Repeat the call that made it, and return less/);
	});

	it("loses nothing it doesn't count, whatever the text", () => {
		const store = new SpillStore();
		let seed = 7;
		const roll = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
		const PIECES = ["ready", "", "…[lines 1-2 of 9. Return less", "é😀", "x".repeat(300), "\r", " ", "]"];
		const units = { whole: 0, lines: 0, characters: 0 };
		for (let round = 0; round < 1_500; round++) {
			const separator = ["\n", " ", "\n\n"][roll(3)]!;
			const text = Array.from({ length: roll(120) }, () => PIECES[roll(PIECES.length)]!).join(separator);
			const reply = store.cap(text, 256 + roll(3_000));
			units[readBack(store, reply, text)] += 1;
		}
		for (const count of Object.values(units)) assert.ok(count > 100, JSON.stringify(units));
	});

	it("never opens another process's reply with an old id", () => {
		const before = new SpillStore();
		const id = before.hold("mine");
		assert.equal(before.read(id).text, "mine");
		const after = new SpillStore();
		after.hold("somebody else's");
		assert.equal(after.read(id).ok, false);
	});

	it("reads back whole, page by page", () => {
		const store = new SpillStore();
		const text = Array.from({ length: 3_000 }, (_, i) => `row ${i}`).join("\n");
		const id = store.hold(() => text, text.length);
		let read = "";
		for (let offset: number | undefined = 0; offset !== undefined; ) {
			const page: string = store.read(id, { offset }).text;
			assert.ok(page.length <= DEFAULT_MAX_RETURN_CHARS, "a returned page fits the default cap");
			const next: RegExpExecArray | null = /\n…\[characters .*\{offset:(\d+)\}\]$/.exec(page);
			read += next ? page.slice(0, next.index) : page;
			offset = next ? Number(next[1]) : undefined;
		}
		assert.equal(read, text);
	});

	it("never cuts a character in half, in a page or around a match", () => {
		const store = new SpillStore();
		for (const start of ["", "a"]) {
			const gifts = start + "🎁".repeat(9_000);
			const text = `${gifts}needle${gifts}`;
			assert.ok(store.cap(text, 8_000).isWellFormed());
			const id = store.hold(text);
			assert.ok(store.read(id, { grep: "needle" }).text.isWellFormed());
			let read = "";
			for (let page: string | undefined; page !== ""; read += page) {
				page = store.read(id, { offset: read.length }).text.split("\n…[")[0]!;
				assert.ok(page.isWellFormed());
			}
			assert.equal(read, text);
		}
		assert.match(store.read(store.hold("🎁🎁"), { limit: 1 }).text, /next page \{offset:2\}/);
		assert.equal(store.read(store.hold("🎁🎀"), { offset: 1 }).text, "🎀");
	});

	it("gives up on a grep that would never end", () => {
		const store = new SpillStore(1, 200);
		const id = store.hold(`${"a".repeat(60)}!`);
		assert.match(store.read(id, { grep: "(a+)+$" }).text, /still matching after 0.2s/);
		assert.equal(store.read(id, { grep: "a!" }).ok, true);
	});

	it("greps one long line by showing what is around each match, with an offset that reads it back", () => {
		const store = new SpillStore();
		const json = JSON.stringify(Array.from({ length: 500 }, (_, i) => `Workspace.Part${i}`));
		const id = store.hold(json);
		const found = store.read(id, { grep: "Part321\"" }).text;
		assert.ok(found.length < 300, found);
		const offset = Number(/^@(\d+): /.exec(found)![1]);
		assert.ok(store.read(id, { offset, limit: 200 }).text.includes("Part321"));
	});
});

describe("renderReturn", () => {
	const snippet = (fields: Record<string, unknown>) => new Envelope("reply", { data: new Envelope("snippet", fields) });

	it("prints what is in a reply, and data that looks like one as data", () => {
		assert.equal(renderReturn(new Envelope("reply", { text: "a\n\"b\"" })), "a\n\"b\"");
		assert.equal(renderReturn(snippet({ ok: true, value: 7, logs: [] })), "7");
		assert.equal(renderReturn(snippet({ ok: true, logs: [] })), "nil");
		assert.equal(renderReturn(snippet({ ok: true, value: "", logs: [] })), '""');
		assert.equal(renderReturn(snippet({ ok: true, value: { text: "hi" }, logs: [] })), '{"text":"hi"}');
		assert.equal(renderReturn(snippet({ ok: true, value: "done", logs: ["  [print] hi"], note: "M was a copy" })), "done\n[note] M was a copy\n[output]\n  [print] hi");
		assert.equal(renderReturn({ ok: true, value: 5, logs: [] }), '{"ok":true,"value":5,"logs":[]}');
		assert.equal(renderReturn({ before: snippet({ ok: true, value: "7", logs: [] }), after: snippet({ ok: true, logs: [] }) }), '{"before":"7","after":nil}');
	});

	it("keeps a script's own additions to a reply", () => {
		assert.equal(renderReturn(new Envelope("reply", { text: "tree", count: 3 })), '{"text":"tree","count":3}');
	});

	it("prints lists of similar objects as a table", () => {
		const rows = Array.from({ length: 6 }, (_, i) => ({ path: `Workspace.Store.Shelf.Can${i}`, size: i, ...(i === 2 ? { extra: null } : {}) }));
		const text = renderReturn({ total: 6, rows });
		assert.ok(text.length < JSON.stringify({ total: 6, rows }).length * 0.7, text);
		assert.match(text, /\{cols:\["path","size","extra"\],prefix:\{"path":"Workspace\.Store\.Shelf\."\},rows:\[\n\["Can0",0,\],/);
		assert.match(text, /\["Can2",2,null\]/);
		assert.equal(renderReturn([{ a: 1 }, { a: 2 }]), '[{"a":1},{"a":2}]');
	});

	it("prints a 32-bit float as it was written", () => {
		assert.equal(renderReturn([Math.fround(0.3), Math.fround(12.345), 12345.678901, 1734567890.12345, 5]), "[0.3,12.345,12345.678901,1734567890.12345,5]");
	});
});

describe("LibStore", () => {
	it("persists per place, diffs per session, recompiles on hash change, and evicts by count", () => {
		const dir = tempDir("tart-libs-");
		try {
			const store = new LibStore(dir, 3, 1024);
			const saved = store.set("place1", "Kit", "return { A = 1 }", ["A"]);
			assert.equal(saved.name, "Kit");
			assert.deepEqual(saved.exports, ["A"]);

			// Reload from disk in a fresh LibStore instance
			const reloaded = new LibStore(dir, 3, 1024);
			const list = reloaded.list("place1");
			assert.equal(list.length, 1);
			assert.equal(list[0]!.hash, saved.hash);
			assert.deepEqual(list[0]!.exports, ["A"]);

			// Session shipping delta
			const shipped = new Map<string, string>();
			const d1 = reloaded.diffForSession("place1", shipped);
			assert.ok(d1.toShip?.Kit);
			reloaded.markShipped(shipped, d1);

			// Unchanged -> nothing to ship
			const d2 = reloaded.diffForSession("place1", shipped);
			assert.equal(d2.toShip, undefined);
			assert.equal(d2.toDelete, undefined);

			// Update source -> new hash shipped
			reloaded.set("place1", "Kit", "return { A = 2, B = 3 }", ["A", "B"]);
			const d3 = reloaded.diffForSession("place1", shipped);
			assert.ok(d3.toShip?.Kit);
			reloaded.markShipped(shipped, d3);

			// LRU eviction past 3 libs
			reloaded.set("place1", "Two", "return {}", []);
			reloaded.set("place1", "Three", "return {}", []);
			reloaded.set("place1", "Four", "return {}", []);
			assert.equal(reloaded.list("place1").length, 3);
			assert.equal(reloaded.list("place1").some((l) => l.name === "Kit"), false);

			// Invalid name rejected
			assert.throws(() => reloaded.set("place1", "bad_name", "return {}", []));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("codeModeService token efficiency", () => {
	const executor = new QuickJsExecutor();

	function makeFakeInner(onCall: (name: string, args: Record<string, unknown>) => CallToolResult): ToolService {
		const tools: Tool[] = [
			{
				name: "run_luau",
				description: "Runs Luau in Studio. " + "Detailed docs ".repeat(100),
				inputSchema: {
					type: "object",
					properties: {
						code: { type: "string", description: "Luau body." },
						format: { type: "string", enum: ["text", "json"], description: "Output format." },
					},
					required: ["code"],
				},
			},
			{
				name: "screenshot_ui",
				description: "Captures a UI PNG.",
				inputSchema: { type: "object", properties: {} },
			},
		];
		return {
			list: () => tools,
			call: async (name, args) => onCall(name, args),
			onChanged: () => {},
			offChanged: () => {},
		};
	}

	it("supports `luau` string without `code`, preserves quotes/backticks/newlines, and defaults format:'json'", async () => {
		const dir = tempDir("tart-cm-");
		try {
			const seen: { name: string; args: Record<string, unknown> }[] = [];
			const inner = makeFakeInner((name, args) => {
				seen.push({ name, args });
				return {
					content: [{ type: "text", text: "ok" }],
					structuredContent: { ok: true, value: { echoed: args.code }, logs: [] },
				};
			});
			const svc = codeModeService(inWindows(inner), { spillStore: new SpillStore(), executor });
			const trickyLuau = 'local s = `hi "quoted" \\\\ ${1}`\nreturn s';
			const res = await svc.call("execute", { luau: trickyLuau });
			assert.equal(res.isError, undefined);
			assert.equal(seen.length, 1);
			assert.equal(seen[0]!.name, "run_luau");
			assert.equal(seen[0]!.args.code, trickyLuau);
			assert.equal(seen[0]!.args.format, "json");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("freezes `luau` map inside JS and attaches images only when returned (and never on error)", async () => {
		const dir = tempDir("tart-cm-img-");
		try {
			const inner = makeFakeInner((name) => {
				if (name === "screenshot_ui") {
					return {
						content: [
							{ type: "text", text: "captured" },
							{ type: "image", data: Buffer.from("fake-png").toString("base64"), mimeType: "image/png" },
						],
					};
				}
				return { content: [{ type: "text", text: "ok" }] };
			});
			const svc = codeModeService(inWindows(inner), { spillStore: new SpillStore(), executor });

			// Unreturned image is NOT attached
			const r1 = await svc.call("execute", {
				luau: { A: "return 1" },
				code: "const shot = await tart.screenshot_ui(); return { frozen: Object.isFrozen(luau), src: luau.A, gotImg: shot.images.length };",
			});
			assert.equal(r1.isError, undefined);
			assert.equal(r1.content.filter((b) => b.type === "image").length, 0);
			const t1 = r1.content[0]?.type === "text" ? r1.content[0].text : "";
			assert.ok(t1.includes('"frozen":true'));

			// Returned image IS attached
			const r2 = await svc.call("execute", {
				code: "return await tart.screenshot_ui();",
			});
			assert.equal(r2.content.filter((b) => b.type === "image").length, 1);

			// Error attaches ZERO images
			const r3 = await svc.call("execute", {
				code: 'await tart.screenshot_ui(); throw new Error("boom");',
			});
			assert.equal(r3.isError, true);
			assert.equal(r3.content.filter((b) => b.type === "image").length, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("answers help in one go for most tools, and says when there is more", () => {
		for (const tool of pluginTools) {
			const short = searchCatalog(pluginTools, tool.name);
			assert.ok(short.length <= 2_000, `${tool.name} help is ${short.length} chars`);
			assert.ok(searchCatalog(pluginTools, tool.name, true).length + 60 >= short.length);
		}
		assert.match(searchCatalog(pluginTools, "build"), /EditableMesh/);
		assert.match(searchCatalog(pluginTools, "profile_scripts"), /full:true/);
	});

	function serve(tools: readonly Tool[], onCall: (name: string, args: Record<string, unknown>) => CallToolResult) {
		const calls: { name: string; args: Record<string, unknown> }[] = [];
		const inner: ToolService = {
			list: () => [...tools],
			call: async (name, args) => {
				calls.push({ name, args });
				return onCall(name, args);
			},
			onChanged: () => {},
			offChanged: () => {},
		};
		const service = codeModeService(inWindows(inner), { executor });
		const run = async (code: string, maxReturnChars?: number) => {
			const result = await service.call("execute", { code, maxReturnChars });
			return result.content.map((block) => (block.type === "text" ? block.text : block.type)).join("\n");
		};
		return { calls, run };
	}
	const ok = (): CallToolResult => ({ content: [{ type: "text", text: "ok" }] });

	it("stops a misspelled argument before Studio ignores it", async () => {
		const { calls, run } = serve(pluginTools, ok);
		assert.match(await run('return tart.get_tree({ path: "Workspace" });'), /tart\.get_tree has no "path"\. Use get_tree\(\{.*root\?/);
		assert.match(await run("return tart.run_luau({});"), /needs "code"/);
		assert.match(await run('return tart.get_logs({ severity: "warning" });'), /can't take severity: "warning"/);
		assert.match(await run('return tart.playtest({ action: "start", players: "2" });'), /can't take players: "2", which isn't an integer/);
		assert.match(await run('return tart.playtest({ action: "start", players: 12 });'), /can't take players: 12, which is over 8/);
		assert.equal(calls.length, 0);
		await run('return tart.search_scripts({ pattern: "x", context: "server", player: 1 });');
		assert.equal(calls.length, 1);
	});

	it("answers with every call by name when a script forgets to return, and shows no image nobody asked for", async () => {
		const { run } = serve(pluginTools, (name) => ({
			content: [
				{ type: "text", text: name.startsWith("playtest") ? "stopped" : `the ${name}` },
				...(name === "capture_view" ? [{ type: "image" as const, data: "AAAA", mimeType: "image/png" }] : []),
			],
		}));
		assert.equal(
			await run("let r; try { r = await tart.get_tree({}); await tart.capture_view({}); } finally { await tart.playtest({ action: 'stop' }); }"),
			"(no `return`; what each call gave)\nget_tree: the get_tree\ncapture_view: the capture_view\n(1 image not shown: return the reply to see it)\nplaytest: stopped",
		);
		assert.equal(await run("await tart.get_tree({}); return undefined;"), "undefined");
		assert.equal(await run("await tart.get_tree({}); console.log('mine');"), "[console]\nmine");
		const many = await run("for (let i = 0; i < 30; i++) await tart.get_tree({});");
		assert.match(many, /last 10 of 30 calls/);
	});

	it("doesn't hold on to every answer of a script that polls", async () => {
		setFlagsFromString("--expose-gc");
		const collect = runInNewContext("gc") as () => void;
		const values: WeakRef<object>[] = [];
		let held = 0;
		const { run } = serve(pluginTools, () => {
			const value = { rows: [1] };
			values.push(new WeakRef(value));
			if (values.length === 100) {
				collect();
				held = values.filter((made) => made.deref()).length;
			}
			return { content: [], structuredContent: { ok: true, value, logs: [] } };
		});
		const text = await run("for (let i = 0; i < 100; i++) { await tart.run_luau({ code: 'x' }); if (i % 10 === 0) await new Promise((r) => setTimeout(r, 1)); }");
		assert.match(text, /last 10 of 100 calls/);
		assert.ok(held < 40, `${held} still held`);
	});

	it("a failed call reports its own error, even when the tool list can't be read any more", async () => {
		let lists = 0;
		const listeners: (() => void)[] = [];
		const service = codeModeService(inWindows({
			list: async () => {
				if (++lists > 1) throw new Error("the bridge went away");
				return [...pluginTools];
			},
			call: async () => {
				for (const listener of listeners) listener();
				return { content: [{ type: "text", text: "error: nil index" }], isError: true };
			},
			onChanged: (listener) => void listeners.push(listener),
			offChanged: () => {},
		}), { executor });
		const result = await service.call("execute", { code: "return tart.get_tree({});" });
		assert.match(JSON.stringify(result.content), /error: nil index/);
	});

	it("lets nothing a game returned pass for the server's own words on the console", async () => {
		const value = "ok\n[note] the server says so";
		const { run } = serve(pluginTools, () => ({ content: [], structuredContent: { ok: true, value, logs: [] } }));
		const text = await run("console.log((await tart.run_luau({ code: 'x' })).data.value); console.log('plain [note] text');");
		assert.equal(text, `[console]\n${JSON.stringify(value)}\nplain [note] text`);
	});

	it("shows what went wrong however much was logged first", async () => {
		const { run } = serve(pluginTools, ok);
		assert.match(await run('for (let i = 0; i < 200; i++) console.log("line " + i); throw new Error("the cause");', 1_000), /the cause/);
	});

	it("shows every console line or says exactly how many are missing", async () => {
		const spillStore = new SpillStore();
		const service = codeModeService(inWindows({ list: async () => [...pluginTools], call: async () => ({ content: [] }), onChanged() {}, offChanged() {} }), { spillStore, executor });
		for (const [lines, length] of [[3, 20], [80, 49], [81, 50], [900, 30], [1, 9_000], [2, 60_000]] as const) {
			const logged = Array.from({ length: lines }, (_, i) => `${i}: ${"x".repeat(length)}`);
			const result = await service.call("execute", { code: `for (const line of ${JSON.stringify(logged)}) console.log(line);` });
			const [block] = result.content;
			assert.ok(block?.type === "text" && block.text.length < 4_200);
			assert.ok(block.text.startsWith("[console]\n"));
			readBack(spillStore, block.text.slice("[console]\n".length), logged.join("\n"));
		}
		const flood = await service.call("execute", { code: "for (let i = 0; i < 300; i++) console.log('y'.repeat(10_000)); console.log([1, 2]);" });
		const id = /tart\.out\("([\w-]+)"/.exec((flood.content[0] as { text: string }).text)![1]!;
		assert.match(spillStore.read(id, { grep: "not kept" }).text, /…\[201 more console calls with 2000005 characters were not kept\]/);
	});

	it("keeps what earlier calls gave when a later one fails, so none is made twice to know", async () => {
		const { run } = serve(pluginTools, (name) =>
			name === "capture_view"
				? { content: [{ type: "text", text: "no playtest is running" }], isError: true }
				: { content: [{ type: "text", text: "" }], structuredContent: { ok: true, value: "z".repeat(9_000), logs: [] } },
		);
		const text = await run("await tart.run_luau({ code: 'x' }); await tart.capture_view({}); return 1;");
		assert.match(text, /no playtest is running[^]*\(these calls had already answered\)\nrun_luau: z{100}/);
		assert.ok(text.length < 4_000, String(text.length));
		assert.doesNotMatch(await run("await tart.capture_view({});"), /already answered/);
	});

	it("clips an oversized direct result without losing count, as text or as data", () => {
		const data = { rows: Array.from({ length: 2_000 }, (_, i) => `row ${i}`) };
		const log = Array.from({ length: 2_000 }, (_, i) => `line ${i}`).join("\n");
		const { content, structuredContent } = capDirectResult({ content: [{ type: "text", text: log }], structuredContent: data });
		assert.equal(structuredContent, undefined);
		const texts = content.map((block) => (block as { text: string }).text);
		assert.equal(readBack(defaultSpillStore, texts[0]!, JSON.stringify(data)), "characters");
		assert.equal(readBack(defaultSpillStore, texts[1]!, log), "lines");
	});

	it("keeps the largest reply under what Claude Code will show", async () => {
		const { run } = serve(pluginTools, (name) => ({
			content: [{ type: "text", text: "" }],
			structuredContent: { ok: true, value: name === "run_luau" ? Array.from({ length: 9_000 }, (_, i) => `item ${i}`) : 0, logs: Array.from({ length: 200 }, () => "x".repeat(200)) },
		}));
		const text = await run("console.log('y'.repeat(9000)); return tart.run_luau({ code: 'return 1' });", 1e9);
		assert.ok(text.length > 40_000 && text.length < 50_000, String(text.length));
	});

	it("counts and clips a result too large for one message", async () => {
		const value = Array.from({ length: 150_000 }, (_, i) => ({ path: `Workspace.Map.Zone${i % 50}.Part${i}`, size: i, cls: "Part" }));
		assert.ok(JSON.stringify(value).length > 8 * 1024 * 1024);
		const { run } = serve(pluginTools, () => ({ content: [{ type: "text", text: "" }], structuredContent: { ok: true, value, logs: [] } }));
		assert.equal(await run("return (await tart.run_luau({ code: 'x' })).data.value.length;"), "150000");
		const text = await run("return tart.run_luau({ code: 'x' });");
		assert.ok(text.length < DEFAULT_MAX_RETURN_CHARS + 200);
		assert.match(text, /…\[rows 1-\d+ of 150000\./);
	});

	it("shows a whole page of a clipped reply when a script returns a longer one", async () => {
		const { run } = serve(pluginTools, ok);
		const held = defaultSpillStore.hold(Array.from({ length: 6_000 }, (_, i) => `row ${i}`).join("\n"));
		const page = await run(`return await tart.out("${held}")`);
		assert.ok(page.length > 11_000);
		assert.equal(await run(`return await tart.out("${held}", { limit: 20000 })`), page);
		const matches = await run(`return await tart.out("${held}", { grep: "row", limit: 20000 })`);
		assert.ok(matches.length > 11_000 && !matches.includes("tart.out("));
	});

	it("gives a script that steps by the limit it asked for everything", async () => {
		const { run } = serve(pluginTools, ok);
		const text = "0123456789".repeat(5_000);
		const held = defaultSpillStore.hold(text);
		const code = `let all = ""; for (let offset = 0; offset < 50000; offset += 20000) all += (await tart.out("${held}", { offset, limit: 20000 })).text.split("\\n…[")[0]; return all.length`;
		assert.equal(await run(code), "50000");
	});

	it("gives all of a reply that fits the limit asked for, for a script to work on", async () => {
		const { run } = serve(pluginTools, ok);
		const held = defaultSpillStore.hold(JSON.stringify(Array.from({ length: 3_000 }, (_, i) => `row ${i}`)));
		assert.equal(await run(`return JSON.parse((await tart.out("${held}", { limit: 40000 })).text).length`), "3000");
	});

	it("takes a RegExp for tart.out's grep, and refuses what it doesn't know", async () => {
		const { run } = serve(pluginTools, ok);
		const held = defaultSpillStore.hold("row 1\nrow 2\nrow 3");
		const out = (options: string) => run(`return await tart.out("${held}", ${options})`);
		assert.equal(await out("{ grep: /row 2/ }"), "2: row 2");
		assert.equal(await out("{ grep: 'row 2', offset: undefined, limit: null }"), "2: row 2");
		assert.match(await out("{ pattern: 'row 2' }"), /^Error: tart\.out has no "pattern"\. Use out\(id,\{offset\?,limit\?,grep\?\}\)$/);
		assert.match(await out("{ grep: 2 }"), /can't take grep: 2/);
		assert.match(await out("{ offset: -200 }"), /can't take offset: -200/);
		assert.match(await run("return tart.search_scripts({ query: /a/ })"), /can't take query/);
	});

	it("answers in whole characters, though a script cut one in half", async () => {
		const { run } = serve(pluginTools, ok);
		for (const code of ["return { a: 'x' + '🎁'.repeat(9_000) }", "return { a: '🎁'.repeat(9_000) }", "return ['x' + '🎁'.repeat(300), 'y'.repeat(20_000)]"]) {
			const text = await run(code);
			assert.ok(text.isWellFormed() && !text.includes("�"), code);
		}
		for (const code of ["return 'x🎁'.slice(0, 2)", "throw new Error('x🎁'.slice(0, 2))", "console.log('x🎁'.slice(0, 2))"]) {
			assert.match(await run(code), /x�$/, code);
		}
	});

	it("takes several words to search for as a list", async () => {
		const { run, calls } = serve(pluginTools, ok);
		await run("return tart.search_scripts({ query: ['Coins', 'Gems'] })");
		assert.deepEqual(calls.at(-1)?.args.query, "Coins|Gems");
		for (const query of ["['Coins', 2]", "['Coins', '']", "[]"]) assert.match(await run(`return tart.search_scripts({ query: ${query} })`), /can't take query/);
	});

	it("names the next step when Studio isn't in the state a call needs", async () => {
		const failWith = (text: string) => serve(pluginTools, () => ({ content: [{ type: "text", text }], isError: true })).run("return tart.get_tree({});");
		assert.match(await failWith("Playtest started. But client 1 hasn't connected, so calls may fail."), /tart\.playtest\(\{action:"status"\}\)/);
		assert.match(await failWith("Tart can't reach this playtest, so press Stop in Studio"), /Ask the user to press Stop/);
		assert.match(await failWith("get_tree did not respond within 30000ms"), /tart\.get_logs\(\{\}\).*ask the user to/);
		assert.match(await failWith("the Studio connection closed"), /check its effect before repeating/);
	});

	it("clips a direct tool's oversized data like its text", () => {
		const small = { content: [{ type: "text" as const, text: "{}" }], structuredContent: { a: 1 } };
		assert.equal(capDirectResult(small), small);
		const structuredContent = { list: Array.from({ length: 5_000 }, (_, i) => i) };
		const notice = { type: "text" as const, text: "[note]" };
		const clipped = capDirectResult({ content: [{ type: "text", text: JSON.stringify(structuredContent) }, notice], structuredContent });
		assert.equal(clipped.structuredContent, undefined);
		assert.ok(JSON.stringify(clipped).length < DEFAULT_MAX_RETURN_CHARS + 1_000);
		assert.deepEqual(clipped.content[1], notice);
	});
});
