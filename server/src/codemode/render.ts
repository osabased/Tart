/**
 * Prints what a script returned in as few tokens as it can while still saying exactly what it was.
 * No two different values print alike: a string that would read as something else is quoted, or stands as it is
 * under a label with its length when quoting would cost more. One that holds JSON prints as that value after `json`. Lists of similar objects name their fields once, and a
 * 32-bit float prints as the number someone typed (0.3) and not as the double it became (0.30000001192092896).
 */

import { clipText, overviewOf, wholeAt, type Clipped } from "../spill.js";
import { Envelope, Unprintable } from "./wire.js";

const MIN_TABLE_ROWS = 4;
const MAX_TABLE_COLUMNS = 24;
const MAX_TABLE_SHARE = 0.85;
const MIN_PREFIX_CHARS = 8;
/** How much of a list is printed both ways to see whether a table is shorter. */
const SAMPLE_ROWS = 50;
const SAMPLE_CHARS = 4_000;

const JSON_LABEL = "json ";
/** Shorter ones cost less quoted. */
const MIN_JSON_CHARS = 60;

/** A string shorter than this is never one that crowds out the others. */
const MIN_HUGE_CHARS = 600;
/** Looking for huge strings among more than this isn't worth it. */
const MAX_COUNTED_STRINGS = 400;
/** What is always shown of a huge string. */
const HEAD_CHARS = 300;
/** Cutting less than this off a string saves nothing: it has to be said. */
const MIN_CUT_CHARS = 60;
/** An object shows more than a list: its fields differ, and their names say what is in it. */
const FIELDS_PER_ITEM = 3;
/** The start of a list is an overview by itself once it has this many items. */
const MIN_START_ITEMS = 8;

/** What a print may take. */
interface Room {
	chars: number;
	/** A string longer than `above` is cut to `head` characters. */
	above?: number;
	head?: number;
	/** How many items of a list are shown. */
	items?: number;
}

/** From the most that an overview shows of everything to the least. */
const OUTLINES = [
	{ items: 20, head: 200 },
	{ items: 20, head: 60 },
	{ items: 24, head: 0 },
	{ items: 8, head: 60 },
	{ items: 8, head: 0 },
	{ items: 3, head: 0 },
].map((outline) => ({ ...outline, above: Math.max(120, outline.head + MIN_CUT_CHARS) }));

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value) as unknown;
	return prototype === Object.prototype || prototype === null;
}

function renderNumber(value: number): string {
	if (Object.is(value, -0)) return "-0";
	if (!Number.isInteger(value) && Math.fround(value) === value) {
		for (let digits = 1; digits <= 9; digits++) {
			const candidate = Number(value.toPrecision(digits));
			if (Math.fround(candidate) === value) return String(candidate);
		}
	}
	return String(value);
}

/** The dotted path every cell of a column starts with, worth naming once. */
function sharedPath(rows: readonly Fields[], column: string): string {
	const first = rows[0]![column];
	if (typeof first !== "string") return "";
	let prefix = first.slice(0, first.lastIndexOf(".") + 1);
	for (const row of rows) {
		const cell = row[column];
		if (typeof cell !== "string") return "";
		while (prefix.length >= MIN_PREFIX_CHARS && !cell.startsWith(prefix)) prefix = prefix.slice(0, prefix.lastIndexOf(".", prefix.length - 2) + 1);
		if (prefix.length < MIN_PREFIX_CHARS) return "";
	}
	return /\s{2}|\n/.test(prefix) ? "" : prefix;
}

interface Table {
	columns: string[];
	prefixes: Record<string, string>;
}

function tableOf(rows: readonly Fields[]): Table | undefined {
	const columns = new Set<string>();
	for (const row of rows) {
		for (const key of Object.keys(row)) columns.add(key);
		if (columns.size > MAX_TABLE_COLUMNS) return undefined;
	}
	if (columns.size === 0) return undefined;
	const prefixes = [...columns].map((column) => [column, sharedPath(rows, column)] as const).filter(([, prefix]) => prefix);
	return { columns: [...columns], prefixes: Object.fromEntries(prefixes) };
}

function countStrings(value: unknown, into: number[]): void {
	if (into.length > MAX_COUNTED_STRINGS) return;
	if (typeof value === "string") into.push(value.length);
	else if (value instanceof Map || value instanceof Set || Array.isArray(value)) for (const item of value) countStrings(item, into);
	else if (value instanceof Envelope) countStrings(value.fields, into);
	else if (isFields(value)) for (const item of Object.values(value)) countStrings(item, into);
}

/** How to cut the strings that alone take a good part of the limit, so all the others can stay whole. Nothing when there are none. */
function roomForHuge(lengths: readonly number[], limit: number): Room | undefined {
	const above = Math.max(limit / 4, MIN_HUGE_CHARS);
	const rest = lengths.filter((length) => length <= above);
	const huge = lengths.length - rest.length;
	if (huge === 0 || lengths.length > MAX_COUNTED_STRINGS) return undefined;
	const left = overviewOf(limit) - rest.reduce((sum, length) => sum + length, 0);
	return { chars: limit, above, head: Math.max(HEAD_CHARS, Math.floor(left / huge)) };
}

/** A list or object part of the way through being printed. */
interface Open {
	unit: "rows" | "items" | "fields";
	name?: string;
	total: number;
	done: number;
	/** Where its last finished item ends, which is where a clipped print may stop. */
	end: number;
}

const FULL = Symbol("full");

/** Writes a value up to a limit and then stops, so a huge one costs only what is shown of it. */
class Printer {
	private readonly parts: string[] = [];
	private readonly open: Open[] = [];
	private length = 0;
	private shortened = 0;
	private skipped = false;
	/** It ran out of room. */
	isFull = false;
	/** How many items it shows of a value that is a list, up to where it ran out of room. */
	start = 0;

	constructor(private readonly room: Room) {}

	print(value: unknown): Clipped {
		const { text, left } = this.finish(() => this.value(value));
		if (this.skipped) return { text, left: "an outline, with <+…> for what it leaves out", hasGaps: true };
		if (this.shortened === 0) return { text, left };
		const strings = `${this.shortened} long string${this.shortened > 1 ? "s" : ""} cut short`;
		return { text, left: left === undefined ? strings : `${left}, ${strings}`, hasGaps: true };
	}

	/** How many of `rows` fit, and how long they are. */
	private measure(rows: readonly Fields[], write: (printer: Printer, row: Fields) => void): { count: number; length: number } {
		const printer = new Printer({ ...this.room, chars: SAMPLE_CHARS });
		let count = 0;
		let length = 0;
		try {
			for (const row of rows) {
				write(printer, row);
				count += 1;
				length = printer.length;
			}
		} catch (err) {
			if (err !== FULL) throw err;
		}
		return { count, length };
	}

	private finish(write: () => void): Clipped {
		try {
			write();
			return { text: this.parts.join("") };
		} catch (err) {
			if (err !== FULL) throw err;
		}
		this.isFull = true;
		const text = this.parts.join("");
		// The outermost list that still fills a good part of the limit: its rows are the reply's own units.
		const cut = this.open.find(({ done, end }) => done > 0 && end >= this.room.chars / 2);
		if (!cut) return { text, left: `the first ${text.length} characters` };
		if (cut === this.open[0]) this.start = cut.done;
		const after = this.open.slice(0, this.open.indexOf(cut)).reduce((sum, { total, done }) => sum + total - done - 1, 0);
		const where = cut.name !== undefined ? ` in ${JSON.stringify(cut.name)}` : cut === this.open[0] ? "" : " in the last list shown";
		return { text: text.slice(0, cut.end), left: `${cut.unit} 1-${cut.done} of ${cut.total}${where}${after > 0 ? `, and ${after} more after it` : ""}` };
	}

	private put(text: string): void {
		const room = this.room.chars - this.length;
		this.parts.push(text.length > room ? text.slice(0, wholeAt(text, room)) : text);
		this.length += Math.min(text.length, room);
		if (text.length > room) throw FULL;
	}

	private each<T>(unit: Open["unit"], items: readonly T[], separator: string, write: (item: T) => void, name?: string): void {
		const open: Open = { unit, name, total: items.length, done: 0, end: 0 };
		const most = (this.room.items ?? Number.POSITIVE_INFINITY) * (unit === "fields" ? FIELDS_PER_ITEM : 1);
		this.open.push(open);
		for (const item of items) {
			if (open.done > 0) this.put(separator);
			if (open.done >= most) {
				this.put(`<+${items.length - open.done} more>`);
				this.skipped = true;
				break;
			}
			write(item);
			open.done += 1;
			open.end = this.length;
		}
		this.open.pop();
	}

	/** A value inside another, where a string is always quoted. */
	private value(value: unknown, name?: string): void {
		if (Array.isArray(value)) this.list(value, name);
		else if (value instanceof Map || value instanceof Set) {
			this.put(value instanceof Map ? "Map(" : "Set(");
			this.list([...value], name);
			this.put(")");
		} else if (value instanceof Envelope) {
			const content = contentOf(value);
			if (!content || content.sections.length > 0) this.fields(value.fields);
			else if (content.value === NIL) this.put("nil");
			else this.value(content.value, name);
		} else if (isFields(value)) this.fields(value);
		else if (typeof value === "string") this.string(value);
		else this.put(scalar(value));
	}

	private string(text: string): void {
		if (text.length > (this.room.above ?? Number.POSITIVE_INFINITY)) return this.shorten(text);
		const json = jsonIn(text);
		if (json === undefined) return this.put(quotedOrRaw(text));
		this.put(JSON_LABEL);
		this.value(json);
	}

	private shorten(text: string): void {
		const { text: kept } = clipText(text, this.room.head!);
		this.put(`${quotedOrRaw(kept)}<+${text.length - kept.length} characters>`);
		this.shortened += 1;
	}

	private fields(fields: Fields): void {
		this.put("{");
		this.each("fields", Object.keys(fields), ",", (key) => {
			this.put(`${JSON.stringify(key)}:`);
			this.value(fields[key], key);
		});
		this.put("}");
	}

	private list(items: readonly unknown[], name?: string): void {
		const rows = items.length >= MIN_TABLE_ROWS && items.every(isFields) ? items : undefined;
		const table = rows && tableOf(rows);
		if (!table || !this.isShorter(table, rows)) {
			this.put("[");
			this.each("items", items, ",", (item) => this.value(item), name);
			this.put("]");
			return;
		}
		this.put(`${this.header(table)}\n`);
		this.each("rows", rows, ",\n", (row) => this.row(table, row), name);
		this.put("]}");
	}

	/**
	 * `{cols:["path","size"],rows:[["A",1],["B",2]]}`, with a shared path pulled out into `prefix`. The bare
	 * keys are what tells it from an object that has those fields, and an empty cell is a field the row lacks.
	 */
	private header({ columns, prefixes }: Table): string {
		const prefix = Object.keys(prefixes).length > 0 ? `,prefix:${JSON.stringify(prefixes)}` : "";
		return `{cols:${JSON.stringify(columns)}${prefix},rows:[`;
	}

	private row({ columns, prefixes }: Table, row: Fields): void {
		this.put("[");
		for (const [index, column] of columns.entries()) {
			if (index > 0) this.put(",");
			if (!Object.hasOwn(row, column)) continue;
			const cell = row[column];
			this.value(Object.hasOwn(prefixes, column) ? (cell as string).slice(prefixes[column]!.length) : cell);
		}
		this.put("]");
	}

	private isShorter(table: Table, rows: readonly Fields[]): boolean {
		const plain = this.measure(rows.slice(0, SAMPLE_ROWS), (printer, row) => printer.fields(row));
		if (plain.count === 0) return false;
		const tabled = this.measure(rows.slice(0, plain.count), (printer, row) => printer.row(table, row));
		if (tabled.count < plain.count) return false;
		const scale = rows.length / plain.count;
		// Between rows: `,` when plain, and `,\n` in a table.
		return this.header(table).length + tabled.length * scale + 2 * rows.length < (plain.length * scale + rows.length) * MAX_TABLE_SHARE;
	}
}

/** What a string holds, when that is JSON as `JSON.stringify` writes it and long enough to print better than it quotes. */
function jsonIn(text: string): object | undefined {
	if (text.length < MIN_JSON_CHARS || !/^(?:\{"[^]*\}|\[[^]*\])$/.test(text)) return undefined;
	try {
		const value = JSON.parse(text) as object;
		return JSON.stringify(value) === text ? value : undefined;
	} catch {
		return undefined;
	}
}

/** A string inside a value. A script has so many line ends, tabs and quotes that it is shorter, and easier to read, as it is. */
function quotedOrRaw(text: string): string {
	const quoted = JSON.stringify(text);
	const raw = `string(${text.length}):\n${text}\n`;
	return raw.length < quoted.length && !READS_AS_SECTION.test(text) ? raw : quoted;
}

function scalar(value: unknown): string {
	switch (typeof value) {
		case "number":
			return renderNumber(value);
		case "bigint":
			return `${value}n`;
		default:
			return value instanceof Unprintable ? `<${value.label}>` : String(value);
	}
}

// How every other kind of value starts, or for a short one, all of it.
const READS_AS_VALUE =
	/^\s*(?:$|"|\[\s*(?:[[\]{"<,\d-]|(?:true|false|null|nil|undefined|NaN|Infinity|Map|Set)\b)|\{\s*(?:[}"]|cols:)|(?:Map|Set)\(|string\(\d+\):|json [[{]|<(?:function|symbol|circular|promise|tart|\w*Error)\b|(?:true|false|null|nil|undefined|-?(?:NaN|Infinity|\d+(?:\.\d+)?(?:e[+-]?\d+)?)n?)\s*$)/;
/** What this server puts on a line of its own around a value. */
const READS_AS_SECTION = /^(?:\[(?:output|note|console)\b|…\[)/m;

/** A string the script logs, which prints as it is unless it could pass for something the server says. */
export function renderLogged(text: string): string {
	return READS_AS_SECTION.test(text) ? renderString(text) : text;
}

function renderString(text: string): string {
	const edgeSpace = !text.includes("\n") && text.trim() !== text;
	if (!edgeSpace && !READS_AS_VALUE.test(text) && !READS_AS_SECTION.test(text)) return text;
	const labelled = `string(${text.length}):\n${text}`;
	// Quoting never makes a string shorter, so a long one needn't be quoted to know.
	if (text.length > SAMPLE_CHARS) return labelled;
	const quoted = JSON.stringify(text);
	return quoted.length <= labelled.length ? quoted : labelled;
}

/** Where one of several texts begins that a script joined. */
const HEADED = /^(?====* ?\S)/m;

/** Text cut to fit: only the huge ones of the parts it has, or else each part to its heading and its size. */
function fitText(text: string, limit: number): Clipped {
	if (text.length <= limit) return { text };
	const parts = text.split(HEADED);
	const cutParts = ({ above, head }: Pick<Room, "above" | "head">) => {
		let cut = 0;
		const shown = parts.map((part) => {
			if (part.length <= above!) return part;
			cut += 1;
			const { text } = clipText(part, part.indexOf("\n") + 1 + head!);
			const kept = part.slice(0, text.length).trimEnd();
			return `${kept}\n<+${part.length - kept.length - 1} characters>\n`;
		});
		return { text: shown.join(""), left: `${cut} of ${parts.length} parts cut short`, hasGaps: true };
	};
	if (parts.length > 2) {
		const huge = roomForHuge(parts.map(({ length }) => length), limit);
		const most = huge && cutParts(huge);
		if (most && most.text.length <= limit) return most;
		const outline = OUTLINES.map(cutParts).find((one) => one.text.length <= overviewOf(limit));
		if (outline) return outline;
	}
	return clipText(text, overviewOf(limit));
}

/** All of a value, or without the huge strings in it if the rest fits, or else an overview: how it begins, or what is in it. */
function fit(value: unknown, limit: number): Clipped {
	const all = new Printer({ chars: limit });
	const whole = all.print(value);
	if (!all.isFull) return whole;

	const lengths: number[] = [];
	countStrings(value, lengths);
	const huge = roomForHuge(lengths, limit);
	if (huge) {
		const printer = new Printer(huge);
		const most = printer.print(value);
		if (!printer.isFull) return most;
	}
	const chars = overviewOf(limit);
	const printer = new Printer({ chars });
	const start = printer.print(value);
	if (printer.start >= MIN_START_ITEMS) return start;
	for (const outline of OUTLINES) {
		const printer = new Printer({ ...outline, chars });
		const shown = printer.print(value);
		if (!printer.isFull) return shown;
	}
	return start;
}

const NIL = Symbol("nil");

function hasOnly(fields: Fields, keys: readonly string[]): boolean {
	return Object.keys(fields).every((key) => keys.includes(key));
}

/** What the server wrapped, as long as the script hasn't put anything of its own in the wrapper. */
function contentOf({ kind, fields }: Envelope): { value: unknown; sections: string[] } | undefined {
	if (kind === "reply") {
		if (Object.hasOwn(fields, "data") && hasOnly(fields, ["data", "images"])) return { value: fields.data, sections: [] };
		if (typeof fields.text === "string" && hasOnly(fields, ["text", "images"])) return { value: fields.text, sections: [] };
		return undefined;
	}
	if (fields.ok !== true || !Array.isArray(fields.logs) || !hasOnly(fields, ["ok", "value", "logs", "truncated", "note"])) return undefined;
	const sections: string[] = [];
	if (fields.note !== undefined) sections.push(`[note] ${String(fields.note)}`);
	if (fields.logs.length > 0) sections.push(`[output${fields.truncated === true ? " (clipped)" : ""}]\n${fields.logs.map(String).join("\n")}`);
	return { value: fields.value ?? NIL, sections };
}

export interface Printed extends Clipped {
	/** What came with the value, such as run_luau's output. Empty for most. */
	sections: string;
}

/** What `return` prints. A reply prints as what is in it, and only a reply: data that merely looks like one is data. */
export function printReturn(value: unknown, limit = Number.POSITIVE_INFINITY): Printed {
	const content = value instanceof Envelope ? contentOf(value) : undefined;
	if (content) {
		const sections = content.sections.join("\n");
		// The value gives way to what came with it, but never by more than half.
		const inner = printReturn(content.value, Math.max(limit / 2, limit - sections.length));
		return { ...inner, sections: [inner.sections, sections].filter(Boolean).join("\n") };
	}
	if (value === NIL) return { text: "nil", sections: "" };
	const json = typeof value === "string" ? jsonIn(value) : undefined;
	if (json !== undefined) {
		const shown = fit(json, limit - JSON_LABEL.length);
		return { ...shown, text: JSON_LABEL + shown.text, sections: "" };
	}
	const clipped = typeof value === "string" ? fitText(renderString(value), limit) : fit(value instanceof Envelope ? { ...value.fields } : value, limit);
	return { ...clipped, sections: "" };
}

export function renderReturn(value: unknown): string {
	const { text, sections } = printReturn(value);
	return sections ? `${text}\n${sections}` : text;
}
