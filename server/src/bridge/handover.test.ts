import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { it } from "node:test";
import { sleep } from "../studio/processes.js";
import { restartOnNewBuild } from "./handover.js";

it("a bridge makes way only for a next one that lives, and starts one for each new build", async () => {
	const ended = spawn(process.execPath, ["--version"], { stdio: "ignore" });
	await once(ended, "exit");
	const ids = [ended.pid, process.pid];
	const started: string[] = [];
	let onDisk = "broken";
	let looks = 0;
	let madeWay = false;
	const end = restartOnNewBuild(
		{
			build: { isReplaced: () => (looks++, true), stamp: () => onDisk },
			isInUse: () => false,
			startNext: async () => (started.push(onDisk), ids.shift()),
			makeWay: () => (madeWay = true),
		},
		{ buildCheckMs: 1, loadsWithinMs: 1 },
	);
	while (looks < 5 && !madeWay) await sleep(1);
	assert.equal(madeWay, false);
	onDisk = "mended";
	while (!madeWay) await sleep(1);
	assert.deepEqual(started, ["broken", "mended"]);
	assert.equal(await end(), process.pid);
});
