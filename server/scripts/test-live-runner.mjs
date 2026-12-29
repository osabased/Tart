// The live runner end to end: its own process and server, against a simulated Studio playing the fixture.
import test, { after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPARING, MOST_WINDOWS, fixtureFile, renameShared, rewireEntry } from "./live/build.mjs";
import { phases, pluginsFor } from "./live/checks.mjs";
import { editConnections, soloConnections } from "./live/connections.mjs";
import { toolsEngine } from "./live/engine.mjs";
import { styles } from "./live/styles.mjs";
import { encodePng, Surface } from "../dist/image.js";
import { Facts, NOT_RECORDED, readFacts } from "./live/facts.mjs";
import { canReuse, removeOurs } from "./live/fixture-window.mjs";
import { Passes, readNow } from "./live/passes.mjs";
import { PluginGraph, readPlugin } from "./live/plugin-graph.mjs";
import { isOfPlace } from "../dist/studio/processes.js";
import { watchLog } from "../dist/studio/log.js";
import { Trace } from "./live/trace.mjs";
import { GB, Work, lasting, windowsFor } from "./live/work.mjs";
import { sandbox } from "./harness.mjs";
import { root, simulate, skip } from "./simulate.mjs";

const running = new Set();

/** Runs the runner with `args` against one simulated window. */
async function live(args, { broken } = {}) {
	const box = await sandbox();
	const token = randomBytes(32).toString("hex");
	writeFileSync(join(box.home, "token"), token);
	const runner = spawn(process.execPath, [join(root, "server/scripts/live/run.mjs"), "--port", String(box.port), "--home", box.home, ...args]);
	let close;
	const end = () => {
		if (!running.delete(end)) return;
		close?.();
		runner.kill();
		box.remove();
	};
	running.add(end);
	let output = "";
	let ask;
	const asked = new Promise((resolve) => (ask = resolve));
	const read = (chunk) => {
		output += chunk;
		if (output.includes(">>    Open ")) ask();
	};
	runner.stdout.on("data", read);
	runner.stderr.on("data", read);
	const exited = new Promise((resolve) => runner.once("close", resolve));

	// It says this once its server is up; a window that dials sooner waits a second before it tries again.
	const isAsked = await Promise.race([asked.then(() => true), exited]) === true;
	const setup = { port: String(box.port), token, patience: 20, broken, windows: [{ name: "TartLiveFixture.rbxl", placeId: 0 }] };
	// The plugin's own warnings say why a connection dropped, such as this machine being out of ports.
	let warnings = "";
	if (isAsked) close = simulate(setup, (event) => event.event === "warn" && (warnings += `${JSON.stringify(event)}\n`));
	const code = await exited;
	end();
	const results = Object.fromEntries([...output.matchAll(/^(pass|FAIL|skip) {2}([\w-]+(?: \w+)*) {2,}(.*)$/gm)].map(([, status, check, value]) => [check, { status, value }]));
	return { code, output: `${output}\n${warnings}`, results };
}

// Kept to what the sim models; tests/Contract.spec.luau holds the other stand-in to the rest.
const IN_EDIT = [
	"deferOrder", "deferSelf", "eventOrder", "httpBody1024KB", "httpBodyOver1024KB", "jsonGap", "jsonInfinity", "jsonMixedTable",
	"logHistoryAtOnce", "printAfterDefer", "printAfterTwoFrames", "printBeforeYield", "printOrder",
];
const IN_TEST = ["bootOrder", "clientRequest", "editModeDuringSolo", "editModeDuringTwoClients", "linkArrival", "linkCountSolo", "linkCountTwoClients", "linkLoss", "streamClients"];

/** The simulated Studio has to answer as the real one did. */
function matchesStudio(saved, names, output) {
	const [real, simulated] = [readFacts(), readFacts(saved)];
	for (const name of names) {
		assert.deepEqual(simulated[name], { answer: real[name].answer, studio: "simulated" }, `${name}\n${output}`);
	}
}

const failed = (results) => Object.entries(results).filter(([, { status }]) => status !== "pass").map(([name]) => name);
/** Each check meets a Studio broken in the way it is there to notice, and says so. The healthy one has to pass them all. */
const NOTICES = {
	"undo-read": ["empty recordings leave a step", /left "Tart \d+: /],
	"logpoints-gone": ["breakpoints stay", /in the next one: server yes, client yes/],
	"swap-one": ["Source comes back changed", /didn't get its own Source back/],
	"solo-leaves-nothing": ["no own sockets", /no playtest DataModel ever opened a socket/],
};
// The sim has no QueryDescendants and no profiler.
const THROWING = ["query-descendants", "profile-counts"];
const PASSING = ["undo-step", "big-frame", "own-sockets", "swap-one", "stop-is-true"];

const once = (make) => {
	let made;
	return () => (made ??= make());
};
/** One run of a working Studio for all that is asked of it, since most of a run is starting it. */
const working = once(async () => {
	const folder = mkdtempSync(join(tmpdir(), "tart-working-"));
	const [saved, file] = ["facts.json", "passes.json"].map((name) => join(folder, name));
	const only = [...THROWING, ...PASSING, "facts-edit", "remotes-both-ways", "undo-read", "logpoints-gone"];
	return { saved, file, only, ...(await live(["--only", only.join(","), "--record", saved, "--passes", file])) };
});
/** What is so of this repo now. It reads the plugin and every check, so tests change a copy. */
const readHere = once(() => readNow({ findStudio: () => "one" }));

describe("the live runner", { concurrency: 5 }, () => {
after(() => running.forEach((end) => end()));

test("a working Studio passes, a check that throws fails alone, and every playtest is ended", { skip }, async () => {
	const { code, output, results, saved, only } = await working();
	assert.deepEqual(Object.keys(results).sort(), [...only, "clean after solo", "clean after the run"].sort(), output);
	// It stands for only some of the facts, which are compared below.
	assert.deepEqual(failed(results).filter((name) => name !== "facts-edit").sort(), THROWING.toSorted(), output);
	assert.match(results["clean after the run"].value, /^0 playtest links/);
	assert.equal(code, 1);
	matchesStudio(saved, IN_EDIT, output);
});

test("a working Studio passes with one client and with two", { skip }, async () => {
	const saved = join(mkdtempSync(join(tmpdir(), "tart-facts-")), "facts.json");
	const only = ["solo-leaves-nothing", "swap-two", "facts-solo", "facts-two", "two-stop"];
	const { output, results } = await live(["--only", only.join(","), "--record", saved]);
	assert.deepEqual(Object.keys(results).sort(), [...only, "clean after the run"].sort(), output);
	// The simulated Studio is one process, so nothing was seen to close.
	assert.deepEqual(failed(results).filter((name) => name !== "facts-solo"), ["two-stop"], output);
	matchesStudio(saved, IN_TEST, output);
});

test("a check is left out until something it used changes, and one that failed never is", { skip }, async () => {
	const { file, output } = await working();
	const passing = PASSING;
	const now = { ...readHere(), studio: "a window of your own" };
	const due = (other = {}) => new Passes(file, { ...now, ...other }).choose(phases);
	const again = (other) => passing.filter((name) => due(other).why.has(name));
	const edited = (map, key, change = (text) => `${text}\n-- edited`) => {
		assert.ok(map.has(key), key);
		assert.notEqual(change(map.get(key)), map.get(key), key);
		return new Map(map).set(key, change(map.get(key)));
	};
	const rewritten = (name, before, after) => {
		const change = (text) => text.replaceAll(before, after);
		const file = `server/scripts/live/${name}`;
		const script = now.scripts.get(file);
		assert.ok(script.text.includes(before), before);
		return {
			scripts: new Map(now.scripts).set(file, { ...script, text: change(script.text) }),
			runs: now.runs.map(([check, source]) => [check, script.text.includes(source) ? change(source) : source]),
		};
	};
	assert.deepEqual(again(), [], output);
	assert.equal(due().why.get("query-descendants"), "hasn't passed here");
	assert.deepEqual(again({ studio: "a newer one" }), passing);

	const ofTart = passing.filter((name) => name !== "big-frame");
	assert.deepEqual(again({ shared: edited(now.shared, "the server") }), ofTart);
	assert.deepEqual(again({ modules: edited(now.modules, "Bridge/init.luau") }), ofTart);
	assert.deepEqual(again({ modules: edited(now.modules, "Playtest/Replacement.luau") }), ["own-sockets", "swap-one", "stop-is-true"]);
	assert.deepEqual(again(rewritten("connections.mjs", "await tap.frame(", "await tap.frame (")), ["big-frame"]);
	assert.deepEqual(again(rewritten("connections.mjs", "const MB = 1024 * 1024", "const MB = 1 << 20")), passing);
	assert.deepEqual(again(rewritten("undo.mjs", "const ", "let ")), ["undo-step"]);
	assert.deepEqual(again(rewritten("studio.mjs", "\nexport const", "\n// Why.\nexport const")), []);
	// Nothing here uses it, but the plugin has to load with it.
	const unused = due({ modules: edited(now.modules, "Tools/UploadImage.luau") });
	assert.deepEqual(passing.filter((name) => unused.why.has(name)), ["own-sockets"]);

	const listed = (await live(["--passes", file, "--list"])).output;
	for (const name of passing) assert.match(listed, new RegExp(`^ {8}${name} `, "m"));
	assert.match(listed, /^  runs {2}query-descendants .*\[hasn't passed here\]/m);
});

test("only a pass is remembered, and none of a run that left something behind", () => {
	const file = join(mkdtempSync(join(tmpdir(), "tart-passes-")), "passes.json");
	const now = readHere();
	const names = ["paused", "touch", "input-seen"];
	const due = () => names.filter((name) => new Passes(file, now).why(name));
	const passes = new Passes(file, now);
	const run = (names, endings) => {
		passes.watch(names.map((name) => ({ name })));
		for (const [name, passed] of endings) {
			passes.begin({ name });
			passes.end({ name }, passed);
		}
		return due();
	};
	assert.deepEqual(run(names, [["paused", true], ["touch", false]]), ["touch", "input-seen"]);
	assert.deepEqual(run(["paused"], []), names);
	assert.deepEqual(run(["paused", "touch"], [["paused", true], ["touch", true]]), ["input-seen"]);
	passes.forget();
	assert.deepEqual(due(), names);
});

test("what a check reads that another one made counts as that one's too", () => {
	const file = join(mkdtempSync(join(tmpdir(), "tart-passes-")), "passes.json");
	const now = readHere();
	const passes = new Passes(file, now);
	const shared = passes.share({});
	const check = (name, job) => {
		passes.begin({ name });
		job();
		passes.end({ name }, true);
	};
	check("paused", () => {
		passes.add("", "<-", '{"tool":"capture_view"}');
		shared.left = 1;
	});
	check("touch", () => shared.left);
	check("input-seen", () => {});
	const edited = { ...now, modules: new Map(now.modules).set("Tools/CaptureView.luau", "") };
	assert.deepEqual(["paused", "touch", "input-seen"].filter((name) => new Passes(file, edited).why(name)), ["paused", "touch"]);
});

test("a check's file counts for everyone unless it holds nothing but checks, and every module of the plugin is accounted for", () => {
	const { scripts } = readHere();
	const checksIn = (name) => scripts.get(`server/scripts/live/${name}`).checks;
	assert.ok(checksIn("undo.mjs").includes("undo-step"));
	// It also exports what starts another phase's playtest.
	assert.equal(checksIn("engine.mjs"), undefined);
	assert.equal(checksIn("checks.mjs"), undefined);
	const graph = new PluginGraph(readPlugin(join(root, "src/plugin")));
	assert.deepEqual(graph.unread, []);
	// What takes a module's place in the game is named only as it's put there.
	assert.deepEqual(graph.loose, ["BridgeInGame.luau", "Exec/GameVmInGame.luau", "Exec/HostInGame.luau"]);
	assert.ok(graph.used(new Set(["run_timeline"])).has("Timeline/Runtime.luau"));
	assert.ok(!graph.used(new Set(["run_luau"])).has("Timeline/Runtime.luau"));
	assert.ok(graph.used(new Set(["run_luau", "Remotes"])).has("Lib/Remotes.luau"));
});

test("each check fails in a Studio broken in the way it is there to notice", { skip }, async () => {
	const only = Object.keys(NOTICES);
	const { code, output, results } = await live(["--only", only.join(",")], { broken: Object.values(NOTICES).map(([broken]) => broken) });
	assert.deepEqual(failed(results).sort(), only.toSorted(), output);
	for (const [name, [, says]] of Object.entries(NOTICES)) assert.match(results[name].value, says, name);
	assert.match(results["clean after the run"].value, /^0 playtest links/);
	assert.equal(code, 1);
});

test("only the fixture's own Studio processes may be ended", () => {
	const file = "C:\\repo\\.local\\live\\TartLiveFixture.rbxl";
	const studio = '"C:\\Roblox\\RobloxStudioBeta.exe"';
	const opened = { id: 7, started: 50_000 };
	const isOurs = (process) => isOfPlace({ id: 1, started: 1_000, title: "", command: studio, ...process }, file, opened);
	const inTest = (path) => ({ title: "Server - Roblox Studio", command: `${studio} -task StartServer -localProjectFile ${path} -placeId 0 -editpid 7` });
	// As the installer opens a place again after an update.
	const relaunched = (path) => ({ title: "Roblox Studio", command: `${studio} -startEvent x -launchIntentString "{\\"task\\":\\"EditFile\\",\\"localplacefile\\":\\"${path}\\"}"  -parentPid 7` });
	for (const ours of [
		{ title: `${file} - Roblox Studio` },
		{ id: 7, started: 50_001, title: "Roblox Studio" },
		{ command: `${studio} "${file}"` },
		inTest("C:/repo/.local/live/TartLiveFixture.rbxl"),
		inTest('"C:/repo/.local/live/TartLiveFixture.rbxl"'),
		relaunched("C:\\\\repo\\\\.local\\\\live\\\\TartLiveFixture.rbxl"),
	]) assert.ok(isOurs(ours), JSON.stringify(ours));
	for (const theirs of [
		{},
		{ title: "C:\\games\\Burritos.rbxl - Roblox Studio" },
		{ title: `${file}x - Roblox Studio` },
		{ title: "D:\\other\\TartLiveFixture.rbxl - Roblox Studio" },
		// The number of a process that is gone goes to another one, and a window can go on to another place.
		{ id: 7, started: 90_000 },
		{ id: 7, started: 50_000, title: "Burritos - Roblox Studio" },
		{ title: "Burritos - Roblox Studio", command: `${studio} "${file}"` },
		inTest("C:/games/Burritos.rbxl"),
		relaunched("C:\\\\games\\\\Burritos.rbxl"),
	]) assert.ok(!isOurs(theirs), JSON.stringify(theirs));
});

test("kept windows are used again only by the build they have loaded, only alone, and only when they are enough", () => {
	const left = { kept: true, files: { place: "a", this: "b" }, windows: [{ id: 7 }, { id: 9 }] };
	const both = [{ id: 9 }, { id: 7 }];
	assert.equal(canReuse(left, { place: "a", this: "b" }, both, 2), true);
	assert.equal(canReuse(left, { place: "a" }, both, 1), true);
	assert.equal(canReuse(left, { place: "a" }, both, 3), false);
	assert.equal(canReuse(left, { place: "a", this: "c" }, both, 2), false);
	assert.equal(canReuse(left, { place: "a", person: "d" }, both, 2), false);
	assert.equal(canReuse(left, { place: "a" }, [...both, { id: 8 }], 2), false);
	assert.equal(canReuse(left, { place: "a" }, [{ id: 7 }], 1), false);
	assert.equal(canReuse({ ...left, kept: false }, { place: "a" }, both, 2), false);
	assert.equal(canReuse(undefined, {}, [], 1), false);
});

const PHASES = [["solo", 37], ["tools", 20, true], ["two", 19, true], ["edit", 11], ["errors", 9]].map(([name, seconds, alone]) => ({ name, seconds, alone }));
const secondsOf = ({ seconds }) => seconds;

test("windows share the phases out longest first, and never run two at once that Studio has only one place for", () => {
	const work = new Work(PHASES, secondsOf);
	const taken = [work.take(), work.take(), work.take()];
	assert.deepEqual(taken.map(({ name }) => name), ["solo", "tools", "edit"]);
	work.done(taken[2]);
	assert.equal(work.take().name, "errors");
	assert.equal(work.next, undefined);
	assert.equal(work.take(), undefined);
	work.done(taken[1]);
	assert.equal(work.take().name, "two");
	assert.deepEqual(work.left, []);
});

test("a run opens another window only when that saves time and there is room", { skip: process.platform !== "win32" }, () => {
	// The second window opens once the first has, and the third after that.
	assert.deepEqual([1, 2, 3].map((windows) => lasting(PHASES, secondsOf, windows)), [96, 56, 47]);
	const plenty = { memory: 64 * GB, idle: 1 };
	const windows = (phases, options = {}, room = plenty) => windowsFor(phases, secondsOf, options, room);
	assert.equal(windows(PHASES), MOST_WINDOWS);
	assert.equal(windows([]), 0);
	assert.equal(windows(PHASES.slice(0, 1)), 1);
	// They would only wait for each other.
	assert.equal(windows(PHASES.slice(1, 3)), 1);
	assert.equal(windows(PHASES, { windows: "1" }), 1);
	assert.equal(windows(PHASES, { port: "8801" }), 1);
	assert.equal(windows(PHASES, {}, { ...plenty, memory: 8 * GB }), 1);
	assert.equal(windows(PHASES, {}, { ...plenty, memory: 15 * GB }), 2);
	assert.equal(windows(PHASES, {}, { ...plenty, idle: 0.1 }), 2);
});

test("what one window hears is no other window's, and all keep their passes in one file", () => {
	const file = join(mkdtempSync(join(tmpdir(), "tart-passes-")), "passes.json");
	const now = readHere();
	const passes = new Passes(file, now);
	const [one, two] = [passes.inWindow(), passes.inWindow()];
	one.begin({ name: "paused" });
	two.begin({ name: "touch" });
	two.add("", "<-", '{"tool":"capture_view"}');
	one.end({ name: "paused" }, true);
	two.end({ name: "touch" }, true);
	const due = (now) => ["paused", "touch"].filter((name) => new Passes(file, now).why(name));
	assert.deepEqual(due(now), []);
	assert.deepEqual(due({ ...now, modules: new Map(now.modules).set("Tools/CaptureView.luau", "") }), ["touch"]);
	two.forget();
	assert.deepEqual(due(now), ["touch"]);
});

test("clearing up takes the run's own files and leaves the person's", () => {
	const folder = mkdtempSync(join(tmpdir(), "tart-plugins-"));
	const theirs = ["Tart.rbxmx", "RojoManagedPlugin.rbxm", "MyTartLive.rbxmx"];
	for (const name of [...theirs, "TartLive-this.rbxmx", "TartLiveFixture_AutoRecovery_0.rbxl"]) writeFileSync(join(folder, name), "");
	mkdirSync(join(folder, "TartLiveFolder"));
	removeOurs(folder);
	assert.deepEqual(readdirSync(folder).sort(), [...theirs, "TartLiveFolder"].sort());
	removeOurs(join(folder, "missing"));
});

test("a run installs only the plugins its checks need", () => {
	const byName = (name) => pluginsFor(phases.filter((phase) => phase.name === name));
	assert.deepEqual(byName("edit"), ["this"]);
	assert.deepEqual(byName("undo-engine"), ["this", "person"]);
	assert.deepEqual(byName("killed"), ["this", "original"]);
});

test("--trace writes who sent what, cut short and without a secret", () => {
	const path = join(mkdtempSync(join(tmpdir(), "tart-trace-")), "trace.log");
	const trace = new Trace(path);
	trace.add("#1 window", "->", Buffer.from('{"params":{"token":"abc123","tools":["' + "x".repeat(9_000)));
	trace.add("#1 window", "<-", Buffer.from("peer 2 socket ws://127.0.0.1:8801/playtest/def456"));
	const [, hello, offer] = readFileSync(path, "utf8").split("\n");
	assert.match(hello, /#1 window +-> +9038 +\{"params":\{"token":"\.\.\."/);
	assert.ok(hello.length < 400);
	assert.match(offer, /<- +\d+ +peer 2 socket ws:\/\/127\.0\.0\.1:8801\/playtest\/\.\.\.$/);
	assert.doesNotMatch(readFileSync(path, "utf8"), /abc123|def456/);
});

/** Stands in for the server, whose own names for places the other runs see: it lists one place, and notes all it is asked. */
const otherPlace = `
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	if (method === "tools/call") require("node:fs").appendFileSync(__dirname + "/asked", params.arguments.code + "\\n");
	const result = { content: [{ type: "text", text: '@@live@@["Burritos_1a2b"]@@live@@' }] };
	console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;

test("any other place is refused before anything runs in it", async () => {
	const dist = mkdtempSync(join(tmpdir(), "tart-other-place-"));
	writeFileSync(join(dist, "index.js"), otherPlace);
	const { code, output, results } = await live(["--only", "edit", "--dist", dist]);
	assert.match(output, /^refused: the connected place is Burritos_\w+, not TartLiveFixture/m);
	assert.deepEqual(results, {});
	assert.equal(code, 2);
	const asked = readFileSync(join(dist, "asked"), "utf8").trim().split("\n");
	assert.deepEqual(asked.filter((line) => !/return tart\.(status|places)\(\);/.test(line) && !line.startsWith("})(); return")), []);
});

test("a fact passes only by matching what was recorded, not by going unanswered or by being new", () => {
	const compare = (answers) => new Facts().compare(answers, ["printOrder"]);
	const [recorded, facts] = [readFacts(), readFacts()];
	const fresh = Object.keys(facts).find((name) => facts[name] === NOT_RECORDED);
	assert.equal(compare({ printOrder: recorded.printOrder.answer }).ok, true);
	assert.equal(compare({ printOrder: "5 4 3 2 1" }).ok, false);
	assert.equal(compare({}).ok, false);
	if (fresh) assert.match(compare({ printOrder: recorded.printOrder.answer, [fresh]: "new" }).skip, /1 not recorded before/);
});

test("the style checks pass on the answers hoped for, and each fails on one that isn't", async () => {
	const hoped = {
		unset: { ok: true, value: "nil", set: "7" },
		nested: { phantom: "0, 11", tag: "12", child: "13", class: "14", left: "15", right: "15", listed: "16", strong: "17", narrow: "19", under: "0" },
		phantom: {
			corner: "0, 9", off: "false", named: "4", gradient: "true", shadow: "true", plain: "0",
			missingCorner: "raised GetStyled: Selector segment 'UICorner' not found (pseudo-instance does not exist)",
			missingStroke: "raised GetStyled: Selector segment 'UIStroke' not found (pseudo-instance does not exist)",
		},
		tokens: { one: "21", two: "21", stored: "$LiveAlias" },
		sheets: {
			own: "1", later: "2", nearer: "1", level: "2", tie: "2", nestOuter: "2", nestLow: "2", nestHigh: "1", nestTie: "2", derivePriority: "1",
			tokenOver: "2", tokenHop: "1", tokenBase: "3", tokenLater: "5", tokenNearer: "1", tokenUp: "0", tokenBeside: "0", tokenPriority: "1",
			linkItself: "2", linkInside: "2", linkPair: "2", linkEmpty: "1", linkOuter: "0", linkSecond: "0", helper: "agrees",
		},
		selector: {
			atOnce: "", drawn: "Unknown state `Hver`", stale: "Unknown state `Hver`", fixed: "", unlinked: "Unknown state `Hver`", loose: "",
			helper: "Unknown state `Hver`", helperFixed: "nil", helperLoose: "not read yet: Studio reads a selector only once the rule's sheet is in the DataModel",
		},
		soon: { ms: 16, value: "31", corner: "0, 8" },
	};
	const spoiled = { unset: { ok: false }, nested: { class: "0" }, phantom: { missingCorner: "0, 8" }, tokens: { two: "0" }, sheets: { helper: "own 2" }, selector: { helper: "nil" }, soon: { value: "0" } };
	const plain = (red, green, blue) => {
		const surface = new Surface(2, 2);
		surface.pixels.set(Array.from({ length: 4 }, () => [red, green, blue, 255]).flat());
		return encodePng(surface);
	};
	const answers = { text: "7 of 8 checks failed: 1 boxes, 0 painted plates\nBackgroundColor3 rgb(255, 0, 0), from a rule", images: [plain(255, 0, 0)] };
	const run = (check, change, raw) => check.run({ studio: { probe: async (_, { args }) => ({ ...hoped[args.ask], ...change?.[args.ask] }), raw: async () => ({ ...answers, ...raw }) } });
	for (const check of styles) {
		const good = await run(check);
		assert.equal(good.ok, true, good.value);
		assert.equal((await run(check, spoiled)).ok, false, check.name);
	}
	const soon = styles.find((check) => check.name === "style-soon");
	for (const unstyled of [{ text: answers.text.replace("1 boxes", "2 boxes") }, { text: answers.text.replace("from a rule", "class default") }, { images: [plain(255, 255, 255)] }]) {
		assert.equal((await run(soon, undefined, unstyled)).ok, false);
	}
});

test("a frame that Studio doesn't answer, or drops its connection over, fails its check", async () => {
	const { run } = editConnections.find((check) => check.name === "big-frame");
	const tap = (took, isOpen) => ({ window: () => ({ isOpen, cut() {} }), frame: async () => took, until: async () => true });
	assert.equal((await run({ tap: tap(30, true) })).ok, true);
	assert.equal((await run({ tap: tap(undefined, true) })).ok, false);
	assert.equal((await run({ tap: tap(30, false) })).ok, false);
});

test("a playtest DataModel without a socket of its own fails its check", async () => {
	const { run } = soloConnections.find((check) => check.name === "own-sockets");
	const tap = (open) => ({ own: (role) => open.filter((each) => !role || each === role), until: async (find) => find() });
	assert.equal((await run({ tap: tap(["server", "client"]) })).ok, true);
	assert.equal((await run({ tap: tap(["server"]) })).ok, false);
});

test("a RemoteFunction call that nobody recorded, or with a wrong answer, fails its check", async () => {
	const { run } = toolsEngine.find((check) => check.name === "remotes-both-ways");
	const calls = (args, results, direction) => ({ args, results, direction });
	const heard = (Ask) => ({
		Named: calls("1", "2", "client to server"), Anonymous: calls("5", undefined, "client to server"), Plain: calls("tick", undefined, "client to server"), Ask,
	});
	const studio = (seen) => ({ luau: async () => "", probe: async (name) => (name === "sources" ? { count: 1, changed: [] } : seen) });
	const status = async (Ask) => (await run({ studio: studio(heard(Ask)) })).ok;
	assert.equal(await status(calls("1", "1001", "server to client")), true);
	assert.equal(await status(calls("1", "1002", "server to client")), false);
	assert.equal(await status(undefined), false);
});

test("one stop that left a playtest linked is enough to fail the check on stops", async () => {
	const { run } = phases.flatMap((phase) => phase.checks).find((check) => check.name === "stop-is-true");
	const stop = (leftOver) => ({ answered: 900, leftOver, gone: 950 });
	assert.equal((await run({ studio: { stops: [stop(0), stop(0)] } })).ok, true);
	assert.equal((await run({ studio: { stops: [stop(0), stop(1)] } })).ok, false);
});

test("the test plugin shares no name with another Tart in the same Studio", () => {
	const plugin = mkdtempSync(join(tmpdir(), "tart-names-"));
	cpSync(join(root, "src/plugin"), plugin, { recursive: true });
	renameShared(plugin, "this");
	const text = readdirSync(plugin, { recursive: true }).filter((name) => name.endsWith(".luau")).map((name) => readFileSync(join(plugin, name), "utf8")).join("\n");
	assert.match(text, /__TARTLIVE_this_/);
	assert.doesNotMatch(text, /__TART_|"Tart(_Panel|Player|ViewLend|ViewTake)"/);
});

test("the test plugin only wakes in the fixture, and keeps its own server and settings", { skip }, () => {
	const script = join(mkdtempSync(join(tmpdir(), "tart-entry-")), "entry.luau");
	const source = `print(plugin:GetSetting("port"), plugin:GetSetting("token"), plugin:GetSetting("placeGuid"), plugin:GetSetting("linkId"))
plugin:SetSetting("linkId", "9")
print(plugin:GetSetting("linkId"), plugin.Unloading, plugin:CreateToolbar("Tart"))`;
	const second = { isEdit: true, name: "TartLiveFixture2.rbxl", attributes: "{ TartLivePort_this = 8811, TartLivePort_original = 8812 }" };
	const starts = [
		["this", second],
		["original", second],
		["this", { isEdit: true, name: "Burritos", attributes: "{}" }],
		["original", { ...second, isEdit: false }],
		["original", { ...second, isEdit: false, attributes: `{ TartLivePort_original = 8812, ${COMPARING} = true }` }],
	];
	writeFileSync(script, starts.map(([label, place]) => `
do
local saved = { port = "the person's", token = "the person's", linkId = "the person's" }
local studio = { Unloading = "event" }
function studio:GetSetting(key) assert(self == studio) return saved[key] end
function studio:SetSetting(key, value) assert(self == studio) saved[key] = value end
function studio:CreateToolbar(name) assert(self == studio) return "toolbar " .. name end
local clock = 0
local service = { IsEdit = function() return ${place.isEdit} end, GetAttribute = function() end, SetAttribute = function() end }
local standIns = {
	plugin = studio,
	game = { Name = "${place.name}", GetService = function() return service end },
	workspace = { GetAttribute = function(_, name) return (${place.attributes})[name] end },
	task = { wait = function() clock += 1 end, defer = function() end },
	os = { clock = function() return clock end },
}
local entry = [==[${rewireEntry(source, label, "abc")}]==]
require("@lune/luau").load(entry, { environment = setmetatable(standIns, { __index = getfenv() }) })()
print("saved", saved.linkId, saved.live_linkId)
print("--")
end
`).join(""));
	const { stdout, stderr } = spawnSync("lune", ["run", script], { encoding: "utf8" });
	assert.equal(stderr, "");
	const [ours, original, elsewhere, notCompared, compared] = stdout.split(/--\r?\n/).map((said) => said.trim().split(/\r?\n/));
	assert.deepEqual(ours, ["8811 abc TartLiveFixture nil", "9 event toolbar Tart", "saved the person's 9"]);
	assert.match(original[0], /^8812 /);
	const asleep = ["saved the person's nil"];
	assert.deepEqual(elsewhere, asleep);
	// The build to compare with stays out of a playtest until it's asked for.
	assert.deepEqual(notCompared, asleep);
	assert.equal(compared.length, 3);
	assert.deepEqual([1, 2, 3].map((window) => fixtureFile(window).split(/[\\/]/).at(-1)), ["TartLiveFixture.rbxl", "TartLiveFixture2.rbxl", "TartLiveFixture3.rbxl"]);
});

test("a window that will never connect says why, by the log of the Studio that was started for it", () => {
	const folder = mkdtempSync(join(tmpdir(), "tart-logs-"));
	const file = "C:\\repo\\.local\\live\\TartLiveFixture.rbxl";
	const since = Date.UTC(2026, 11, 25, 2, 0, 0);
	const write = (time, id, command, ...lines) => writeFileSync(join(folder, `0.751.0.7511605_20261225T${time}Z_Studio_${id}_last.log`), ["[FLog::StudioMain] ", "", "Command line:", `C:\\Studio.exe ${command}`, "", ...lines].join("\r\n"));
	const why = watchLog(file, since, folder);
	const [failure, success, dialog] = ["login [end][failure]", "login [end][success]", "show login dialog [start]"].map((event) => `[FLog::StudioKeyEvents] ${event}`);
	assert.equal(why(), undefined);
	write("015900", "00001", file, failure);
	write("020500", "00002", "C:\\games\\Burritos.rbxl", failure);
	write("020501", "00003", `-task StartServer -localProjectFile ${file} -placeId 0`, failure);
	assert.equal(why(), undefined);
	write("020100", "00004", file);
	assert.equal(why(), undefined);
	write("020100", "00004", file, "[FLog::Output] About to exit application due to update.");
	assert.equal(why(), "updating");
	const relaunched = `-launchIntentString ${JSON.stringify({ task: "EditFile", localplacefile: file })} -parentPid 7`;
	write("020200", "00005", relaunched, dialog);
	assert.equal(why(), "signed out");
	write("020200", "00005", relaunched, dialog, success);
	assert.equal(why(), undefined);
	const newest = [file, failure, dialog];
	write("020300", "00006", ...newest);
	assert.equal(why(), "signed out");
	// Studio writes when it likes, so a look can find half a line.
	write("020300", "00006", ...newest, success.slice(0, -5));
	assert.equal(why(), "signed out");
	write("020300", "00006", ...newest, success);
	assert.equal(why(), undefined);
});
});
