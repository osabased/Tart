import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { robloxFolder } from "./config.js";

// Studio gives a plugin no pixels, but it writes each picture here as a PNG before it says the picture is there.
export const folder = robloxFolder("tmp-capture-storage");
/** Named after the Studio process that took it, then that process's count of them. */
const PICTURE = /^wob-(\d+)(\d{6})$/;
const CLOCK_SLACK_MS = 2;

/** When a picture was asked for and on disk, in Unix milliseconds. */
export interface Taken {
	asked: number;
	written: number;
}

/** The last picture that each Studio process wrote between those moments, by process. */
export function picturesOf({ asked, written }: Taken): Map<number, Buffer> {
	const names = new Map<number, string[]>();
	for (const name of readdirSync(folder)) {
		const process = Number(PICTURE.exec(name)?.[1]);
		if (!process) continue;
		if (names.has(process)) names.get(process)!.push(name);
		else names.set(process, [name]);
	}
	const found = new Map<number, Buffer>();
	for (const [process, all] of names) {
		// The newest first, so all but the last few are never looked at.
		for (const name of all.sort().reverse()) {
			const path = join(folder, name);
			const at = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity;
			if (at > written + CLOCK_SLACK_MS) continue;
			if (at >= asked - CLOCK_SLACK_MS) found.set(process, readFileSync(path));
			break;
		}
	}
	return found;
}
