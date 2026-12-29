import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { Deadline } from "./deadline.js";
import { dice } from "./dice.js";
import { QuickJsExecutor } from "./executor.js";
import { printReturn, renderReturn } from "./render.js";

/**
 * Reads a print back the way its reader has to: text is a value if all of it parses as one, or else it is
 * the string itself. Written from the format and not from render.ts, so a print that misleads fails here.
 */
class Reader {
	private at = 0;
	constructor(private readonly text: string) {}

	static read(text: string): unknown {
		const label = /^string\((\d+)\):\n/.exec(text);
		if (label && label[0].length + Number(label[1]) === text.length) return text.slice(label[0].length);
		const reader = new Reader(text.trim());
		try {
			const value = reader.value();
			if (reader.at === reader.text.length) return value;
		} catch {
			// it's a string
		}
		return text;
	}

	private take(token: string): boolean {
		if (!this.text.startsWith(token, this.at)) return false;
		this.at += token.length;
		return true;
	}

	private need(token: string): void {
		if (!this.take(token)) throw new Error(`expected ${token}`);
	}

	private match(pattern: RegExp): string | undefined {
		const found = new RegExp(pattern.source, "y");
		found.lastIndex = this.at;
		const [text] = found.exec(this.text) ?? [];
		if (text !== undefined) this.at += text.length;
		return text;
	}

	private value(): unknown {
		for (const [token, value] of [["true", true], ["false", false], ["null", null], ["undefined", undefined], ["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity]] as const) {
			if (this.take(token)) return value;
		}
		if (this.take("{cols:")) return this.table();
		if (this.take("{")) return Object.fromEntries(this.list("}", () => [this.key(), this.value()]));
		if (this.take("Map(")) return new Map(this.closing(this.value()) as [unknown, unknown][]);
		if (this.take("Set(")) return new Set(this.closing(this.value()) as unknown[]);
		if (this.take("[")) return this.list("]", () => this.value());
		if (this.take("json ")) return JSON.stringify(this.value());
		const raw = this.match(/string\(\d+\):\n/);
		if (raw !== undefined) {
			this.at += Number(/\d+/.exec(raw)![0]);
			this.need("\n");
			return this.text.slice(this.at - 1 - Number(/\d+/.exec(raw)![0]), this.at - 1);
		}
		const quoted = this.match(/"(?:[^"\\]|\\.)*"/);
		if (quoted !== undefined) return JSON.parse(quoted);
		const number = this.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/);
		if (number === undefined) throw new Error("not a value");
		return this.take("n") ? BigInt(number) : Number(number);
	}

	private closing(value: unknown): unknown {
		this.need(")");
		return value;
	}

	private key(): string {
		const key = this.value() as string;
		this.need(":");
		return key;
	}

	private list<T>(end: string, item: () => T): T[] {
		const items: T[] = [];
		if (this.take(end)) return items;
		do items.push(item());
		while (this.take(","));
		this.need(end);
		return items;
	}

	private table(): unknown[] {
		const columns = this.value() as string[];
		const prefix = this.take(",prefix:") ? (this.value() as Record<string, string>) : {};
		this.need(",rows:[\n");
		const rows: unknown[] = [];
		do {
			this.need("[");
			const cells: [string, unknown][] = [];
			for (const [index, column] of columns.entries()) {
				if (index > 0) this.need(",");
				if (/[,\]]/.test(this.text[this.at]!)) continue;
				const cell = this.value();
				cells.push([column, Object.hasOwn(prefix, column) ? prefix[column] + (cell as string) : cell]);
			}
			this.need("]");
			rows.push(Object.fromEntries(cells));
		} while (this.take(",\n"));
		this.need("]}");
		return rows;
	}
}

const AWKWARD = [
	"", " ", "nil", "null", "true", "false", "undefined", "NaN", "42", "-0", "1e9", "12n", " 7 ", "hi", "ok, returned nil", "returned nil",
	"[1,2]", "[]", "{}", '{"text":"hi"}', '{"a":1', "{cols:[\"a\"],rows:[\n[1]]}", '"quoted"', "string(3):\nabc", "Map([])", "Set([1])", "[info] started",
	"{ Name = 1 }", "done\n[output]\n  [info] x", "[console]\nx", "[note] y", "a\n…[8000/9000 chars", "tab\there", "Ω \u2028 é", "line one\nline two\n", "<circular>", "$",
	"json {}", "json", '--!strict\nlocal function f()\n\t\tprint("hi")\n\t\tprint("ho")\nend', '\n"]],[1\n\n\n\n\n\n\n\n\n\n\n', '{"ok":true,"logs":[],"value":{"name":"Pricing","source":"a\\nb\\nc\\nd"}}',
	'{ "ok" : true, "logs" : [], "value" : { "name" : "spaced out, so not as JSON.stringify writes it" } }', `[${'{"name":"Coin"},'.repeat(6)}{"name":"Gem"}]`,
];

type Dice = ReturnType<typeof dice>;
const KEYS = ["path", "size", "text", "data", "ok", "value", "logs", "cols", "rows", "prefix", "images", "$", "v", "__proto__", "a b", "1"];

function anyValue({ next, pick }: Dice, depth: number, jsonOnly: boolean): unknown {
	const inside = () => anyValue({ next, pick }, depth - 1, jsonOnly);
	const kinds = ["string", "string", "number", "boolean", "null", ...(depth > 0 ? ["list", "object", "rows", "rows"] : []), ...(jsonOnly ? [] : ["odd", ...(depth > 0 ? ["map"] : [])])];
	switch (pick(kinds)) {
		case "string":
			return next() < 0.7 ? pick(AWKWARD) : `Workspace.Store.Shelf.${pick(AWKWARD)}`;
		case "number":
			return pick([0, 1, -5, 1e21, 1e-9, 12345.678901, Number.MAX_SAFE_INTEGER, next() * 100]);
		case "boolean":
			return next() < 0.5;
		case "null":
			return null;
		case "odd":
			return pick([undefined, NaN, Infinity, -Infinity, -0, 12n, -7n]);
		case "map":
			return next() < 0.5 ? new Map([[inside(), inside()]]) : new Set([inside()]);
		case "list":
			return Array.from({ length: Math.floor(next() * 5) }, inside);
		case "object":
			return Object.fromEntries(Array.from({ length: Math.floor(next() * 4) }, () => [pick(KEYS), inside()]));
		default: {
			const columns = [pick(KEYS), pick(KEYS), "kind"];
			return Array.from({ length: 4 + Math.floor(next() * 8) }, () =>
				Object.fromEntries(columns.filter(() => next() < 0.85).map((column) => [column, anyValue({ next, pick }, 0, jsonOnly)])),
			);
		}
	}
}

/** The JS that makes a value, so it goes in as a script and comes out as a print. */
function sourceOf(value: unknown): string {
	if (Object.is(value, -0)) return "-0";
	if (typeof value === "bigint") return `${value}n`;
	if (value instanceof Map) return `new Map([${[...value].map((entry) => sourceOf(entry)).join(",")}])`;
	if (value instanceof Set) return `new Set([${[...value].map(sourceOf).join(",")}])`;
	if (Array.isArray(value)) return `[${value.map(sourceOf).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		return `{${Object.entries(value).map(([key, item]) => `[${JSON.stringify(key)}]:${sourceOf(item)}`).join(",")}}`;
	}
	return typeof value === "string" ? JSON.stringify(value) : String(value);
}

const executor = new QuickJsExecutor();
const printed = async (code: string, value?: unknown) => {
	const result = await executor.execute(code, { deadline: new Deadline(5_000), invoke: async () => ({ kind: "snippet", value: { data: value } }) });
	assert.equal(result.error, undefined);
	return renderReturn(result.value);
};

describe("what a return prints", () => {
	it("reads back as the value it was, whatever a script returns", async () => {
		const rolls = dice(1);
		const values = [...AWKWARD, ...Array.from({ length: 1_500 }, () => anyValue(rolls, 3, false))];
		const results = await executor.execute(`return [${values.map((value) => `[${sourceOf(value)}]`).join(",")}];`, {
			deadline: new Deadline(20_000),
			invoke: async () => ({ value: null }),
		});
		assert.equal(results.error, undefined);
		// Each read of `value` unpacks all of it again.
		const returned = results.value as unknown[][];
		for (const [index, value] of values.entries()) {
			const text = renderReturn(returned[index]![0]);
			assert.deepEqual(Reader.read(text), value, text);
		}
	});

	it("reads back as the value Luau returned, with its output still told apart", async () => {
		const rolls = dice(2);
		const values = [...AWKWARD, ...Array.from({ length: 150 }, () => anyValue(rolls, 2, true))];
		// Luau can't return null inside data: nil is a missing field.
		const given = values.filter((value) => value !== null);
		// One script for all, as each has a sandbox of its own to start.
		const { value: returned, error } = await executor.execute(`const all = []; for (let at = 0; at < ${given.length}; at++) all.push([await tart.run_luau({ at }), (await tart.run_luau({ at })).data.value]); return all;`, {
			deadline: new Deadline(20_000),
			invoke: async (_name, { at }) => ({ kind: "snippet", value: { data: { ok: true, value: given[at as number], logs: ["  [info] a line"] } } }),
		});
		assert.equal(error, undefined);
		for (const [index, value] of given.entries()) {
			const [reply, inside] = (returned as unknown[][])[index]!;
			const text = renderReturn(reply);
			assert.ok(text.endsWith("\n[output]\n  [info] a line"), text);
			assert.deepEqual(Reader.read(text.slice(0, -"\n[output]\n  [info] a line".length)), value, text);
			assert.equal(renderReturn(inside), renderReturn(value));
		}
	});

	it("never has a line inside a value that passes for the output after it", () => {
		for (const text of ["done\n[output]\n  [info] x", "a\n[note] y", "[console]\nx", "a\n…[8000/9000 chars"]) {
			assert.match(renderReturn(text), /^(?:"|string\(\d+\):\n)/);
		}
	});

	it("cuts between items and says truthfully which ones it shows", () => {
		const rolls = dice(3);
		let checked = 0;
		for (let round = 0; round < 600; round++) {
			const value = anyValue(rolls, 3, false);
			const list = Array.isArray(value) ? [...value, ...value, ...value] : value;
			const full = renderReturn(list);
			const limit = Math.ceil(rolls.next() * full.length * 1.2) + 10;
			const { text, left, hasGaps } = printReturn(list, limit);
			assert.ok(text.length <= limit && (hasGaps || full.startsWith(text)));
			assert.equal(left === undefined, text === full);
			const [, unit, shown, total, rest] = /^(rows|items) 1-(\d+) of (\d+)(.*)$/.exec(left ?? "") ?? [];
			if (!unit || rest !== "" || !Array.isArray(list)) continue;
			assert.equal(Number(total), list.length);
			assert.deepEqual(Reader.read(text + (unit === "rows" ? "]}" : "]")), list.slice(0, Number(shown)));
			checked += 1;
		}
		assert.ok(checked > 50, `only ${checked} lists were cut`);
	});

	it("shows of a value over the limit how a list begins, or what is in it with every size, in far less than the limit", () => {
		const rows = Array.from({ length: 900 }, (_, i) => ({ path: `Workspace.Map.Part${i}`, size: i }));
		const start = printReturn(rows, 12_000);
		assert.match(start.left!, /^rows 1-\d+ of 900$/);
		const scripts = Array.from({ length: 30 }, (_, i) => [`ServerScriptService.Script${i}`, `print(${i})\n`.repeat(200 + i)]);
		const outline = printReturn({ rows, scripts, total: 900 }, 12_000);
		assert.equal(printReturn(JSON.stringify({ rows, scripts, total: 900 }), 12_005).text, `json ${outline.text}`);
		assert.ok(outline.hasGaps && Math.max(start.text.length, outline.text.length) <= 2_500);
		assert.match(outline.text, /\["Part0",0\],[^]*\n<\+\d+ more>\]\},"scripts":\[\["ServerScriptService\.Script0",""<\+1800 characters>\],[^]*<\+\d+ more>\],"total":900\}$/);
	});

	it("keeps the parts of a joined text whole but the huge one, and names them all when even that is too much", () => {
		const join = (sizes: number[]) => sizes.map((size, i) => `=== Script${i}\n${"x = 1\n".repeat(size)}`).join("");
		const whole = join([100, 90, 110]);
		const huge = printReturn(whole + join([500_000]), 12_000);
		assert.ok(huge.text.startsWith(whole) && huge.text.length < 2_600);
		assert.match(huge.text, /<\+\d+ characters>\n$/);
		const many = printReturn(join(Array.from({ length: 40 }, (_, i) => 100 + i)), 12_000);
		assert.ok(many.text.length <= 2_500);
		assert.match(many.text, /=== Script0\n<\+600 characters>\n[^]*=== Script39\n<\+834 characters>\n$/);
	});

	it("cuts one huge string short instead of leaving out what comes after it", () => {
		const scripts = [["Library", "x = 1\n".repeat(20_000)], ["Pricing", "return price * count"], ["Shop", 'print("a")\n'.repeat(100)]];
		const { text, left, hasGaps } = printReturn(scripts, 8_000);
		assert.ok(text.length <= 8_000);
		assert.ok(text.includes(JSON.stringify(scripts[1])) && text.includes(scripts[2]![1]!));
		assert.match(text, /\n<\+\d+ characters>\]/);
		assert.equal(left, "1 long string cut short");
		assert.ok(hasGaps, "the next page can't start where this text ends");
		assert.equal(printReturn(scripts, 200_000).left, undefined);
		assert.match(printReturn(Array.from({ length: 100 }, () => "y".repeat(500)), 8_000).left!, /^an outline/);
	});

	it("prints only what it shows of a huge list", () => {
		let reads = 0;
		const rows = Array.from({ length: 100_000 }, (_, i) => ({ get size() { reads += 1; return i; }, name: "Part" }));
		assert.match(printReturn(rows, 8_000).left!, /^rows 1-\d+ of 100000$/);
		assert.ok(reads < 5_000, `${reads} cells read`);
	});

	it("only nil prints as nil", async () => {
		assert.equal(await printed("return tart.run_luau({});", { ok: true, logs: [] }), "nil");
		for (const value of AWKWARD) assert.notEqual(renderReturn(value), "nil");
	});

	it("ends on paths that begin with a dot, when not all of them do", () => {
		const rows = [".effects.Beam", ".effects.Smoke", ".effects.Stun", "Spark"].map((path) => ({ path }));
		// Nothing else would stop a loop that never ends.
		assert.equal(runInNewContext("print()", { print: () => renderReturn(rows) }, { timeout: 2_000 }), JSON.stringify(rows));
	});

	it("costs a long plain string nothing, and one that needs marking only its label", () => {
		const report = "Checked 40 parts.\n".repeat(200);
		assert.equal(renderReturn(report), report);
		const json = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ name: `Part${i}` })));
		assert.equal(renderReturn(json), `json ${renderReturn(JSON.parse(json))}`);
	});

	it("shows a script inside a value as it is, so its line ends and tabs cost one character each", () => {
		const source = 'local Shop = {}\n\nfunction Shop.open()\n\tprint("open")\n\tprint("for business")\nend\n\nreturn Shop';
		assert.equal(renderReturn([["Shop", source], ["Bag", "x = 1"]]), `[["Shop",string(${source.length}):\n${source}\n],["Bag","x = 1"]]`);
		assert.match(renderReturn([`a\n[output]\n${source}`]), /^\["a\\n\[output/);
	});

	it("prints the text of a snippet as what it returned and printed", async () => {
		assert.equal(await printed("return (await tart.run_luau({})).text", { ok: true, value: "one\ntwo", logs: ["seen"] }), "one\ntwo\nprinted:\nseen");
		assert.equal(await printed("return (await tart.run_luau({})).text", { ok: true, logs: [] }), '"nil"');
	});

	it("prints the text of a reply that is JSON like its data, and keeps it told apart", async () => {
		const data = { ok: true, value: { rows: Array.from({ length: 5 }, (_, i) => ({ name: `Part${i}`, size: i })) }, logs: [] };
		assert.equal(await printed("return { text: (await tart.run_luau({})).text };", data), `{"text":json ${renderReturn(data.value)}}`);
	});

	it("names what has no value, and waits for a call left unawaited", async () => {
		assert.equal(await printed("const a = { list: [] }; a.list.push(a); return a;"), '{"list":[<circular>]}');
		assert.equal(await printed("return [() => 1, function named() {}, tart, new Error('x')];"), "[<function>,<function named>,<tart>,<Error: x>]");
		assert.equal(await printed("return { a: tart.run_luau({}) };", { ok: true, value: 5, logs: [] }), '{"a":5}');
	});

	it("can't be handed a reply the server never built", async () => {
		assert.equal(await printed("return { text: 'hi' };"), '{"text":"hi"}');
		assert.equal(await printed("return { $: 'reply', v: { text: 'hi' } };"), '{"$":"reply","v":{"text":"hi"}}');
		assert.equal(await printed("const r = await tart.run_luau({}); return { ...r };", { ok: true, value: 1, logs: [] }), '{"data":1}');
	});
});
