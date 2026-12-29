// tart.open and close that overlap, for one file: neither takes away what the other just made, or gives a window that goes.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

const { isWindows, withStudio } = await import("./fake-studio.mjs");
const { textOf, wait } = await import("./harness.mjs");
const { RequestLimits } = await import("../dist/limits.js");

/** For what must not get anywhere: long enough for it to have done so. */
const chanceFor = (work) => Promise.race([work, wait(40)]);

async function overlapping(t) {
	const all = await withStudio(t);
	const file = join(all.folder, "Shop.rbxl");
	const project = join(all.folder, "default.project.json");
	let calls = 0;
	const ask = (tool, args, { service = all.service, limits } = {}) => service.call(tool, args, undefined, limits, { id: `c${++calls}`, again: false, process: process.pid });
	const open = async (text, by) => textOf(await ask("open", { file, built: all.place(`${calls}.new.rbxl`, text), project }, by));
	await open("old");
	const place = all.registry.handleOf(all.registry.all()[0]);
	const close = async (discard = true) => textOf(await ask("close", { place, discard }));
	/** Has the next call of the machine's `name` wait for `before`, or for `after` with its answer in hand. */
	const once = (name, { before, after }) => {
		const real = all.fake.machine[name];
		all.fake.machine[name] = async (...args) => {
			all.fake.machine[name] = real;
			await before?.();
			const answer = await real(...args);
			await after?.();
			return answer;
		};
	};
	/** The new window is the only one, and has its build. */
	const isOpenAnew = (said, text) => {
		assert.match(said, /close\(\) it when you are done/);
		assert.doesNotMatch(said, /somebody had saved/);
		assert.deepEqual([all.fake.opens.length, all.fake.processes.length, readFileSync(file, "utf8")], [2, 1, text]);
		assert.deepEqual(readdirSync(all.folder).filter((name) => / saved /.test(name)), []);
	};
	return { ...all, file, open, close, once, isOpenAnew };
}

describe("an open and a close at the same time", { skip: !isWindows }, () => {
	test("a close that overlaps leaves the build that the open just placed", async (t) => {
		const { open, close, once, isOpenAnew } = await overlapping(t);
		let closing;
		let isEnding = false;
		const placed = Promise.withResolvers();
		once("endAll", {
			before: () => {
				once("endAll", { before: () => ((isEnding = true), placed.promise) });
				closing = close();
				return chanceFor(closing);
			},
		});
		once("open", { before: () => (placed.resolve(), isEnding && closing) });
		isOpenAnew(await open("new"), "new");
		await closing;
	});

	test("a close that comes while an open looks at the machine doesn't leave it waiting for a window that is gone", async (t) => {
		const { open, close, once, isOpenAnew } = await overlapping(t);
		let closing;
		once("list", { after: () => chanceFor((closing = close())) });
		isOpenAnew(await open("new"), "new");
		await closing;
	});

	test("an open never gets the window of a close that ends it, also when another close was refused meanwhile", async (t) => {
		const { fake, open, close, once, isOpenAnew } = await overlapping(t);
		const [reached, goOn] = [Promise.withResolvers(), Promise.withResolvers()];
		once("endAll", { before: () => (reached.resolve(), goOn.promise) });
		const closing = close();
		await reached.promise;
		fake.hands = "Move Door";
		const refused = close(false);
		await chanceFor(refused);
		const opening = open("old");
		await chanceFor(opening);
		goOn.resolve();
		assert.match(await closing, /closed Shop\.rbxl/);
		isOpenAnew(await opening, "old");
		await refused;
	});

	test("a close that waits for another says that the window is closed too, and an open that was cancelled meanwhile leaves no build", async (t) => {
		const { fake, folder, open, close, once } = await overlapping(t);
		const [reached, goOn] = [Promise.withResolvers(), Promise.withResolvers()];
		once("endAll", { before: () => (reached.resolve(), goOn.promise) });
		const closing = [close()];
		await reached.promise;
		closing.push(close());
		await chanceFor(closing[1]);
		const limits = new RequestLimits();
		const opening = open("new", { limits });
		await chanceFor(opening);
		limits.cancel();
		assert.match(await opening, /cancelled/);
		goOn.resolve();
		for (const said of await Promise.all(closing)) assert.match(said, /^closed Shop\.rbxl/);
		assert.equal(fake.ended.length, 1);
		// Its turn comes after whatever the cancelled one still does.
		assert.match(await open("new"), /"handle"/);
		assert.deepEqual(readdirSync(folder).filter((name) => name.endsWith(".new.rbxl")), []);
	});
});
