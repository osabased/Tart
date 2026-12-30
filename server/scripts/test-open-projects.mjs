// tart.open of a Rojo project: when it is built anew, and what a window that is open gets of its files.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";

const { RECORD, isWindows, js, withStudio } = await import("./fake-studio.mjs");
const { PLACES, findPlace } = await import("../dist/studio/place-files.js");
const { config } = await import("../dist/config.js");

describe("tart.open of a project", { skip: !isWindows }, () => {
	test("a Rojo project is built, and one whose files changed takes the place of its older window", async (t) => {
		const { fake, folder, run } = await withStudio(t);
		// So rokit's rojo runs there, as in anybody's project.
		writeFileSync(join(folder, "rokit.toml"), readFileSync(new URL("../../rokit.toml", import.meta.url)));
		const project = join(folder, "default.project.json");
		const write = (value) => writeFileSync(project, js({ name: "Burrito Shop", tree: { $className: "DataModel", Workspace: { Door: { $className: "StringValue", $properties: { Value: value } } } } }));
		const open = () => run(`return tart.open(${js(folder)})`);
		const places = join(config.stateDir, PLACES);
		write("one");
		assert.match(await open(), /^<?tart\.place\("Burrito_Shop_/m);
		const [file] = fake.opens;
		assert.equal(dirname(file), places);
		assert.match(await open(), /open already/);
		assert.equal(fake.opens.length, 1);

		write("two");
		fake.hands = 'the step "Move Door" in its undo history';
		assert.match(await open(), /without what .*default\.project\.json holds now.*Move Door/);
		assert.deepEqual([fake.ended.length, readdirSync(places).filter((name) => name.includes(".new"))], [0, []]);
		fake.hands = false;
		assert.match(await open(), /files had changed, so the window it was open in was closed/);
		assert.deepEqual([fake.opens, fake.ended.length], [[file, file], 1]);

		writeFileSync(project, "{ nonsense");
		assert.match(await open(), /rojo couldn't build[\s\S]*default\.project\.json/);
		assert.equal(fake.processes.length, 1);

		// What somebody saved over the build is theirs.
		writeFileSync(file, "saved by hand");
		assert.match(await run("return tart.place((await tart.places())[0]).close()"), /saved in it before is in .*saved .*\.rbxl/);
		assert.deepEqual(readdirSync(places).filter((name) => name.startsWith("Burrito_Shop")).length, 1);
	});

	test("a window gets the scripts that changed in its files before a playtest, and for the next open, and says what it lacks", async (t) => {
		const { fake, folder, run, place, registry } = await withStudio(t);
		writeFileSync(join(folder, "rokit.toml"), readFileSync(new URL("../../rokit.toml", import.meta.url)));
		const project = join(folder, "default.project.json");
		const write = (source, door = "shut") => {
			writeFileSync(join(folder, "Prices.luau"), source);
			writeFileSync(project, js({ name: "Fresh Shop", tree: { $className: "DataModel", ServerStorage: { Prices: { $path: "Prices.luau" } }, Workspace: { Door: { $className: "StringValue", $properties: { Value: door } } } } }));
		};
		const open = () => run(`return tart.open(${js(folder)})`);
		write("return 1");
		await open();
		assert.equal(JSON.parse(readFileSync(RECORD, "utf8"))[0].tools, process.env.PATH, "the next build finds rojo where this chat does");
		const { window } = fake.processes[0];
		const refresh = async (call) => (await window.request("test/refresh", {}, call)).error?.message;
		const startAs = async (call) => {
			assert.equal(await refresh(call), undefined);
			return window.request("test/start", { players: 1 }, call);
		};
		await startAs("a");
		assert.deepEqual(fake.updates, [], "nothing had changed");

		write("return 2");
		assert.equal(await refresh("b"), undefined);
		const change = { path: [["ServerStorage", "ServerStorage"], ["Prices", "ModuleScript"]], from: [{ source: "return 1" }], to: { source: "return 2" } };
		assert.deepEqual(fake.updates.pop(), [change]);
		assert.match(await open(), /playtest is running/, "which still has the old files");
		await window.request("test/ended", { id: (await window.request("test/status", {})).result.id });

		write("return 3");
		assert.match(await open(), /open already and got 1 change in the files/);
		assert.deepEqual(fake.updates.pop(), [{ ...change, from: [{ source: "return 1" }, { source: "return 2" }], to: { source: "return 3" } }]);
		assert.deepEqual([fake.opens.length, fake.ended.length], [1, 0]);

		write("return 1");
		assert.match(await open(), /open already and got 1 change in the files/, "back to what it was opened with, which the window no longer has");
		assert.deepEqual(fake.updates.pop(), [{ ...change, from: [{ source: "return 1" }, { source: "return 3" }], to: { source: "return 1" } }]);

		writeFileSync(project, "{ nonsense");
		assert.match(await refresh("c"), /rojo couldn't build/);
		fake.kept = ["ServerStorage.Prices (changed in the window)"];
		write("return 4", "open");
		assert.deepEqual(await registry.refresh(registry.all()[0]), { updated: 0, not: ["ServerStorage.Prices (changed in the window)", "Workspace.Door (Value)"] });

		write("return 1");
		assert.match(await open(), /files had changed, so the window it was open in was closed/, "back to what it was opened with, but for the script it kept");
		assert.deepEqual([fake.opens.length, fake.ended.length], [2, 1]);

		const theirs = place("Theirs.rbxl");
		await fake.plug(fake.run(theirs));
		writeFileSync(theirs, "newer");
		assert.equal(await registry.refresh(registry.all()[1]), undefined, "nobody's but theirs");
	});

	test("a build goes by its real path, as Studio's titles do, though Tart's own folder is reached through a link", async (t) => {
		const { folder } = await withStudio(t);
		writeFileSync(join(folder, "rokit.toml"), readFileSync(new URL("../../rokit.toml", import.meta.url)));
		writeFileSync(join(folder, "default.project.json"), js({ name: "Linked", tree: { $className: "DataModel" } }));
		mkdirSync(join(folder, "real"));
		symlinkSync(join(folder, "real"), join(folder, "linked"), "junction");
		const { stateDir } = config;
		config.stateDir = join(folder, "linked");
		t.after(() => (config.stateDir = stateDir));
		const { file, built } = await findPlace(folder);
		assert.deepEqual([dirname(file), dirname(built)], Array(2).fill(join(folder, "real", PLACES)));
	});
});
