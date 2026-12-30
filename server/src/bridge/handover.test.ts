import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { restartOnNewBuild, waitsItsTurn } from "./handover.js";

const unused = () => assert.fail("not for this build");
const usual = { isInUse: () => false, canWait: () => true, closeThenStart: unused };

async function endedId(): Promise<number | undefined> {
	const ended = spawn(process.execPath, ["--version"], { stdio: "ignore" });
	await once(ended, "exit");
	return ended.pid;
}

it("a bridge makes way only for a next one that lives, and starts one for each new build", async () => {
	const ids = [await endedId(), process.pid];
	const started: string[] = [];
	let onDisk = "broken";
	let looks = 0;
	let madeWay = false;
	const end = restartOnNewBuild(
		{
			...usual,
			build: { isReplaced: () => (looks++, true), stamp: () => onDisk },
			startNext: async () => (started.push(onDisk), ids.shift()),
			makeWay: () => (madeWay = true),
		},
		{ buildCheckMs: 1, loadsWithinMs: 1, firstPause: 1_000, longestPause: 1_000 },
	);
	while (looks < 5 && !madeWay) await sleep(1);
	assert.equal(madeWay, false);
	onDisk = "mended";
	while (!madeWay) await sleep(1);
	assert.deepEqual(started, ["broken", "mended"]);
	assert.equal(await end(), process.pid);
});

it("a build whose bridge ended is tried again after pauses that grow, until one lives", async () => {
	const ended = await endedId();
	const ids = [ended, ended, ended, ended, process.pid];
	const startedAt: number[] = [];
	let looks = 0;
	let madeWay = false;
	const end = restartOnNewBuild(
		{
			...usual,
			build: { isReplaced: () => (looks++, true), stamp: () => "same" },
			startNext: async () => (startedAt.push(looks), ids.shift()),
			makeWay: () => (madeWay = true),
		},
		{ buildCheckMs: 1, loadsWithinMs: 1, firstPause: 2, longestPause: 5 },
	);
	while (!madeWay && looks < 30) await sleep(1);
	end();
	assert.deepEqual(startedAt, [1, 3, 7, 12, 17]);
	assert.equal(madeWay, true);
});

it("a bridge that isn't in use closes before it starts a build that can't wait its turn", async () => {
	const done: string[] = [];
	let looks = 0;
	const end = restartOnNewBuild(
		{
			build: { isReplaced: () => (looks++, true), stamp: () => "old" },
			isInUse: () => looks < 3,
			canWait: () => false,
			closeThenStart: () => done.push(`closed at look ${looks}`),
			startNext: async () => (done.push("started"), process.pid),
			makeWay: () => done.push("made way"),
		},
		{ buildCheckMs: 1, loadsWithinMs: 1, firstPause: 1, longestPause: 1 },
	);
	while (!done.length) await sleep(1);
	assert.equal(await end(), undefined);
	assert.deepEqual(done, ["closed at look 3"]);
});

it("only a build that starts without this file can't wait its turn", () => {
	const old = join(tmpdir(), "before-handover.js");
	writeFileSync(old, 'import { startBridge } from "./bridge/server.js";');
	assert.equal(waitsItsTurn(old), false);
	assert.equal(waitsItsTurn(fileURLToPath(new URL("../index.js", import.meta.url))), true);
	assert.equal(waitsItsTurn(join(tmpdir(), "not-written-yet.js")), true);
});
