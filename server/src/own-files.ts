import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { config } from "./config.js";

/** Whether `path` is somewhere in `folder`, and not that folder itself. Both are taken as they are, so resolve links first. */
export function isInside(folder: string, path: string): boolean {
	const way = relative(folder, path);
	return way !== "" && way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** Whoever reads it meanwhile gets the old one or the new one, and never half. */
export function replaceFile(path: string, data: string | Buffer, mode?: number): void {
	mkdirSync(dirname(path), { recursive: true });
	const staged = `${path}.${process.pid}.new`;
	try {
		writeFileSync(staged, data, { mode });
		renameSync(staged, path);
	} finally {
		rmSync(staged, { force: true });
	}
}

/** JSON in the state folder. It is read anew each time, as it outlives this process, and sometimes another one of this home wrote it. */
export class StateFile<T> {
	private readonly path: string;

	constructor(name: string, private readonly empty: T) {
		this.path = join(config.stateDir, name);
	}

	read(): T {
		try {
			return JSON.parse(readFileSync(this.path, "utf8")) as T;
		} catch {
			return structuredClone(this.empty);
		}
	}

	write(value: T): void {
		replaceFile(this.path, JSON.stringify(value));
	}
}
