import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Build } from "../build-stamp.js";
import { log } from "../config.js";
import { isAlive } from "../studio/processes.js";

const TURN_CHECK_MS = 50;
const TIMES = {
	buildCheckMs: 5_000,
	/** For the next bridge to load, before the one that started it makes way. */
	loadsWithinMs: 3_000,
	/** In looks for a build, before one whose bridge ended is tried again: a minute at first, twice as long each time, ten minutes at most. */
	firstPause: 12,
	longestPause: 120,
};

export interface Handover {
	build: Pick<Build, "isReplaced" | "stamp">;
	isInUse: () => boolean;
	/** Starts a bridge that waits for this process to end, and gives its process id. */
	startNext: () => Promise<number | undefined>;
	makeWay: () => void;
	/** Whether the build on disk has its bridge wait for the process that started it. */
	canWait: () => boolean;
	closeThenStart: () => void;
}

/** A build from before bridges waited tries the port at once and ends. Told by `entry`, as tsc leaves a handover.js of another build in dist. */
export function waitsItsTurn(entry: string): boolean {
	try {
		return readFileSync(entry, "utf8").includes("bridge/handover.js");
	} catch {
		return true; // nothing to close for yet
	}
}

/** Waits until process `before` is gone. */
export async function waitForTurn(before: number): Promise<void> {
	while (isAlive(before)) await sleep(TURN_CHECK_MS);
}

/**
 * Only the bridge decides when it restarts: it alone knows whether a playtest is running, and the
 * sessions sharing it can be from different builds. Starting the next takes seconds on Windows, more than the
 * sessions wait before they start one themselves, so this one answers until that is done. Returns how to end this, which
 * gives the process id of a next one that was started already.
 */
export function restartOnNewBuild({ build, isInUse, startNext, makeWay, canWait, closeThenStart }: Handover, times = TIMES): () => Promise<number | undefined> | undefined {
	let next: Promise<number | undefined> | undefined;
	let isOver = false;
	let broken: string | undefined;
	let pause = 0;
	let looksLeft = 0;
	let timer: NodeJS.Timeout;
	const look = async () => {
		if (!build.isReplaced() || isInUse()) return lookLater();
		const stamp = build.stamp();
		if (stamp === broken && --looksLeft > 0) return lookLater();

		log("dist/ holds a different build — restarting the bridge");
		if (!canWait()) return closeThenStart();
		next = startNext();
		const id = await next;
		await sleep(times.loadsWithinMs);
		while (isInUse()) await sleep(TURN_CHECK_MS);
		if (isOver) return;
		if (id && !isAlive(id)) {
			log("the next bridge ended before its turn, so this one stays, and tries that build again later");
			pause = stamp === broken ? Math.min(pause * 2, times.longestPause) : times.firstPause;
			looksLeft = pause;
			broken = stamp;
			next = undefined;
			return lookLater();
		}
		makeWay();
	};
	const lookLater = () => void (timer = setTimeout(look, times.buildCheckMs));
	lookLater();
	return () => {
		isOver = true;
		clearTimeout(timer);
		return next;
	};
}
