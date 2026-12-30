import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, relative, resolve } from "node:path";
import type { LuauPayload } from "./codemode/luau-history.js";
import { isInside } from "./own-files.js";

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_REMEMBERED = 20;
/** The Luau of a playtest's run, in the order it goes. */
export const RUN_STEPS = [
	{ name: "server", context: "server" },
	{ name: "client", context: "client" },
	{ name: "check", context: "server" },
] as const;
/** The arguments that hold Luau, in whichever tool has them. */
const LUAU_ARGUMENTS = new Set<string>(["code", ...RUN_STEPS.map(({ name }) => name), "waitUntil", "assertion", "source"]);

/** The Luau a tool's arguments run. A `source` is only kept, and a file isn't opened for this. */
export function snippetsIn(args: Record<string, unknown>): string[] {
	const events = Array.isArray(args.events) ? args.events.filter((event) => event && typeof event === "object") : [];
	return [args, ...events].flatMap((given: Record<string, unknown>) =>
		Object.entries(given).flatMap(([key, value]) => (key !== "source" && LUAU_ARGUMENTS.has(key) && typeof value === "string" && !namesFile(value) ? value : [])),
	);
}

/**
 * Whether `text` names a file rather than being Luau. Luau only starts with @ for an attribute, which is `@[...]`, or
 * a word with a space and a function after it.
 */
export function namesFile(text: string): boolean {
	const line = text.trim();
	if (!line.startsWith("@") || line.startsWith("@[") || line.includes("\n")) return false;
	if (/^@\w+\s+(@|--|local\s|function\b)/.test(line)) return false;
	return /\.luau?$/i.test(line) || !/\s/.test(line) || /^@\S*[\\/]/.test(line);
}

/** The project's own word on when each side of a playtest can be played. */
export interface ReadyChecks {
	server?: string;
	client?: string;
	/** Why one that is there can't be used. */
	problem?: string;
}

export const readyFile = (side: "server" | "client"): string => `.tart/ready.${side}.luau`;

/** Reads Luau from the MCP client's folder, for whoever names a file as "@path". Each client's own process has one. */
export class LuauFiles {
	/** What was read, to what errors call it. */
	private readonly names = new Map<string, string>();

	constructor(private readonly folder: string = process.cwd()) {}

	private read(reference: string): string {
		const path = reference.trim().slice(1);
		const refuse = (why: string) => new Error(`Can't read "${path}": ${why}. "@path" takes a .luau or .lua file of up to ${MAX_FILE_BYTES / 1024 / 1024} MB inside ${this.folder}.`);
		const isLuau = (file: string) => /^\.luau?$/i.test(extname(file));
		const asked = resolve(this.folder, path);
		// Before the disk is touched: only looking at a network path already signs in to it.
		if (!isInside(resolve(this.folder), asked)) throw refuse("it is outside that folder");
		if (!isLuau(asked)) throw refuse("it isn't a Luau file");
		let real: string;
		let source: string;
		try {
			const folder = realpathSync.native(this.folder);
			real = realpathSync.native(asked);
			if (!isInside(folder, real) || !isLuau(real)) throw refuse("it links to something else");
			const about = statSync(real);
			if (!about.isFile()) throw refuse("it isn't a file");
			if (about.size > MAX_FILE_BYTES) throw refuse(`it is ${(about.size / 1024 / 1024).toFixed(1)} MB`);
			source = readFileSync(real, "utf8");
		} catch (err) {
			const { code } = err as NodeJS.ErrnoException;
			if (code === undefined) throw err;
			throw refuse(code === "ENOENT" ? "there is no such file" : code);
		}
		// One kind of line end, so `edits` can match across lines.
		const text = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
		if (text.trim() === "") throw refuse("it is empty");
		this.remember(text, relative(resolve(this.folder), asked).replaceAll("\\", "/"));
		return text;
	}

	private remember(text: string, name: string): void {
		this.names.delete(text);
		this.names.set(text, name);
		if (this.names.size > MAX_REMEMBERED) this.names.delete(this.names.keys().next().value!);
	}

	/** A payload with every file it names read. */
	load(luau: LuauPayload): LuauPayload {
		const read = (text: string) => (namesFile(text) ? this.read(text) : text);
		if (typeof luau === "string") return read(luau);
		return Object.fromEntries(Object.entries(luau).map(([name, text]) => [name, read(text)]));
	}

	/** Line numbers are the edited copy's from here on, so its name says so. */
	edited(from: LuauPayload, to: LuauPayload): void {
		const [before, after] = [from, to].map((luau) => (typeof luau === "string" ? { luau } : luau) as Record<string, string>);
		for (const [key, text] of Object.entries(after!)) {
			const name = this.names.get(before![key]!);
			if (name && text !== before![key]) this.remember(text, name.endsWith(" (edited)") ? name : `${name} (edited)`);
		}
	}

	/** `source` marked with its file's name, for Inject.luau. */
	private marked(source: string): string {
		const name = this.names.get(source);
		return name === undefined ? source : `--[[@${name.replaceAll("]", "_")}]]${source}`;
	}

	/** Read anew for each call, so an edit counts at once. */
	readyChecks(): ReadyChecks {
		const checks: ReadyChecks = {};
		for (const side of ["server", "client"] as const) {
			const path = readyFile(side);
			if (!existsSync(resolve(this.folder, path))) continue;
			try {
				checks[side] = this.marked(this.read(`@${path}`));
			} catch (err) {
				checks.problem = (err as Error).message;
			}
		}
		return checks;
	}

	/** A tool's arguments with the files they name read. Code Tart will compile is marked with its file's name. */
	fill(tool: string, args: Record<string, unknown>): Record<string, unknown> {
		// Any other `source` becomes a script of the game's, which should hold the file and nothing else.
		const defines = tool === "define";
		const take = (key: string, value: unknown): unknown => {
			if (typeof value !== "string" || !LUAU_ARGUMENTS.has(key)) return value;
			const source = namesFile(value) ? this.read(value) : value;
			return key === "source" && !defines ? source : this.marked(source);
		};
		const takeAll = (given: object) => Object.fromEntries(Object.entries(given).map(([key, value]) => [key, take(key, value)]));
		const filled = takeAll(args);
		for (const list of ["events", "scripts"]) {
			const items = args[list];
			if (Array.isArray(items)) filled[list] = items.map((item) => (item && typeof item === "object" ? takeAll(item) : item));
		}
		if (defines && args.libs && typeof args.libs === "object" && !Array.isArray(args.libs)) {
			filled.libs = Object.fromEntries(Object.entries(args.libs).map(([name, source]) => [name, take("source", source)]));
		}
		return filled;
	}
}

export const luauFiles = new LuauFiles();
