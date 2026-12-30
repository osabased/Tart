// tart.open and close with a real Studio, through a bridge of their own. What that bridge opened is in its own record, by
// which the run puts it away too, however this ends.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { OPENED } from "../../dist/studio/opened.js";
import { PLACES } from "../../dist/studio/place-files.js";
import { machine } from "../../dist/studio/serving.js";
import { isAlive, isStudio, isTestOf, listProcesses } from "../../dist/studio/processes.js";
import { startClient, textOf } from "../harness.mjs";
import { FIXTURE, OPENS, OPENS_BESIDE, preparedBuild, projectFor } from "./build.mjs";
import { ms, serverEnv } from "./studio.mjs";

const NAME = `${FIXTURE}Open`;

/** A project of the check's own, and agents that work in its folder with a bridge to themselves. */
function ownProject(number = OPENS, name = NAME) {
	const build = preparedBuild("this", number);
	const folder = join(build.home, "project");
	const recordFile = join(build.home, OPENED);
	mkdirSync(folder, { recursive: true });
	return {
		build,
		folder,
		recordFile,
		record: () => JSON.parse(readFileSync(recordFile, "utf8")),
		write: (version) => writeFileSync(join(folder, "default.project.json"), JSON.stringify(projectFor(name, number, version))),
		async agent() {
			// The real plugins folder, as it's asked whether Tart is in it.
			const agent = startClient({ env: { ...serverEnv(build), TART_PLUGINS_DIR: undefined } }, { dist: build.dist, cwd: folder });
			await agent.initialize();
			return agent;
		},
	};
}

/** `tart.open` through one bridge and a test with two players through another, asked for a moment apart. */
export const oneAtATime = {
	name: "one-at-a-time",
	seconds: 90,
	proves: "a window that tart.open opens waits until all of a starting two-player test has connected, and the test's Studios wait until the window has",
	async run({ studio, tap, window }) {
		const name = `${FIXTURE}Beside`;
		const { write, record, agent: begin } = ownProject(OPENS_BESIDE, name);
		const wrong = [];
		const took = [];
		const agent = await begin();
		const ask = async (code) => textOf(await agent.execute({ code }));
		const open = async () => {
			const at = Date.now();
			const said = await ask('return tart.open(".")');
			if (!said.includes(`tart.place("${name}_`)) throw new Error(`open: ${said.slice(0, 300)}`);
			took.push(`open ${ms(Date.now() - at)}`);
			return { doneAt: Date.now(), started: record()[0].started };
		};
		const play = async () => {
			await studio.start({ players: 2 });
			const upAt = Date.now() - (performance.now() - Math.max(...tap.linked.slice(-3).map(({ cameAt }) => cameAt)));
			const processes = (await listProcesses()).filter(({ command }) => isTestOf(command, window.file));
			took.push(`test up ${ms(upAt - Math.min(...processes.map(({ started }) => started)))} after its first process`);
			if (processes.length !== 3) wrong.push(`the test has ${processes.length} processes`);
			return { upAt, started: Math.min(...processes.map(({ started }) => started)) };
		};
		/** Both are over before either's failure is told, or one would go on into the next check. */
		const both = async (first, second) => {
			const before = (await listProcesses()).map(({ id }) => id);
			const begun = async () => {
				for (const until = Date.now() + 40_000; Date.now() < until; ) if ((await listProcesses()).some((each) => isStudio(each) && !before.includes(each.id))) return second();
				throw new Error("the first of the two started no Studio");
			};
			const settled = await Promise.allSettled([first(), begun()]);
			for (const { status, reason } of settled) if (status === "rejected") throw reason;
			return settled.map(({ value }) => value);
		};
		const after = (what, late, early) => {
			took.push(`${what} ${ms(late - early)}`);
			// The clocks of a process's start and of what it told us differ a little.
			if (!(late - early > -100)) wrong.push(`${what} too early`);
		};
		try {
			write("one");
			const [first, opened] = await both(play, open);
			after("the window started after the test was up by", opened.started, first.upAt);
			await studio.stop();
			await ask("return tart.place((await tart.places())[0]).close()");

			const [again, test] = await both(open, play);
			after("the test started after the window was up by", test.started, again.doneAt);
			await studio.stop();
			await ask("return tart.place((await tart.places())[0]).close()");
		} finally {
			await agent.stop();
		}
		return { ok: wrong.length === 0, value: [...wrong, ...took].join("; ") };
	},
};

/** A project with scripts, whose files change while its window is open. */
export const playsItsFiles = {
	name: "plays-its-files",
	seconds: 75,
	proves: "a playtest in a window that tart.open opened runs the scripts as the files are now, without a new window, keeps what was changed there and names what it lacks, and apply_fix needs no Rojo there",
	async run({ tell }) {
		const { folder, record, write, agent: start } = ownProject();
		const src = join(folder, "src");
		const wrong = [];
		const took = [];
		// The server looks for its project once, as it starts.
		write("one");
		const agent = await start();
		const say = async (what, code) => {
			const at = performance.now();
			const text = textOf(await agent.execute({ code }));
			took.push(`${what} ${ms(performance.now() - at)}`);
			tell(`${what}: ${text.replaceAll("\n", " | ").slice(0, 500)}`);
			return text;
		};
		const want = (text, expected, what) => expected.test(text) || wrong.push(`${what}: ${text.slice(0, 400)}`);
		const put = (name, text) => {
			mkdirSync(join(src, name, ".."), { recursive: true });
			writeFileSync(join(src, name), text);
		};
		const project = (version) => {
			write(version);
			const file = join(folder, "default.project.json");
			const made = JSON.parse(readFileSync(file, "utf8"));
			made.tree.ServerScriptService = { Game: { $path: "src" } };
			writeFileSync(file, JSON.stringify(made));
		};
		const inIt = (code) => `const [handle] = await tart.places(); const game = tart.place(handle); ${code}`;
		const PLAYED = `local game_ = game.ServerScriptService.Game local names = {} for _, each in game_:GetDescendants() do table.insert(names, each.Name) end table.sort(names) return table.concat(names, " ") .. "; " .. tostring(require(game_.Prices)) .. "; " .. tostring(workspace:GetAttribute("Main"))`;
		const play = (what) => say(what, inIt(`const reply = await game.playtest({ action: "run", server: ${JSON.stringify(PLAYED)} }); return [reply.data, reply.text];`));
		rmSync(src, { recursive: true, force: true });
		try {
			project("one");
			put("Prices.luau", "return 'first'");
			put("Old/Gone.luau", "return 0");
			put("Main.server.luau", "workspace:SetAttribute('Main', 'first')");
			await say("open", 'await tart.open("."); return "open"');
			const [first] = record();
			want(await play("a test of the files as opened"), /Gone Main Old Prices; first; first"(?![^]*in the files)/, "the first test");

			put("Prices.luau", "return 'second'");
			put("Main.server.luau", "workspace:SetAttribute('Main', 'second')");
			put("New/Till.luau", "return 0");
			rmSync(join(src, "Old"), { recursive: true });
			const second = await play("a test of changed files");
			want(second, /Main New Prices Till; second; second"/, "the changed files");
			want(second, /window got 6 changes in the files/, "saying so");

			put("Prices.luau", "return 'third'");
			want(await say("a timeline of a changed file", inIt(`return (await game.run_timeline({ events: [{ at: 0, context: "server", code: "print('PRICE', require(game.ServerScriptService.Game.Prices))" }] })).text;`)), /PRICE third/, "a timeline");
			want(await say("a fix without Rojo", inIt(`return game.apply_fix({ script: "ServerScriptService.Game.Prices", edits: [{ old: "third", new: "fixed" }], check: "return require(game.ServerScriptService.Game.Prices) == 'fixed'" });`)), /applied to .*Prices\.luau[^]*check passed/, "apply_fix");
			if (!readFileSync(join(src, "Prices.luau"), "utf8").includes("fixed")) wrong.push("the fix isn't in the file");
			await say("stop", inIt('return game.playtest({ action: "stop" })'));

			put("Prices.luau", "return 'fourth'");
			want(await say("open it again", 'const before = await tart.places(); await tart.open("."); return [before, await tart.places()];'), /got 1 change in the files[^]*\["(\w+)"\],\s*\["\1"\]/, "the same window");

			await say("a change in the window", inIt(`return (await game.run_luau({ code: "game.ServerScriptService.Game.Prices.Source = \\"return 'mine'\\"" })).data;`));
			put("Prices.luau", "return 'fifth'");
			project("two");
			const last = await play("a test of what can't be brought over");
			want(last, /; mine; second"/, "what was changed in the window");
			want(last, /NOT as its files are now: ServerScriptService\.Game\.Prices \(changed in the window\), Workspace \(/, "naming what it lacks");

			writeFileSync(join(folder, "default.project.json"), "{ nonsense");
			want(await play("a test of a broken project"), /rojo couldn't build/, "a project that can't be built");
			if (record()[0]?.id !== first.id) wrong.push("it isn't the window it was");
			want(await say("close", inIt("return game.close({ discard: true })")), /^closed /, "closing");
			const places = join(folder, "..", PLACES);
			const left = readdirSync(places);
			if (left.length > 0) wrong.push(`left in ${PLACES}: ${left.join(", ")}`);
		} finally {
			rmSync(src, { recursive: true, force: true });
			await agent.stop();
		}
		return { ok: wrong.length === 0, value: [...wrong, took.join(", ")].join("; ") };
	},
};

/** Through Rojo's own plugin, so it needs what the panel's Add button puts there. */
export const syncs = {
	name: "syncs-a-project",
	seconds: 45,
	proves: "tart.sync serves a project and connects its window through Rojo's own plugin, a changed file is then in Studio by itself, and nothing that only Studio has is deleted before somebody says so",
	async run({ tell }) {
		const { build, folder, write, agent: start } = ownProject();
		const src = join(folder, "src");
		const file = join(folder, "default.project.json");
		const wrong = [];
		const took = [];
		const agent = await start();
		const say = async (what, code) => {
			const at = performance.now();
			const text = textOf(await agent.execute({ code: `const [handle] = await tart.places(); const game = handle && tart.place(handle); ${code}` }));
			took.push(`${what} ${ms(performance.now() - at)}`);
			tell(`${what}: ${text.replaceAll("\n", " | ").slice(0, 500)}`);
			return text;
		};
		const want = (text, expected, what) => expected.test(text) || wrong.push(`${what}: ${text.slice(0, 500)}`);
		const luau = (code) => `return (await game.run_luau({ code: ${JSON.stringify(code)}, timeoutSeconds: 15 })).data;`;
		const put = (name, text) => writeFileSync(join(src, name), text);
		const servers = () => {
			const record = join(build.home, "serving.json");
			return existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : [];
		};
		rmSync(src, { recursive: true, force: true });
		mkdirSync(src, { recursive: true });
		try {
			write("one");
			const made = JSON.parse(readFileSync(file, "utf8"));
			made.tree.ServerScriptService = { Game: { $path: "src" } };
			// Rojo then takes out all of Workspace that has no file, and would Studio's own camera.
			mkdirSync(join(folder, "world"), { recursive: true });
			made.tree.Workspace.$path = "world";
			writeFileSync(file, JSON.stringify({ ...made, servePort: 34_899 }));
			put("Prices.luau", "return 'first'");
			await say("open", 'await tart.open("."); return "open"');
			if (!/true/.test(await say("a way into Rojo", luau("return game.CoreGui:WaitForChild('TartRojoDoor', 10) ~= nil")))) return { skip: "Rojo's plugin here can't be connected by Tart yet: press Add beside Rojo in the Tart panel" };

			await say("mark the camera", luau("workspace.CurrentCamera:SetAttribute('Same', true)"));
			put("Prices.luau", "return 'second'");
			put("New.luau", "return 0");
			want(await say("sync", "return tart.sync();"), /in sync with .* now[^]*1 added; 1 changed \(ServerScriptService\.Game\.Prices: Source\)/, "the first sync");
			want(await say("the files", luau("local g = game.ServerScriptService.Game return g.Prices.Source .. tostring(g:FindFirstChild('New'))")), /second'New/, "the files in Studio");
			want(await say("the camera", luau("return workspace.CurrentCamera:GetAttribute('Same')")), /true/, "Studio's own camera");
			want(await say("sync again", "return tart.sync();"), /in sync with .* already/, "a second sync");
			put("Prices.luau", "return 'third'");
			want(await say("a change on disk", luau("local p = game.ServerScriptService.Game.Prices for _ = 1, 100 do if p.Source:find('third') then return 'came' end task.wait(0.05) end return p.Source")), /came/, "a change on disk");

			await machine.endTree(servers()[0]);
			await say("something of Studio's own", luau("Instance.new('Folder', game.ServerScriptService.Game).Name = 'Mine' for _ = 1, 100 do if game.CoreGui.TartRojoDoor:Invoke().status == 'Disconnected' then break end task.wait(0.05) end"));
			want(await say("a sync that would delete it", "return tart.sync();"), /isn't in sync yet[^]*1 deleted \(ServerScriptService\.Game\.Mine \(Folder\)\)/, "a sync that deletes");
			want(await say("it is still there", luau("return tostring(game.ServerScriptService.Game:FindFirstChild('Mine'))")), /Mine/, "what only Studio has");
			want(await say("overwrite", "return game.sync({ overwrite: true });"), /in sync with .* now[^]*1 deleted/, "overwriting");
			want(await say("it is gone", luau("return tostring(game.ServerScriptService.Game:FindFirstChild('Mine'))")), /nil/, "what was overwritten");
			want(await say("close", "return game.close({ discard: true });"), /^closed /, "closing");
		} finally {
			for (const server of servers()) await machine.endTree(server);
			for (const name of ["serving.json", "synced.json"]) rmSync(join(build.home, name), { force: true });
			rmSync(src, { recursive: true, force: true });
			await agent.stop();
		}
		return { ok: wrong.length === 0, value: [...wrong, took.join(", ")].join("; ") };
	},
};

export const openAndClose = {
	name: "open-and-close",
	seconds: 115,
	plugins: ["person"],
	proves: "tart.open builds and opens a Rojo project, opens it or a .rbxl anew when its files changed, and close ends that window and no other: not one of another start, of another place, or that somebody edited",
	async run({ tell }) {
		const { build, folder, recordFile, record, write, agent: start } = ownProject();
		let agent;
		const begin = async () => (agent = await start());
		const wrong = [];
		const took = [];
		const say = async (what, code) => {
			const at = performance.now();
			const text = textOf(await agent.execute({ code }));
			took.push(`${what} ${ms(performance.now() - at)}`);
			tell(`${what}: ${text.replaceAll("\n", " | ").slice(0, 300)}`);
			return text;
		};
		const want = (text, expected, what) => expected.test(text) || wrong.push(`${what}: ${text.slice(0, 300)}`);
		const inIt = (code) => `const [handle] = await tart.places(); const game = tart.place(handle); ${code}`;
		const luau = (code) => inIt(`return (await game.run_luau({ code: ${JSON.stringify(code)} })).data;`);
		const close = (options = "") => inIt(`return game.close(${options});`);
		await begin();
		try {
			write("one");
			want(await say("open", 'const game = await tart.open("."); return [game, Object.keys(game).includes("run_luau"), (await game.run_luau({ code: "return workspace:GetAttribute(\'Version\')" })).data.value];'), new RegExp(`close\\(\\) it when you are done[\\s\\S]*tart\\.place\\("${NAME}_[\\s\\S]*true[\\s\\S]*one`), "the first open");
			const [first] = record();
			want(await say("open again", 'return tart.open(".")'), /open already/, "opening it again");
			want(await say("status", "return tart.status()"), /opened by Tart from .*default\.project\.json/, "status");

			write("two");
			await say("an edit of Tart's own", luau("Instance.new('Folder', workspace).Name = 'ByTart' local s = Instance.new('Script', game.ServerScriptService) s.Name = 'Typed' s.Source = 'print(1)'"));
			want(await say("a playtest", inIt('return game.playtest({ action: "run", server: "return 1" })')), /1/, "a playtest in it");
			want(await say("open the changed files", 'const game = await tart.open("."); return (await game.run_luau({ code: "return workspace:GetAttribute(\'Version\')" })).data.value;'), /files had changed[\s\S]*two/, "opening it with other files");
			if (isAlive(first.id)) wrong.push("the older window is still open");
			const [mine] = record();

			for (const [what, change, expected] of [
				["one of another start", { started: mine.started - 60_000 }, /this is another one/],
				["one of another place", { file: mine.file.replace("Open", "Other") }, /by now, and not/],
				["a number of nobody's window", { id: mine.id + 1 }, /didn't open this window/],
			]) {
				writeFileSync(recordFile, JSON.stringify([{ ...mine, ...change }]));
				want(await say(what, close("{ discard: true }")), expected, what);
			}
			writeFileSync(recordFile, JSON.stringify([mine]));

			// The record outlives the bridge.
			await agent.stop();
			await begin();
			want(await say("status of what the last chat left", "return tart.status()"), /the chat that asked for it is gone/, "a window whose chat is gone");
			await say("until it's back", 'await tart.open("."); return "back"');

			await say("a script to type in", luau("local s = Instance.new('Script', game.ServerScriptService) s.Name = 'Typed' s.Source = 'print(1)'"));
			await say("somebody types", luau("return game.CoreGui.TartLivePerson:Invoke('types')"));
			want(await say("close what was typed in", close()), /text typed in .*Typed/, "after somebody typed");
			want(await say("discard it", close("{ discard: true }")), /^closed /, "discarding");
			if (isAlive(mine.id)) wrong.push("the window is still open");

			await say("open once more", 'await tart.open("."); return "open"');
			const [last] = record();
			await say("somebody drags", luau("Instance.new('Folder', game.ServerStorage).Name = 'LiveUndoSteps' game.CoreGui.TartLivePerson:Invoke('records', 0) task.wait(0.2) return game.CoreGui.TartLivePerson:Invoke('last')"));
			await say("Tart's own work on top", luau("Instance.new('Folder', workspace).Name = 'ByTart'"));
			want(await say("close what was dragged in", close()), /"Person" in its undo history/, "after somebody's own step");
			want(await say("start a test", inIt('return (await game.playtest({ action: "start" })).text')), /playtest|connect/i, "the words of a reply with data");
			want(await say("discard it in a test", close("{ discard: true }")), /^closed /, "discarding in a test");

			await say("open a last time", 'await tart.open("."); return "open"');
			const [untouched] = record();
			await say("an edit of Tart's own", luau("Instance.new('Folder', workspace).Name = 'ByTart'"));
			await say("start a test", inIt('return game.playtest({ action: "start" })'));
			want(await say("close it", close()), /^closed /, "closing a window only Tart used");
			for (const { id } of [last, untouched]) if (isAlive(id)) wrong.push(`process ${id} is still open`);

			const own = `${NAME}Own.rbxl`;
			const rebuild = (version) => {
				write(version);
				execFileSync("rojo", ["build", "-o", own], { cwd: folder, stdio: "ignore" });
			};
			const openOwn = `const game = await tart.open("${own}"); return (await game.run_luau({ code: "return workspace:GetAttribute('Version')" })).data.value;`;
			rebuild("three");
			want(await say("open a .rbxl", openOwn), /three/, "opening a .rbxl");
			rebuild("four");
			want(await say("open the rebuilt .rbxl", openOwn), /the file had changed[\s\S]*four/, "opening it rebuilt");
			want(await say("close the .rbxl", close()), /^closed /, "closing the .rbxl");
			if (!existsSync(join(folder, own))) wrong.push("the .rbxl is gone with its window");

			const places = join(build.home, PLACES);
			const left = existsSync(places) ? readdirSync(places) : [];
			if (left.length > 0) wrong.push(`left in ${basename(places)}: ${left.join(", ")}`);
			if (record().length > 0) wrong.push("the record still names a window");
		} finally {
			await agent.stop();
		}
		return { ok: wrong.length === 0, value: [...wrong, took.join(", ")].join("; ") };
	},
};

/** By the MCP server that comes with Studio, which has to be turned on there. */
export const savesAndRecords = {
	name: "saves-and-records",
	seconds: 40,
	proves: "tart.save writes the window's own file and nothing is out of date after it, not during a playtest, and a recorded playtest gives a playable video that outlasts the next one",
	async run({ tell }) {
		const name = `${NAME}Saved`;
		const { folder, record, write, agent: start } = ownProject(OPENS, name);
		const file = `${name}.rbxl`;
		const wrong = [];
		const took = [];
		write("one");
		execFileSync("rojo", ["build", "-o", file], { cwd: folder, stdio: "ignore" });
		const agent = await start();
		const say = async (what, code) => {
			const at = performance.now();
			const text = textOf(await agent.execute({ code }));
			took.push(`${what} ${ms(performance.now() - at)}`);
			tell(`${what}: ${text.replaceAll("\n", " | ").slice(0, 500)}`);
			return text;
		};
		const want = (text, expected, what) => expected.test(text) || wrong.push(`${what}: ${text.slice(0, 400)}`);
		const videoIn = (text) => {
			const { path, seconds } = JSON.parse(/\{[^{}]*"path"[^{}]*\}/.exec(text)?.[0] ?? "{}");
			return { path, seconds, type: path && readFileSync(path).toString("latin1", 4, 8) };
		};
		try {
			await say("open", `await tart.open("${file}"); return "open"`);
			const before = readFileSync(join(folder, file));
			await say("a change", `return (await tart.run_luau({ code: "Instance.new('Folder', workspace).Name = 'Kept'" })).data`);
			const saved = await say("save", "return tart.save()");
			if (/Enable Studio as MCP server/.test(saved)) return { skip: "Studio's own MCP server is turned off here" };
			want(saved, /saved .*\.rbxl/, "saving");
			if (readFileSync(join(folder, file)).equals(before)) wrong.push("the file is as it was");
			want(await say("open it again", `return tart.open("${file}")`), /open already/, "opening what was saved");

			const recorded = videoIn(await say("a recorded run", `return (await tart.playtest({ action: "run", record: true, client: "task.wait(3) return workspace:FindFirstChild('Kept') ~= nil" })).data`));
			if (!(recorded.seconds >= 3 && recorded.seconds < 8 && recorded.type === "ftyp")) wrong.push(`the video: ${JSON.stringify(recorded)}`);
			await say("start a test", 'return tart.playtest({ action: "start", record: true })');
			want(await say("save in a test", "return tart.save()"), /not saved: .*playtest/i, "saving in a test");
			const second = videoIn(await say("stop it", 'return (await tart.playtest({ action: "stop" })).data'));
			if (second.type !== "ftyp" || !existsSync(recorded.path)) wrong.push(`the second video: ${JSON.stringify(second)}, and the first is ${existsSync(recorded.path) ? "there" : "gone"}`);
			want(await say("close", "return tart.close()"), /^closed .* without saving/, "closing");
			if (record().length > 0) wrong.push("the record still names a window");
		} finally {
			await agent.stop();
		}
		return { ok: wrong.length === 0, value: [...wrong, took.join(", ")].join("; ") };
	},
};
