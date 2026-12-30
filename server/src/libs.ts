import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { config } from "./config.js";
import { replaceFile } from "./own-files.js";

export const LIB_NAME_RE = /^[A-Z][A-Za-z0-9_]{0,31}$/;
const MAX_LIBS_PER_PLACE = 32;
const MAX_LIB_BYTES_PER_PLACE = 256 * 1024;

export interface StoredLib {
	name: string;
	source: string;
	hash: string;
	exports: string[];
}

export interface LibPayload {
	hash: string;
	source: string;
}

export interface LibSummary {
	name: string;
	hash: string;
	exports: string[];
	bytes: number;
}

function safePlaceDir(placeId: string): string {
	return placeId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "default";
}

export function hashSource(source: string): string {
	return createHash("sha256").update(source, "utf8").digest("hex").slice(0, 16);
}

/**
 * Per-place library store persisted under `~/.tart/libs/<placeId>/<Name>.luau`.
 * Keeps reusable Luau helpers on the server so models define them once and never
 * re-emit them in later turns, across Edit, playtest server/client, and restarts.
 */
export class LibStore {
	private readonly byPlace = new Map<string, Map<string, StoredLib>>();

	constructor(
		private readonly rootDir: string = resolve(config.stateDir, "libs"),
		private readonly maxLibsPerPlace: number = MAX_LIBS_PER_PLACE,
		private readonly maxBytesPerPlace: number = MAX_LIB_BYTES_PER_PLACE,
	) {}

	private placeMap(placeId: string): Map<string, StoredLib> {
		let map = this.byPlace.get(placeId);
		if (!map) {
			map = new Map<string, StoredLib>();
			this.byPlace.set(placeId, map);
			this.loadPlaceFromDisk(placeId, map);
		}
		return map;
	}

	private placeDir(placeId: string): string {
		return join(this.rootDir, safePlaceDir(placeId));
	}

	private loadPlaceFromDisk(placeId: string, map: Map<string, StoredLib>): void {
		const dir = this.placeDir(placeId);
		if (!existsSync(dir)) return;
		try {
			let savedExports: Record<string, string[]> = {};
			try {
				savedExports = JSON.parse(readFileSync(join(dir, "_meta.json"), "utf8")) as Record<string, string[]>;
			} catch {
				// None were saved, or not whole.
			}
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".luau")) continue;
				const name = file.slice(0, -5);
				if (!LIB_NAME_RE.test(name)) continue;
				const source = readFileSync(join(dir, file), "utf8");
				map.set(name, {
					name,
					source,
					hash: hashSource(source),
					exports: Array.isArray(savedExports[name]) ? savedExports[name]! : [],
				});
			}
		} catch {
			// ignore corrupt directory
		}
	}

	private persistMeta(placeId: string, map: Map<string, StoredLib>): void {
		const meta = Object.fromEntries([...map].map(([name, { exports }]) => [name, exports]));
		replaceFile(join(this.placeDir(placeId), "_meta.json"), JSON.stringify(meta, null, 2));
	}

	set(placeId: string, name: string, source: string, exports: string[] = []): StoredLib & { dropped: string[] } {
		if (!LIB_NAME_RE.test(name)) {
			throw new Error(`Invalid library name "${name}". Must match ${LIB_NAME_RE}.`);
		}
		const bytes = Buffer.byteLength(source, "utf8");
		if (bytes > this.maxBytesPerPlace) {
			throw new Error(`Library "${name}" is ${bytes} bytes, exceeding the ${this.maxBytesPerPlace}-byte place cap.`);
		}

		const map = this.placeMap(placeId);
		const entry: StoredLib = {
			name,
			source,
			hash: hashSource(source),
			exports,
		};
		// Re-insert so Map iteration order tracks recency for LRU eviction
		map.delete(name);
		map.set(name, entry);

		replaceFile(join(this.placeDir(placeId), `${name}.luau`), source);

		const dropped = this.evictIfNeeded(placeId, map, name);
		this.persistMeta(placeId, map);
		return { ...entry, dropped };
	}

	/** The library whose file `name` would overwrite on a disk that ignores case. */
	twinOf(placeId: string, name: string): string | undefined {
		return [...this.placeMap(placeId).keys()].find((known) => known !== name && known.toLowerCase() === name.toLowerCase());
	}

	delete(placeId: string, name: string): boolean {
		const map = this.placeMap(placeId);
		const existed = map.delete(name);
		if (existed) {
			this.removeFile(placeId, name);
			this.persistMeta(placeId, map);
		}
		return existed;
	}

	list(placeId: string): LibSummary[] {
		const map = this.placeMap(placeId);
		return [...map.values()]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((lib) => ({
				name: lib.name,
				hash: lib.hash,
				exports: lib.exports,
				bytes: Buffer.byteLength(lib.source, "utf8"),
			}));
	}

	/**
	 * Computes the minimal delta of libraries to ship to a session that already has `shipped` hashes.
	 * Returns `{ toShip, toDelete }` (both undefined when everything is up to date).
	 */
	diffForSession(
		placeId: string,
		shipped: Map<string, string>,
	): { toShip?: Record<string, LibPayload>; toDelete?: string[] } {
		const map = this.placeMap(placeId);
		const toShip: Record<string, LibPayload> = {};
		const toDelete: string[] = [];

		for (const [name, lib] of map) {
			if (shipped.get(name) !== lib.hash) {
				toShip[name] = { hash: lib.hash, source: lib.source };
			}
		}
		for (const name of shipped.keys()) {
			if (!map.has(name)) {
				toDelete.push(name);
			}
		}

		return {
			toShip: Object.keys(toShip).length > 0 ? toShip : undefined,
			toDelete: toDelete.length > 0 ? toDelete : undefined,
		};
	}

	/** Marks the shipped diff as acknowledged by the session. */
	markShipped(
		shipped: Map<string, string>,
		diff: { toShip?: Record<string, LibPayload>; toDelete?: string[] },
	): void {
		if (diff.toShip) {
			for (const [name, payload] of Object.entries(diff.toShip)) {
				shipped.set(name, payload.hash);
			}
		}
		if (diff.toDelete) {
			for (const name of diff.toDelete) {
				shipped.delete(name);
			}
		}
	}

	private removeFile(placeId: string, name: string): void {
		try {
			unlinkSync(join(this.placeDir(placeId), `${name}.luau`));
		} catch {
			// Never written, or held open by something else.
		}
	}

	private totalBytes(map: Map<string, StoredLib>): number {
		let total = 0;
		for (const lib of map.values()) {
			total += Buffer.byteLength(lib.source, "utf8");
		}
		return total;
	}

	private evictIfNeeded(placeId: string, map: Map<string, StoredLib>, protectName: string): string[] {
		const dropped: string[] = [];
		while (map.size > this.maxLibsPerPlace || this.totalBytes(map) > this.maxBytesPerPlace) {
			const victim = [...map.keys()].find((name) => name !== protectName);
			if (!victim) break;
			map.delete(victim);
			this.removeFile(placeId, victim);
			dropped.push(victim);
		}
		return dropped;
	}
}

export const defaultLibStore = new LibStore();
