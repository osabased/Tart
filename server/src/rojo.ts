import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { TartError } from "./bridge/calls.js";
import { log } from "./config.js";
import { TartErrorCode } from "./protocol.js";

/** The names from the service down: a name can hold a dot, so a dotted path can't be taken apart again. */
export type Names = string[];

function isNames(value: unknown): value is Names {
	return Array.isArray(value) && value.every((name) => typeof name === "string");
}

/** One script as Studio currently has it. */
export interface ScriptHash {
	path: Names;
	className: string;
	hash: number;
}

export interface Drift {
	path: string;
	file?: string;
	problem: "differs" | "not on disk" | "not in studio";
}

/**
 * FNV-1a, 32-bit. Not a checksum anyone should trust for security, but this only ever compares a
 * file against itself, and it's short enough to reimplement exactly in Luau — which matters more
 * than the hash being good, since both sides have to agree byte for byte.
 */
function fnv1a(text: string): number {
	let hash = 2166136261;
	// Luau's strings are bytes.
	for (const byte of Buffer.from(text)) {
		hash ^= byte;
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	return hash;
}

/** Line endings and a trailing newline are the editor's business, not a real difference. */
function normalize(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\s+$/, "");
}

const isSameText = (a: string, b: string): boolean => normalize(a) === normalize(b);

const MODULE_SUFFIXES = [".luau", ".lua"];
const SUFFIXES: Record<string, string[]> = {
	ModuleScript: MODULE_SUFFIXES,
	// Without emitLegacyScripts, Rojo makes client and plugin files a Script too, and only its RunContext differs.
	Script: [".server", ".client", ".plugin", ""].flatMap((kind) => MODULE_SUFFIXES.map((suffix) => kind + suffix)),
	LocalScript: [".client.luau", ".client.lua"],
};
const SCRIPT_FILE = /^(.*?)((?:\.server|\.client|\.plugin)?\.luau?)$/;
const PROJECT_FILE = /^(.*)\.project\.jsonc?$/;
/** What else Rojo makes a script of, or a model that can hold some: no text of it can be compared. */
const MADE_FILE = /^(.*?)(?:\.model)?\.(?:jsonc?|toml|ya?ml|rbxmx?)$/;

/** The Rojo project this process was started in: the one of its chat. Not the shared bridge's, which any chat may have started. */
export function findProject(): string | undefined {
	if (process.env.TART_PROJECT) return resolve(process.env.TART_PROJECT);

	let dir = process.cwd();
	for (;;) {
		const candidate = join(dir, "default.project.json");
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/**
 * The script files behind the `$path` mounts of a Rojo project, which is all that's needed to answer
 * "does Studio still agree with the repo". Nothing else in the project file matters here.
 */
export class RojoMap {
	/** By path and then by suffix, since a module and a client script can share a name. */
	private readonly files = new Map<string, Map<string, string>>();
	/** By path: whether Rojo takes away what it has no file for there. Where nothing is said, what is above it decides. */
	private readonly isWhole = new Map<string, boolean>();
	/** What a project says to pass over, and the folder it is said of. */
	private readonly ignored: { base: string; glob: RegExp }[] = [];
	/** Why a comparison with these files may be wrong, or lack some. */
	private readonly notes = new Set<string>();
	isEmpty = true;

	constructor(readonly projectPath: string) {
		this.read(readJsonc(projectPath), [], projectPath);
	}

	private read({ tree, globIgnorePaths, syncRules }: Record<string, unknown>, path: Names, file: string): void {
		const base = dirname(file);
		if (Array.isArray(syncRules) && syncRules.length > 0) this.notes.add(`The syncRules of ${file} aren't taken into account, so files they are about may be listed wrongly.`);
		if (Array.isArray(globIgnorePaths)) this.ignored.push(...globIgnorePaths.map((glob) => ({ base: base + sep, glob: new RegExp(`^${globSource(String(glob).replaceAll(sep, "/"))}$`) })));
		this.collect(tree, path, base);
	}

	private collect(node: unknown, path: Names, base: string): void {
		const { $path, $ignoreUnknownInstances, ...rest } = (typeof node === "object" ? (node ?? {}) : {}) as Record<string, unknown>;
		// A mount inside another one is what Rojo syncs there.
		for (const [key, child] of Object.entries(rest)) {
			if (!key.startsWith("$")) this.collect(child, [...path, key], base);
		}
		const target = typeof $path === "string" ? $path : ($path as { optional?: string } | undefined)?.optional;
		if (target !== undefined) this.mount(resolve(base, target), path);
		if (target === undefined || $ignoreUnknownInstances === true) this.isWhole.set(JSON.stringify(path), false);
	}

	private mount(target: string, path: Names): void {
		const found = statSync(target, { throwIfNoEntry: false });
		if (!found) return;
		this.isEmpty = false;
		if (found.isDirectory()) this.addFolder(target, path, true);
		else this.addFile(target, path, true);
	}

	/** `isNamed` when a project's tree says what it is called. */
	private addFolder(dir: string, path: Names, isNamed: boolean): void {
		const entries = readdirSync(dir, { withFileTypes: true });
		const project = entries.find(({ name }) => PROJECT_FILE.exec(name)?.[1] === "default");
		if (project) {
			this.addProject(join(dir, project.name), path, isNamed);
			return;
		}
		// The tree may name a folder in here too, and say to leave alone what is in it.
		if (!this.isWhole.has(JSON.stringify(path))) this.isWhole.set(JSON.stringify(path), true);
		for (const entry of entries) {
			const full = join(dir, entry.name);
			// What makes the folder itself counts in any case.
			const isOwn = entry.name === "init.meta.json" || SCRIPT_FILE.exec(entry.name)?.[1] === "init";
			if (!isOwn && this.ignored.some(({ base, glob }) => full.startsWith(base) && glob.test(full.slice(base.length).replaceAll(sep, "/")))) continue;
			const isFolder = entry.isDirectory() || (entry.isSymbolicLink() && statSync(full, { throwIfNoEntry: false })?.isDirectory());
			if (isFolder) this.addFolder(full, [...path, entry.name], false);
			else this.addFile(full, path, false);
		}
	}

	/** `path` is the file's own when it `isNamed`, or else its folder's. */
	private addFile(file: string, path: Names, isNamed: boolean): void {
		const name = basename(file);
		const own = (stem = "") => (isNamed ? path : [...path, stem]);
		const script = SCRIPT_FILE.exec(name);
		if (script) {
			const [, stem, suffix = ""] = script;
			// init.luau names the folder it sits in, not a child of it.
			const at = stem === "init" ? path : own(stem);
			if (at.length === 0) return;
			const files = this.files.get(JSON.stringify(at)) ?? new Map<string, string>();
			this.files.set(JSON.stringify(at), files);
			if (!files.has(suffix)) files.set(suffix, file);
		} else if (name === "init.meta.json") {
			if (this.readInside(file).ignoreUnknownInstances === true) this.isWhole.set(JSON.stringify(path), false);
		} else if (PROJECT_FILE.test(name)) {
			this.addProject(file, own(PROJECT_FILE.exec(name)?.[1]), isNamed);
		} else if (MADE_FILE.test(name)) {
			this.isWhole.set(JSON.stringify(own(MADE_FILE.exec(name)?.[1])), false);
		}
	}

	/** A package's own project, which says what it is called unless the tree that led here does. */
	private addProject(file: string, path: Names, isNamed: boolean): void {
		const project = this.readInside(file);
		this.read(project, !isNamed && typeof project.name === "string" ? [...path.slice(0, -1), project.name] : path, file);
	}

	/** What a file inside the project holds, or nothing and a note of why. */
	private readInside(file: string): Record<string, unknown> {
		try {
			return readJsonc(file);
		} catch (err) {
			this.notes.add(`${file} couldn't be read, so nothing it says is taken into account: ${(err as Error).message}`);
			return {};
		}
	}

	/** The disk file backing a DataModel path, or undefined when Rojo doesn't manage it. */
	fileFor(path: Names, className: string): string | undefined {
		return this.filesFor(path, className)[0];
	}

	private filesFor(path: Names, className: string): string[] {
		const files = this.files.get(JSON.stringify(path));
		return (SUFFIXES[className] ?? MODULE_SUFFIXES).flatMap((suffix) => files?.get(suffix) ?? []);
	}

	/** Whether a script there that has no file is drift, not someone else's business. */
	private isManaged(path: Names): boolean {
		if (this.files.has(JSON.stringify(path))) return true;
		if (this.isWhole.get(JSON.stringify(path)) === false) return false;
		for (let length = path.length - 1; length >= 0; length -= 1) {
			const isWhole = this.isWhole.get(JSON.stringify(path.slice(0, length)));
			if (isWhole !== undefined) return isWhole;
		}
		return false;
	}

	/**
	 * `root` is what Studio looked under, so only the files that belong there are missed. `skipped` counts the scripts that
	 * no script file makes, which nothing is known about.
	 */
	compare(scripts: ScriptHash[], root: Names = []): { drift: Drift[]; skipped: number; notes?: string[] } {
		const drift: Drift[] = [];
		const seen = new Set<string>();
		let skipped = 0;

		for (const script of scripts) {
			if (!this.isManaged(script.path)) {
				skipped += 1;
				continue;
			}
			const files = this.filesFor(script.path, script.className);
			const key = JSON.stringify(script.path);
			for (const file of files.length > 0 ? files : (this.files.get(key)?.values() ?? [])) seen.add(key + file);

			const [file] = files;
			if (!file) {
				drift.push({ path: script.path.join("."), problem: "not on disk" });
				continue;
			}
			if (fnv1a(normalize(readFileSync(file, "utf8"))) !== script.hash) {
				drift.push({ path: script.path.join("."), file, problem: "differs" });
			}
		}

		// A file Studio never received shows up too.
		for (const [key, files] of this.files) {
			const path = JSON.parse(key) as Names;
			if (!root.every((name, index) => path[index] === name)) continue;
			for (const file of files.values()) if (!seen.has(key + file)) drift.push({ path: path.join("."), file, problem: "not in studio" });
		}
		return { drift, skipped, ...(this.notes.size > 0 && { notes: [...this.notes] }) };
	}
}

/** JSON as Rojo reads it, with comments and trailing commas. */
export function readJsonc(file: string): Record<string, unknown> {
	const bare = readFileSync(file, "utf8").replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[^]*?\*\//g, (_, text?: string) => text ?? " ");
	return (JSON.parse(bare.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[\]}])/g, "$1")) ?? {}) as Record<string, unknown>;
}

/** A glob as Rojo reads it, where `*` crosses folders too. */
function globSource(glob: string): string {
	return glob.replace(/\{([^{}]*)\}|\[([!^]?)(\]?[^\]]*)\]|\\.|\*\*\/|\*+|\?|[.+^$()|[\]\\]/g, (part, choices?: string, not?: string, letters?: string) => {
		if (choices !== undefined) return `(?:${choices.split(",").map(globSource).join("|")})`;
		if (letters !== undefined) return `[${not && "^"}${letters.replace(/[\\\]^]/g, "\\$&")}]`;
		if (/^\\./.test(part)) return part.replace(/\\(?=\w)/, "");
		return { "**/": "(?:.*/)?", "?": "." }[part] ?? (part.startsWith("*") ? ".*" : `\\${part}`);
	});
}

/** The project of the chat that asked, or why there is none. Read anew, since the bridge outlives many edits of it. */
export function rojoMap(path: string | undefined): RojoMap | string {
	if (path === undefined) {
		return "the chat that asked wasn't started in a Rojo project, so there are no files to go with Studio's scripts. Start it from the project folder, or set TART_PROJECT to the default.project.json";
	}
	try {
		const map = new RojoMap(path);
		return map.isEmpty ? `${path} syncs no folder` : map;
	} catch (err) {
		return `couldn't read ${path}: ${(err as Error).message}`;
	}
}

function requireMap(project: string | undefined): RojoMap {
	const map = rojoMap(project);
	if (typeof map === "string") throw new TartError(TartErrorCode.InvalidRequest, map);
	return map;
}

/** Answers the plugin's `source/drift`. */
export function driftOf(project: string | undefined, { scripts, root }: { scripts?: ScriptHash[]; root?: unknown }): Record<string, unknown> {
	const map = requireMap(project);
	const known = (scripts ?? []).filter((entry) => isNames(entry?.path) && typeof entry?.hash === "number");
	return { projectPath: map.projectPath, ...map.compare(known, isNames(root) ? root : []) };
}

/**
 * Answers the plugin's `source/write`: writes a script's file on disk -- the one Rojo syncs it from -- so an applied fix
 * lands in the repo, not just in Studio. Refuses anything Rojo doesn't manage: that file is someone else's, and Studio is
 * the only copy anyway.
 */
export function writeSource(project: string | undefined, { path, className, source, base, isRestore }: { path?: unknown; className?: unknown; source?: unknown; base?: unknown; isRestore?: unknown }): { file: string; previous: string } {
	const map = requireMap(project);
	if (!isNames(path) || typeof className !== "string" || typeof source !== "string") {
		throw new TartError(TartErrorCode.InvalidParams, "source/write needs path, className and source");
	}
	const file = map.fileFor(path, className);
	if (!file) throw new TartError(TartErrorCode.InvalidRequest, `Rojo has no file for ${path.join(".")}; it only exists in Studio`);
	const previous = readFileSync(file, "utf8");
	if (typeof base === "string" && !isSameText(previous, base) && !isSameText(previous, source)) {
		const why = isRestore === true ? "was edited meanwhile, which that would undo" : "isn't what Studio has, so edits to Studio's copy would undo what differs. Sync it with Rojo first";
		throw new TartError(TartErrorCode.InvalidRequest, `${file} ${why}`);
	}
	writeFileSync(file, source);
	log(`wrote ${file}`);
	return { file, previous };
}
