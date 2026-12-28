import type { Build } from "../build-stamp.js";
import { log } from "../config.js";
import { isAlive, sleep } from "../studio/processes.js";

const TURN_CHECK_MS = 50;
const TIMES = {
	buildCheckMs: 5_000,
	/** For the next bridge to load, before the one that started it makes way. */
	loadsWithinMs: 3_000,
};

export interface Handover {
	build: Pick<Build, "isReplaced" | "stamp">;
	isInUse: () => boolean;
	/** Starts a bridge that waits for this process to end, and gives its process id. */
	startNext: () => Promise<number | undefined>;
	makeWay: () => void;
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
export function restartOnNewBuild({ build, isInUse, startNext, makeWay }: Handover, times = TIMES): () => Promise<number | undefined> | undefined {
	let next: Promise<number | undefined> | undefined;
	let isOver = false;
	let broken: string | undefined;
	let timer: NodeJS.Timeout;
	const look = async () => {
		if (!build.isReplaced() || isInUse()) return lookLater();
		const stamp = build.stamp();
		if (stamp === broken) return lookLater();

		log("dist/ holds a different build — restarting the bridge");
		next = startNext();
		const id = await next;
		await sleep(times.loadsWithinMs);
		while (isInUse()) await sleep(TURN_CHECK_MS);
		if (isOver) return;
		if (id && !isAlive(id)) {
			log("the next bridge ended before its turn, so this one stays until there is another build");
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
