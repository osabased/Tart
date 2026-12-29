import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(DIST, "..", "src");
const TESTS = /\.test(ing)?\.[jt]s$/;
const UNREADABLE = "unknown";

interface ReadFile {
	mtimeMs: number;
	size: number;
	digest: string;
}

function listFiles(root: string, extension: string): string[] {
	return readdirSync(root, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(extension) && !TESTS.test(entry.name))
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

/** `entry` and the files of ours that it loads. */
function withImports(entry: string): string[] {
	const files = new Set([entry]);
	for (const file of files) {
		for (const [, path] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\b.*"(\.[^"]+)";$/gm)) files.add(join(dirname(file), path!));
	}
	return [...files];
}

/**
 * Identifies a build by what its files say, so rebuilding the same source is the same build. A file
 * is only read again once its time or size moved, which keeps a repeated check to a few stats.
 */
export class Build {
	private readonly read = new Map<string, ReadFile>();
	private readonly startedAs: string;
	private previous: string;

	constructor(private readonly root: string, private readonly files = () => listFiles(root, ".js")) {
		this.startedAs = this.stamp();
		this.previous = this.startedAs;
	}

	get runningStamp(): string {
		return this.startedAs;
	}

	stamp(): string {
		try {
			const hash = createHash("sha256");
			for (const path of this.files()) hash.update(`${relative(this.root, path)}\0${this.digest(path)}\0`);
			return hash.digest("hex").slice(0, 16);
		} catch {
			return UNREADABLE; // a rebuild can delete files mid-scan
		}
	}

	/** Call repeatedly: true once a different build is on disk and has stopped changing between two calls. */
	isReplaced(): boolean {
		const stamp = this.stamp();
		const settled = stamp === this.previous;
		this.previous = stamp;
		return settled && stamp !== this.startedAs && stamp !== UNREADABLE;
	}

	private digest(path: string): string {
		const { mtimeMs, size } = statSync(path);
		const known = this.read.get(path);
		if (known && known.mtimeMs === mtimeMs && known.size === size) return known.digest;
		const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
		this.read.set(path, { mtimeMs, size, digest });
		return digest;
	}
}

export const build = new Build(DIST);

/** Whether a thread that starts now runs the code this process was started with, as one from `entry` in dist/. */
export function fitsOnDisk(entry: string): () => boolean {
	let files: string[] | undefined;
	const part = new Build(DIST, () => (files ??= withImports(join(DIST, entry))));
	return () => part.stamp() === part.runningStamp;
}

/** True when this process runs the build on disk and that build is newer than every source file. */
export function runsLatestSource(): boolean {
	if (build.runningStamp === UNREADABLE || build.stamp() !== build.runningStamp) return false;
	const newest = (paths: string[]) => Math.max(...paths.map((path) => Math.floor(statSync(path).mtimeMs)));
	try {
		return newest(listFiles(SOURCE, ".ts")) <= newest(listFiles(DIST, ".js"));
	} catch {
		return false;
	}
}
