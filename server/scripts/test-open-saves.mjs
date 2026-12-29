// What people saved over Tart's builds and have open themselves outlives an open and a close, and those go on when Windows gets in the way.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

const { isWindows, records, withStudio } = await import("./fake-studio.mjs");
const { textOf } = await import("./harness.mjs");
const { clearBuild, copiesOf } = await import("../dist/studio/place-files.js");

/** In the place of `file` until it's called back: like one that another program holds, a folder can be neither read nor removed as a file. */
function hold(file) {
	const was = readFileSync(file);
	rmSync(file);
	mkdirSync(file);
	return () => {
		rmdirSync(file);
		writeFileSync(file, was);
	};
}

/** Whether `answer` names the only save that was kept of a build, which has `saved`. */
function told(answer, { path, text }, saved) {
	assert.equal(text, saved);
	assert.ok(answer.replaceAll("\\\\", "\\").includes(path), answer);
}

/** With projects that are built already: `open` takes what the build holds. */
async function withBuilds(t) {
	const box = await withStudio(t);
	let calls = 0;
	const call = async (name, args) => textOf(await box.service.call(name, args, undefined, undefined, { id: `call-${++calls}`, again: false, process: process.pid }));
	const fileOf = (name) => join(box.folder, `${name}.rbxl`);
	return {
		...box,
		fileOf,
		open: (name, build) => call("open", { file: fileOf(name), built: box.place(`${name}.new.rbxl`, build), project: join(box.folder, `${name}.project.json`) }),
		close: (opened) => call("close", { place: JSON.parse(opened).handle }),
		/** The person closes every window. */
		closeAll: async () => {
			const gone = box.fake.processes;
			box.fake.processes = [];
			for (const { window } of gone) await window?.close();
		},
		/** The only save of that build that was kept. */
		savedOf: (name) => {
			const saves = readdirSync(box.folder).filter((each) => each.startsWith(`${name} saved `));
			assert.equal(saves.length, 1, `${saves}`);
			return { path: join(box.folder, saves[0]), text: readFileSync(join(box.folder, saves[0]), "utf8") };
		},
	};
}

describe("what isn't Tart's", { skip: !isWindows }, () => {
	test("two saves over a build within a second are both kept", async (t) => {
		const { place } = await withStudio(t);
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const saves = ["first", "second", "third"];
		const kept = saves.map((text) => clearBuild(place("Shop.rbxl", text), "another hash"));
		assert.deepEqual(kept.map((path) => readFileSync(path, "utf8")), saves);
	});

	test("a build that the person opened by hand and saved stays where it is", async (t) => {
		const { fake, fileOf, open, closeAll } = await withBuilds(t);
		await open("Shop", "build");
		await closeAll();
		fake.run(fileOf("Shop"));
		writeFileSync(fileOf("Shop"), "their save");
		assert.match(await open("Other", "other"), /"handle"/);
		assert.equal(readFileSync(fileOf("Shop"), "utf8"), "their save");
	});

	test("an open says where it kept what somebody had saved, whosever window that was", async (t) => {
		const { fake, fileOf, open, closeAll, savedOf } = await withBuilds(t);
		const save = (name) => writeFileSync(fileOf(name), `saved in ${name}`);
		await open("Gone", "build");
		save("Gone");
		await closeAll();
		told(await open("Outdated", "build"), savedOf("Gone"), "saved in Gone");

		save("Outdated");
		const anew = await open("Outdated", "newer build");
		assert.match(anew, /its files had changed, so the window it was open in was closed/);
		told(anew, savedOf("Outdated"), "saved in Outdated");

		await open("Failing", "build");
		save("Failing");
		await closeAll();
		fake.machine.open = async () => assert.fail("no program for places");
		const failed = await open("Next", "build");
		assert.match(failed, /no program for places/);
		told(failed, savedOf("Failing"), "saved in Failing");
	});

	test("a build that another program holds keeps no other file from opening, and goes once it's free", async (t) => {
		const { fileOf, open, closeAll } = await withBuilds(t);
		await open("Shop", "build");
		await closeAll();
		const free = hold(fileOf("Shop"));
		for (const other of ["Other", "Another"]) assert.match(await open(other, "other"), /"handle"/);
		free();
		assert.match(await open("Last", "other"), /"handle"/);
		assert.deepEqual([existsSync(fileOf("Shop")), records().some(({ file }) => file === fileOf("Shop"))], [false, false]);
	});

	test("a save that a close couldn't get to is named by the next open", async (t) => {
		const { fileOf, open, close, savedOf } = await withBuilds(t);
		const opened = await open("Shop", "build");
		writeFileSync(fileOf("Shop"), "their save");
		const free = hold(copiesOf(fileOf("Shop")).opened);
		assert.match(await close(opened), /closed Shop/);
		free();
		told(await open("Shop", "newer build"), savedOf("Shop"), "their save");
	});

	test("a build that the person opens while Tart looks at the machine stays theirs, and is no save once they closed it", async (t) => {
		const { fake, folder, fileOf, open, closeAll } = await withBuilds(t);
		await open("Shop", "build");
		await closeAll();
		const { list } = fake.machine;
		fake.machine.list = async () => {
			fake.machine.list = list;
			const listed = await list();
			fake.run(fileOf("Shop"));
			return listed;
		};
		assert.match(await open("Shop", "newer build"), /somebody else has just opened it, so only the user can/);
		assert.deepEqual([readdirSync(folder).sort(), readFileSync(fileOf("Shop"), "utf8"), fake.opens.length], [["Shop.rbxl", "Shop.rbxl.lock"], "build", 1]);
		await closeAll();
		const anew = await open("Shop", "newer build");
		assert.match(anew, /"handle"/);
		assert.doesNotMatch(anew, /somebody had saved/);
		assert.equal(readFileSync(fileOf("Shop"), "utf8"), "newer build");
	});

	test("a window that wouldn't end is closed by the next try, though its lock file can't be removed", async (t) => {
		const { fake, registry, fileOf, open, close } = await withBuilds(t);
		const opened = await open("Shop", "build");
		const { endAll } = fake.machine;
		fake.machine.endAll = async () => assert.fail("Studio won't end");
		assert.match(await close(opened), /Studio won't end/);
		assert.equal(registry.all()[0].isEnding, false, "it isn't expected back when its connection drops");
		fake.machine.endAll = endAll;
		hold(`${fileOf("Shop")}.lock`);
		assert.match(await close(opened), /closed Shop\.rbxl/);
		assert.deepEqual([fake.processes, records(), existsSync(fileOf("Shop"))], [[], [], false]);
	});
});
