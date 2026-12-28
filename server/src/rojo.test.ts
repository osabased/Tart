import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

process.env.TART_HOME = mkdtempSync(join(tmpdir(), "tart-rojo-home-"));
const { RojoMap, rojoMap } = await import("./rojo.js");

const SOURCE = "return 'é 🌯'";
/** What Fnv.luau gives for the same bytes. */
const HASH = 3488373247;

function project() {
	const dir = mkdtempSync(join(tmpdir(), "tart-rojo-"));
	for (const folder of ["src/Card", "vendor"]) mkdirSync(join(dir, folder), { recursive: true });
	writeFileSync(join(dir, "src/Card/Card.story.luau"), "return 1");
	writeFileSync(join(dir, "src/Shop.luau"), "return 1");
	writeFileSync(join(dir, "vendor/Lib.luau"), "return 1");
	writeFileSync(join(dir, "outside.luau"), "return 1");
	const tree = { ReplicatedStorage: { $path: "src", Packages: { $path: "vendor" } } };
	writeFileSync(join(dir, "default.project.json"), JSON.stringify({ tree }));
	return { dir, map: new RojoMap(join(dir, "default.project.json")) };
}

test("a script whose name holds a dot has its file, and so does one in a mount inside a mount", () => {
	const { dir, map } = project();
	assert.equal(map.fileFor(["ReplicatedStorage", "Card", "Card.story"], "ModuleScript"), join(dir, "src/Card/Card.story.luau"));
	assert.equal(map.fileFor(["ReplicatedStorage", "Packages", "Lib"], "ModuleScript"), join(dir, "vendor/Lib.luau"));
});

test("a script Studio has as it is on disk is no drift, whatever it says and wherever it runs", () => {
	const { dir, map: before } = project();
	writeFileSync(join(dir, "src/Shop.luau"), SOURCE);
	writeFileSync(join(dir, "src/Main.client.luau"), SOURCE);
	const map = new RojoMap(before.projectPath);
	const scripts = [["Shop", "ModuleScript"], ["Main", "Script"]].map(([name, className]) => ({ path: ["ReplicatedStorage", name!], className: className!, hash: HASH }));
	assert.deepEqual(map.compare(scripts).drift.filter(({ path }) => /Shop|Main/.test(path)), []);
});

test("a project that syncs no folder is named as the reason there are no files", () => {
	const { dir, map } = project();
	const empty = join(dir, "empty.project.json");
	writeFileSync(empty, JSON.stringify({ tree: {} }));
	assert.ok(rojoMap(map.projectPath) instanceof RojoMap);
	assert.equal(rojoMap(empty), `${empty} syncs no folder`);
	assert.match(String(rojoMap(undefined)), /started in a Rojo project/);
});

test("no name leads to a file outside the project", () => {
	const { map } = project();
	for (const names of [["..", "outside"], ["../outside"], ["..\\outside"]]) {
		assert.equal(map.fileFor(["ReplicatedStorage", ...names], "ModuleScript"), undefined);
	}
});

test("a look at one folder doesn't miss the files that belong elsewhere", () => {
	const { map } = project();
	assert.deepEqual(map.compare([], ["ReplicatedStorage", "Card"]).drift.map(({ path, problem }) => `${problem}: ${path}`), ["not in studio: ReplicatedStorage.Card.Card.story"]);
	assert.equal(map.compare([]).drift.length, 3);
});

/** A project of these files, as text or as what their JSON holds. */
function projectOf(tree: object, files: Record<string, unknown>, settings = {}) {
	const dir = mkdtempSync(join(tmpdir(), "tart-rojo-"));
	for (const [name, held] of Object.entries({ ...files, "default.project.json": { name: "Game", tree, ...settings } })) {
		mkdirSync(dirname(join(dir, name)), { recursive: true });
		writeFileSync(join(dir, name), typeof held === "string" ? held : JSON.stringify(held));
	}
	return { dir, map: new RojoMap(join(dir, "default.project.json")) };
}

const script = (path: string, className = "ModuleScript", hash = HASH) => ({ path: path.split("/"), className, hash });
const said = ({ drift }: { drift: { path: string; problem: string }[] }) => drift.map(({ path, problem }) => `${problem}: ${path}`);

test("the script of a mounted folder's own init file is compared like any other", () => {
	// The plugin file is not in the test against Rojo, whose 7.7.0-rc.1 makes a script called init of it.
	const files = { "src/shared/init.luau": SOURCE, "src/shared.luau": "", "src/bare/In.luau": SOURCE, "src/tool/init.plugin.luau": SOURCE };
	const { dir, map } = projectOf({ ReplicatedStorage: { Shared: { $path: "src/shared" }, Bare: { $path: "src/bare" }, Tool: { $path: "src/tool" } } }, files);
	const inside = [script("ReplicatedStorage/Bare/In"), script("ReplicatedStorage/Tool", "Script")];
	assert.deepEqual(map.compare([script("ReplicatedStorage/Shared"), ...inside]), { drift: [], skipped: 0 });
	assert.deepEqual(said(map.compare([script("ReplicatedStorage/Shared", "ModuleScript", 1), ...inside])), ["differs: ReplicatedStorage.Shared"]);
	assert.equal(map.fileFor(["ReplicatedStorage", "Shared"], "ModuleScript"), join(dir, "src/shared/init.luau"));
	assert.deepEqual(map.compare([script("ReplicatedStorage/Shared"), script("ReplicatedStorage/Bare"), ...inside]), { drift: [], skipped: 1 }, "one beside a mounted folder of its name is Studio's own");
});

test("a module and a client script of one name are two files, and each is missed when only the other is in Studio", () => {
	const { map } = projectOf({ ReplicatedStorage: { $path: "src" } }, { "src/Shop.luau": SOURCE, "src/Shop.client.luau": SOURCE });
	const [module, client] = [script("ReplicatedStorage/Shop"), script("ReplicatedStorage/Shop", "LocalScript")];
	assert.deepEqual(map.compare([module, client]).drift, []);
	for (const [has, file] of [[module, "Shop.client.luau"], [client, "Shop.luau"]] as const) {
		assert.deepEqual(map.compare([has]).drift.map(({ problem, file }) => `${problem}: ${basename(file!)}`), [`not in studio: ${file}`]);
	}
});

test("a file that is mounted twice is missed at the place that lacks it", () => {
	const { map } = projectOf({ ReplicatedStorage: { A: { $path: "Shop.luau" }, B: { $path: "Shop.luau" } } }, { "Shop.luau": SOURCE });
	assert.deepEqual(said(map.compare([script("ReplicatedStorage/A")])), ["not in studio: ReplicatedStorage.B"]);
});

test("a mounted file is compared, and so is a path that may be missing", () => {
	const files = { "outside.luau": SOURCE, "opt/A.luau": SOURCE };
	const { dir, map } = projectOf({ ReplicatedStorage: { One: { $path: "outside.luau" }, Opt: { $path: { optional: "opt" } }, Gone: { $path: { optional: "gone" } } } }, files);
	assert.deepEqual(said(map.compare([script("ReplicatedStorage/One", "ModuleScript", 1), script("ReplicatedStorage/Opt/A", "ModuleScript", 1)])), ["differs: ReplicatedStorage.One", "differs: ReplicatedStorage.Opt.A"]);
	assert.equal(map.fileFor(["ReplicatedStorage", "One"], "ModuleScript"), join(dir, "outside.luau"));
	assert.ok(rojoMap(projectOf({ ReplicatedStorage: { One: { $path: "outside.luau" } } }, files).map.projectPath) instanceof RojoMap);
});

test("a package with a project file of its own is what that file makes of it", () => {
	const { map } = projectOf({ ReplicatedStorage: { Packages: { $path: "vendor" } } }, {
		"vendor/_Index/p/default.project.json": { name: "p", tree: { $path: "lib" } },
		"vendor/_Index/p/lib/init.lua": SOURCE,
		"vendor/_Index/p/tests/x.lua": SOURCE,
		"vendor/_Index/broken/default.project.json": "{",
		"vendor/_Index/broken/a.lua": SOURCE,
	});
	const own = script("ReplicatedStorage/Packages/_Index/p");
	const { notes, ...compared } = map.compare([own, script("ServerStorage/Elsewhere")]);
	assert.deepEqual(compared, { drift: [], skipped: 1 });
	assert.equal(notes?.length, 1);
	assert.match(notes[0]!, /broken.default\.project\.json couldn't be read, so nothing it says is taken into account: /);
	assert.deepEqual(said(map.compare([own, script("ReplicatedStorage/Packages/_Index/broken/a"), script("ReplicatedStorage/Packages/_Index/New")])), ["not on disk: ReplicatedStorage.Packages._Index.New"]);
});

test("project files are read with comments and trailing commas, and what a string holds stays", () => {
	const { map } = projectOf({ ReplicatedStorage: { Packages: { $path: "vendor" } } }, {
		"vendor/p/default.project.json": '{ // its "own"\n"name": "a//b,]", /* , */ "tree": { "$path": "lib", /* "}" */ }, }',
		"vendor/p/lib/init.lua": SOURCE,
	});
	const own = { ...script(""), path: ["ReplicatedStorage", "Packages", "a//b,]"], hash: 1 };
	assert.deepEqual(said(map.compare([own])), ["differs: ReplicatedStorage.Packages.a//b,]"]);
	writeFileSync(map.projectPath, `${JSON.stringify({ tree: { ReplicatedStorage: { $path: "vendor" } } }).slice(0, -1)}, // the end\n}`);
	assert.ok(rojoMap(map.projectPath) instanceof RojoMap);
});

test("a project with syncRules says that they aren't taken into account", () => {
	const { map } = projectOf({ ReplicatedStorage: { $path: "src" } }, { "src/A.luau": SOURCE }, { syncRules: [{ pattern: "*.story.luau", use: "ignore" }] });
	assert.match(map.compare([script("ReplicatedStorage/A")]).notes!.join(), /^The syncRules of .*default\.project\.json aren't taken into account/);
});

test("a script that no script file makes, or that Rojo leaves alone, is no drift", () => {
	const own = { $className: "Folder", $ignoreUnknownInstances: true };
	const { map } = projectOf({ ReplicatedStorage: { $path: "src", Kept: { $className: "Folder" }, Both: own, Open: { $path: "open", $ignoreUnknownInstances: true } } }, {
		"src/Both/C.luau": SOURCE,
		"src/data.json": {},
		"src/wally.toml": "",
		"src/Hut.rbxm": "",
		"src/Loose/init.meta.json": { ignoreUnknownInstances: true },
		"src/Loose/Under/A.luau": SOURCE,
		"open/B.luau": SOURCE,
	});
	const others = ["data", "wally", "Hut", "Hut/Door", "Kept/Own", "Both/Own", "Loose/Own", "Open/Own"].map((name) => script(`ReplicatedStorage/${name}`));
	const synced = [script("ReplicatedStorage/Both/C"), script("ReplicatedStorage/Loose/Under/A"), script("ReplicatedStorage/Open/B")];
	assert.deepEqual(map.compare([...others, ...synced]), { drift: [], skipped: others.length });
	assert.deepEqual(said(map.compare([...synced, script("ReplicatedStorage/Loose/Under/New")])), ["not on disk: ReplicatedStorage.Loose.Under.New"]);
});

test("every script Rojo makes of a project has the same file here", () => {
	const scriptFiles = [
		...["init.luau", "Card.story.luau", "Card.story.client.luau", "dir.with.dot/init.server.luau", "dir.with.dot/Sub.lua"].map((name) => `src/shared/${name}`),
		...["src/server/Main.server.luau", "src/server/Own.plugin.luau", "src/client/init.client.luau", "one.luau", "two.server.luau", "opt/A.luau", "vendor/P.luau"],
		...["a_p@1.0.0/p/lib/init.lua", "a_p@1.0.0/p/lib/In.lua", "a_p@1.0.0/p/tests/x.lua", "a_q@1.0.0/q/lib/B.luau", "a_q@1.0.0/q/f.luau", "a_r@1.0.0/r/lib/init.luau"].map((name) => `vendor/_Index/${name}`),
	];
	const ignored = ["src/client/a.spec.luau", "src/client/mocks/In.luau", "src/client/[old]/In.luau", "src/client/b]/In.luau", "src/client/In/init.spec.luau", "src/server/deep/In.luau", "src/server/b,c.test.luau", "vendor/_Index/a_p@1.0.0/p/lib/deep/x.luau"];
	const { dir, map } = projectOf(
		{
			$className: "DataModel",
			ReplicatedStorage: {
				Shared: { $path: "src/shared" },
				One: { $path: "one.luau" },
				Opt: { $path: { optional: "opt" } },
				Gone: { $path: { optional: "gone" } },
				Packages: { $path: "vendor" },
				Named: { $path: "vendor/_Index/a_p@1.0.0/p" },
				Other: { $path: "vendor/other.project.json" },
			},
			ServerScriptService: { $path: "src/server", "Dot.ted": { $path: "two.server.luau" } },
			StarterPlayer: { StarterPlayerScripts: { Client: { $path: "src/client", Extra: { $path: "one.luau" } } } },
		},
		{
			...Object.fromEntries([...scriptFiles, ...ignored].map((name) => [name, SOURCE])),
			"src/shared/data.json": {},
			"vendor/_Index/a_p@1.0.0/p/default.project.json": { name: "p", globIgnorePaths: ["lib/deep"], tree: { $path: "lib" } },
			"vendor/_Index/a_q@1.0.0/q/default.project.json": { name: "Named", tree: { $className: "Folder", In: { $path: "lib" }, F: { $path: "f.luau" } } },
			"vendor/_Index/a_r@1.0.0/r/default.project.json": '{ // Rojo takes\n"tree": { "$path": "lib", /* these */ }, }',
			"vendor/other.project.json": { name: "Else", tree: { $path: "_Index/a_q@1.0.0/q/lib" } },
		},
		{ globIgnorePaths: ["**/*.{spec,test}.luau", "**/mock[r-t]/**", "**/[[]old[]]/**", "**/b[^a]/**", `src${sep}server${sep}deep${sep}*`, "**/init.luau"] },
	);
	copyFileSync(fileURLToPath(new URL("../../rokit.toml", import.meta.url)), join(dir, "rokit.toml"));

	interface Made {
		name: string;
		className: string;
		filePaths?: string[];
		children?: Made[];
	}
	const scripts: ReturnType<typeof script>[] = [];
	const files: string[] = [];
	const look = ({ name, className, filePaths = [], children = [] }: Made, above: string[]) => {
		const path = [...above, name];
		const file = filePaths.find((name) => /\.luau?$/.test(name));
		if (file) {
			scripts.push({ path, className, hash: HASH });
			files.push(resolve(dir, file));
		}
		for (const child of children) look(child, path);
	};
	const root = JSON.parse(execFileSync("rojo", ["sourcemap"], { cwd: dir, encoding: "utf8", stdio: "pipe" })) as Made;
	for (const service of root.children!) look(service, []);
	assert.ok(scripts.length > 20, `Rojo makes ${scripts.length} scripts`);
	assert.deepEqual(scripts.map(({ path, className }) => map.fileFor(path, className)), files);
	assert.deepEqual(map.compare(scripts), { drift: [], skipped: 0 });
	const missed = map.compare([]).drift.map(({ path, file }) => `${path} ${file}`);
	assert.deepEqual(missed.sort(), scripts.map(({ path }, index) => `${path.join(".")} ${files[index]}`).sort());
});
