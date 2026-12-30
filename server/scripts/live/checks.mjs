// What to find out from a real Studio. Each check returns { ok, value } or { skip: why }, and throws when a call failed.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clicks } from "./clicks.mjs";
import { killedServer } from "./killed.mjs";
import { editConnections, leavesNothing, playAgain, serverOff, soloConnections, twoConnections } from "./connections.mjs";
import { swapTwo, swapWith, toolsEngine, touch } from "./engine.mjs";
import { withSink } from "./facts.mjs";
import { filmChecks, filmInRun, filmTwo } from "./film.mjs";
import { input, timelineEnd, timelineLimits, timelineLong, timelineTables } from "./input.mjs";
import { otherTart, STREAMS } from "./neighbour.mjs";
import { measurePicture, savePicture } from "./pictures.mjs";
import { IN_PLUGIN_VM, SERVER, client, firstLine, median, ms, sleep } from "./studio.mjs";
import { isAlive, processesConnectedTo } from "../../dist/studio/processes.js";
import { runErrors } from "./run-errors.mjs";
import { conditionChecks, conditionsTwo } from "./condition-questions.mjs";
import { variableChecks } from "./crash-questions.mjs";
import { deviceChecks } from "./device-questions.mjs";
import { lagChecks, otherLagChecks } from "./lag-questions.mjs";
import { leakChecks } from "./leak-questions.mjs";
import { oneAtATime, openAndClose, playsItsFiles, savesAndRecords, syncs } from "./open.mjs";
import { play } from "./play.mjs";
import { readyChecks } from "./ready.mjs";
import { recovery } from "./recovery.mjs";
import { reactStory } from "./stories.mjs";
import { styles } from "./styles.mjs";
import { undo, undoEngine } from "./undo.mjs";

const BIG_STRING_CHUNKS = 196_608;
const HAND_START_WAIT_MS = 30_000;
const SETTLE_ROUNDS = 8;
const IN_TEST_ROUNDS = 100;
const IN_TEST_ROUNDS_ALL = 500;
// The code starts on the next frame and its lines come within that one, so a second frame would be one too many.
const MOST_CALL_FRAMES = 1.9;
const CANCELLED_WITHIN_SECONDS = 1;
const PLAYER = client(1);

const percent = (share) => `${(share * 100).toFixed(1)}%`;

function luauSet(source, name) {
	const body = source.match(new RegExp(`local ${name}[^=]*= \\{([^}]*)\\}`))?.[1];
	if (!body) throw new Error(`src/plugin/Lib/Query.luau has no ${name} list`);
	return [...body.matchAll(/(\w+) = true/g)].map(([, entry]) => entry);
}

const settleSource = readFileSync(new URL("../check-settle.luau", import.meta.url), "utf8");

/** ROUNDS and the like in check-settle.luau, set to other counts. */
const settleRounds = (rounds) => Object.entries(rounds).reduce((source, [name, count]) => source.replace(new RegExp(`^local ${name} = \\d+$`, "m"), `local ${name} = ${count}`), settleSource);

/** Has probes/cancel.luau cancel each kind of wait, and says how each ended. */
async function cancelEach(studio, where, args, waits) {
	const problems = [];
	const values = [];
	for (const wait of waits) {
		const ended = await withSink((url) => studio.probe("cancel", { args: { ...args, wait, url }, timeoutSeconds: 40, ...where }));
		if (ended.missing) throw new Error("this plugin build doesn't show its Dispatch; use --prepare's");
		const stopped = /was stopped|couldn't be stopped/.exec(ended.said)?.[0];
		const cleaned = ended.mark === "cleaned up";
		if (!ended.started || !stopped || !cleaned || ended.seconds > CANCELLED_WITHIN_SECONDS) {
			problems.push(`${wait}: ${ended.started ? "" : "never got to its wait, "}said "${ended.said.slice(0, 160)}" ${ms(ended.seconds * 1000)} after the cancel, ${cleaned ? "cleaned up" : `not cleaned up (${ended.mark})`}`);
		} else values.push(`${wait} ${stopped} in ${ms(ended.seconds * 1000)}`);
	}
	return { ok: problems.length === 0, value: [...problems, ...values].join("; ") };
}

const edit = [
	{
		name: "nested-prints",
		proves: "LogService.MessageOut has fired for every print, even ones inside nested task.defer, by the time run_luau answers",
		async run({ studio }) {
			const quick = settleRounds({ ROUNDS: SETTLE_ROUNDS, WAITING_ROUNDS: SETTLE_ROUNDS, TIMED_ROUNDS: SETTLE_ROUNDS })
				.replace(/^local CONTEXTS = .*$/m, 'local CONTEXTS = { "plugin" }');
			const { failure, lost, lines, settleMs } = (await studio.luau(quick, { timeoutSeconds: 60 })).plugin;
			if (failure) throw new Error(failure);
			return { ok: lost === 0 && lines > 0, value: `${lost} of ${lines} lines lost, waiting for them costs ${settleMs} ms` };
		},
	},
	{
		name: "log-bad-byte",
		proves: "a printed byte that isn't UTF-8 reaches the log and doesn't break the message that carries it",
		async run({ studio }) {
			// A line printed by an earlier run too would come back as a reference to that one.
			const mark = `live byte ${Date.now()}`;
			await studio.luau(`print("${mark} [\\255] end")`);
			const reply = await studio.tool("get_logs", { match: mark, count: 5 });
			const line = (reply.text ?? JSON.stringify(reply.data)).split("\n").at(-1);
			return { ok: /live byte \d+ \[.+\] end/.test(line), value: line };
		},
	},
	{
		name: "place-reads",
		proves: "search_scripts gives a small script whole by a word in it, by its name and in the whole place, tart.Find a class of the place's own, a query's rows say whose they are, and get_tree counts what Studio does",
		async run({ studio }) {
			const path = "ServerScriptService.Fixture.Noisy";
			const source = await studio.luau(`return game.${path}.Source`);
			const problems = [];
			for (const args of [{ query: "noisy failed" }, { query: "nothing here|noisy failed" }, { scripts: ["Noisy"] }, {}]) {
				const { text = "" } = await studio.tool("search_scripts", args);
				if (!text.includes(path) || !text.replaceAll("\r", "").includes(source.replaceAll("\r", "").trim())) problems.push(`search_scripts(${JSON.stringify(args)}) said ${text.slice(0, 300)}`);
			}
			const found = await studio.luau(`return { table.find(tart.Find("Script"), game.${path}) ~= nil, #tart.Find("PluginGui") }`);
			if (found[0] !== true || found[1] !== 0) problems.push(`tart.Find gave ${JSON.stringify(found)}`);
			const { data } = await studio.tool("query", { root: path, scope: "self", fields: ["ClassName"] });
			if (!JSON.stringify(data?.rows).includes(path)) problems.push(`the query gave ${JSON.stringify(data)}`);
			const [below, all] = await studio.luau("return { #workspace:GetDescendants(), #tart.Find() }");
			for (const [args, said] of [[{ depth: 1 }, `Workspace +${below}\n`], [{ root: "Workspace", maxNodes: 1 }, `-- ${below} more instances`], [{ maxNodes: 1 }, `-- ${all} more instances`]]) {
				const { text = "" } = await studio.tool("get_tree", args);
				if (!text.includes(said)) problems.push(`get_tree(${JSON.stringify(args)}) lacks "${said.trim()}": ${text.slice(0, 300)}`);
			}
			return { ok: problems.length === 0, value: problems.join("; ") || `get_tree counted ${below} in Workspace and ${all} in the place` };
		},
	},
	{
		name: "studio-services",
		asksStudio: true,
		proves: "every service that holds something in a known place is either the place's or on Query.luau's list of Studio's own",
		async run({ studio, pluginSource }) {
			const source = readFileSync(join(pluginSource, "Lib", "Query.luau"), "utf8");
			const args = { own: luauSet(source, "STUDIO_OWN"), ours: luauSet(source, "PLACE") };
			const { children, invalid, missing, absent } = await studio.probe("services", { args });
			const problems = [
				...(missing.length ? [`not on the list: ${missing.join(", ")}`] : []),
				...(invalid.length ? [`not a service: ${invalid.join(", ")}`] : []),
			];
			const summary = `${args.own.length} listed, ${absent} of them not created, ${children} services in game`;
			return { ok: problems.length === 0, value: [...problems, summary].join("; ") };
		},
	},
	{
		name: "query-descendants",
		asksStudio: true,
		proves: 'QueryDescendants("LuaSourceContainer") matches by inheritance, exactly as an IsA loop does',
		async run({ studio }) {
			const { looped, queried, different, loopMs, queryMs } = await studio.probe("query_descendants");
			return {
				ok: different === 0 && looped > 0,
				value: `${queried} found, ${looped} by loop, ${different} differ; ${queryMs.toFixed(3)} ms against ${loopMs.toFixed(3)} ms`,
			};
		},
	},
	{
		name: "message-context",
		asksStudio: true,
		proves: "MessageOut's third argument carries the context table of a structured log",
		async run({ studio }) {
			const { structured, plain } = await studio.probe("message_context");
			const describe = (heard) => (heard ? `${heard.count} arguments, third is ${heard.kind}` : "never heard");
			return {
				ok: structured?.burrito === "carnitas",
				value: `structured: ${describe(structured)}; print: ${describe(plain)}`,
			};
		},
	},
];

// Asked elsewhere: they need a playtest.
const probeFacts = [...readFileSync(new URL("./probes/facts.luau", import.meta.url), "utf8").matchAll(/^function facts\.(\w+)/gm)].map(([, name]) => name);
const NEEDS_TEST = ["scriptStart", "gameWritesSource", "clientRequest", "streamClients"];
const IN_EDIT = probeFacts.filter((name) => !NEEDS_TEST.includes(name));

edit.push({
	name: "facts-edit",
	asksStudio: true,
	seconds: 2,
	proves: "the engine behaves as the offline stand-ins assume: event and defer order, prints, task.cancel, JSON, BindableFunctions, HTTP size",
	async run({ studio, facts }) {
		const answers = await withSink((url) => studio.probe("facts", { args: { url, only: IN_EDIT }, timeoutSeconds: 30 }));
		return facts.compare(answers, IN_EDIT);
	},
});

const bootOrder = {
	name: "boot-order",
	seconds: ({ starts }) => starts * 5.5,
	proves: "Studio starts the game's scripts before the plugin on both sides of every solo start, so nothing Tart does there can come first, and every stop leaves no link",
	async run({ studio, starts }) {
		const late = { server: [], client: [] };
		let [gameFirst, seen, lied] = [0, 0, 0];
		for (let round = 0; round < starts; round += 1) {
			await studio.start();
			for (const [side, where] of [["server", SERVER], ["client", PLAYER]]) {
				const mark = await studio.probe("boot_order", { ...where, ...IN_PLUGIN_VM });
				if (!mark.plugin) throw new Error("this plugin build doesn't mark when it ran; use --prepare's");
				seen += 1;
				if (mark.sawPlugin === false) gameFirst += 1;
				late[side].push(Math.round((mark.plugin - mark.game) * 1000));
			}
			const { leftOver, gone } = await studio.stop();
			if (leftOver > 0) lied += 1;
			if (gone === undefined) break;
		}
		return {
			ok: seen === starts * 2 && gameFirst === seen && lied === 0,
			value: `game first in ${gameFirst} of ${seen}; the plugin came ${late.server.join(" ")} ms later in the server, ${late.client.join(" ")} in the client; ${lied} stops left a link`,
		};
	},
};

const solo = [
	{
		name: "both-answer",
		proves: "the plugin is loaded into the solo test's server and client, as separate DataModels",
		async run({ studio, startMs }) {
			const [server, client] = await Promise.all([
				studio.probe("where", SERVER),
				studio.probe("where", PLAYER),
			]);
			const links = await studio.links();
			return {
				ok: server.server && !server.client && client.client && !client.server && links === 2,
				value: `up in ${ms(startMs)}, ${links} links, server "${server.name}", client "${client.name}" as ${client.player}`,
			};
		},
	},
	{
		name: "module-state",
		proves: "require returns the module the game is running, not a fresh copy, with vm = game and with no vm named",
		async run({ studio }) {
			const logs = await studio.tool("get_logs", { context: "server", match: "%[fixture%] token" });
			const printed = (logs.text ?? "").match(/token ([\w-]+)/)?.[1];
			const read = await studio.probe("live_state", { context: "server", vm: "game" });
			const byDefault = await studio.probe("live_state", SERVER);
			return {
				ok: printed !== undefined && read.token === printed && byDefault.token === printed && read.advanced > 0,
				value: `read ${read.token}, printed ${printed}; without vm it's ${byDefault.token === printed ? "live too" : "a copy"}`,
			};
		},
	},
	{
		name: "game-is-a-stranger",
		proves: "a game script that grabs whatever Tart adds sees the bridge script and gets nothing from it, and the game's VM can't run code in the edit session",
		async run({ studio }) {
			const values = [];
			let ok = true;
			for (const [side, where] of [["server", SERVER], ["client", PLAYER]]) {
				const { seen, got, above, edit, why } = await studio.probe("snoop", { ...where, vm: "game" });
				const gains = [got, above, edit].filter(Boolean);
				ok &&= seen !== "" && gains.length === 0 && /can't call run_luau/.test(why);
				values.push(`${side}: saw ${seen || "nothing, so it never tried"}, got ${gains.join(", ") || "nothing"}`);
			}
			return { ok, value: values.join("; ") };
		},
	},
	{
		name: "game-errors",
		proves: "a print and an error from the game's first frame are both in the test server's log",
		async run({ studio }) {
			const { text = "" } = await studio.tool("get_logs", { context: "server", match: "noisy" });
			const [printed, failed] = [text.includes("noisy printed"), text.includes("noisy failed")];
			return { ok: printed && failed, value: `print ${printed ? "seen" : "lost"}, error ${failed ? "seen" : "lost"}` };
		},
	},
	{
		name: "captured-arguments",
		proves: "a remote hands a buffer, an Instance, a nil hole and a 500-item table back to a client unchanged",
		async run({ studio }) {
			const { ticket, signature } = await studio.probe("odd_offer", { ...SERVER, ...IN_PLUGIN_VM });
			const { count, expected, changed } = await studio.probe("odd_take", { args: { ticket }, ...PLAYER, ...IN_PLUGIN_VM });
			return {
				ok: count === expected && changed.length === 0,
				value: `${count} of ${expected} arguments (${signature.join(", ")}), ${changed.length ? `changed ${changed.join("; ")}` : "none changed"}`,
			};
		},
	},
	{
		name: "big-string",
		proves: "3 MB fits from the test server",
		async run({ studio }) {
			const startedAt = performance.now();
			const { length, same } = await studio.run(
				`const text = (await studio.run_luau({ code: luau, context: "server" })).data.value;
				return { length: text.length, same: text === "0123456789abcdef".repeat(${BIG_STRING_CHUNKS}) };`,
				`return string.rep("0123456789abcdef", ${BIG_STRING_CHUNKS})`,
			);
			return { ok: same, value: `${(length / 1024 / 1024).toFixed(2)} MB ${same ? "intact" : "changed"} in ${ms(performance.now() - startedAt)}` };
		},
	},
];

const cancelIn = (vm) => ({
	name: `cancel-${vm}-vm`,
	proves: `a cancel ends run_luau in the test server's ${vm} VM during task.wait, RequestAsync and BindableFunction:Invoke, says whether the code stopped, and tart.OnEnd ran`,
	run: ({ studio }) => cancelEach(studio, { ...SERVER, ...IN_PLUGIN_VM }, { vm }, ["wait", "request", "invoke"]),
});

solo.push(
	{
		name: "settle-in-test",
		proves: "run_luau in a test's server and client returns every line its code printed, and in less than two frames",
		async run({ studio, all, rounds = all ? IN_TEST_ROUNDS_ALL : IN_TEST_ROUNDS }) {
			const source = settleRounds({ ROUNDS: rounds, WAITING_ROUNDS: Math.ceil(rounds / 5), TIMED_ROUNDS: Math.min(50, Math.ceil(rounds / 5)) });
			const reports = await studio.luau(source, { timeoutSeconds: 60 });
			const values = [];
			let ok = true;
			for (const [side, where] of [["server", SERVER], ["client", PLAYER]]) {
				const { failure, lost, lines, rounds, missing, callMs } = reports[side];
				if (failure) throw new Error(`${side}: ${failure}`);
				const frame = await studio.probe("frame", { ...where, ...IN_PLUGIN_VM });
				ok &&= lost === 0 && lines > 0 && callMs.median <= frame * MOST_CALL_FRAMES;
				values.push(`${side}: ${lost} of ${lines} lines lost in ${rounds} rounds, a call takes ${callMs.median.toFixed(1)} ms at the median, a frame is ${frame.toFixed(1)} ms${lost ? ` (${missing.slice(0, 3).join(", ")})` : ""}`);
			}
			return { ok, value: values.join("; ") };
		},
	},
	cancelIn("plugin"),
	cancelIn("game"),
	{
		name: "paused",
		proves: "run_luau still answers in both VMs of a DataModel that RunService:Pause() has paused",
		async run({ studio }) {
			const values = [];
			let ok = true;
			for (const [side, where] of [["server", SERVER], ["client", PLAYER]]) {
				const inPlugin = { ...where, ...IN_PLUGIN_VM };
				try {
					if (await studio.probe("pause", { args: { pause: true }, ...inPlugin })) {
						ok = false;
						values.push(`${side}: Pause() left it running, so nothing was tried`);
						continue;
					}
					for (const vm of ["plugin", "game"]) {
						const startedAt = performance.now();
						const problem = await studio.luau("print('paused') return 1", { ...where, vm, timeoutSeconds: 5 }).then(
							(value) => (value === 1 ? undefined : `returned ${value}`),
							(err) => firstLine(err.message),
						);
						ok &&= problem === undefined;
						values.push(`${side}'s ${vm} VM ${problem === undefined ? `answered in ${ms(performance.now() - startedAt)}` : `didn't: ${problem}`}`);
					}
				} finally {
					// One that stays paused would fail everything after it.
					const goesOn = await studio.probe("pause", { args: { pause: false }, ...inPlugin }).catch(() => false);
					if (!goesOn) {
						ok = false;
						values.push(`${side} stayed paused, so the test was ended`);
						await studio.stop();
					}
				}
				if (!studio.mayBeRunning) break;
			}
			return { ok, value: values.join("; ") };
		},
	},
);

/** Takes one picture as an agent would, and saves it. */
async function shoot(run, name, args) {
	return savePicture(run.out, name, await run.studio.raw("return await studio.capture_view(" + JSON.stringify({ ...PLAYER, ...args }) + ");"));
}

/** Measures the fixture's marker colours in one. */
const measured = async (path) => ({ path, ...(await measurePicture(path)) });
const picture = async (...asked) => measured(await shoot(...asked));

const NOT_DRAWING = "Studio isn't drawing (is the display off?)";

/** While Studio draws nothing, which only a picture tells, input goes nowhere and no style is worked out. */
function needsDrawing(check, where = { context: "client" }) {
	return {
		...check,
		async run(run) {
			const result = await check.run(run);
			if (result.ok) return result;
			const seen = await run.studio.tool("capture_view", where).catch((err) => err.message);
			return typeof seen === "string" && seen.includes(NOT_DRAWING) ? { skip: NOT_DRAWING } : result;
		},
	};
}

const lagDrawn = (check) => (check.isDrawn ? needsDrawing(check, {}) : check);

function needsView(check) {
	return {
		...check,
		run: (run) =>
			check.run(run).catch((err) => {
				if (!err.message.includes(NOT_DRAWING)) throw err;
				return { skip: NOT_DRAWING };
			}),
	};
}

const viewState = (run) => run.studio.probe("view_state", { ...PLAYER, ...IN_PLUGIN_VM });
const atRedWall = { cameras: [{ name: "red", pos: [-60, 20, -35], lookAt: [-60, 20, -60], fov: 40 }] };

const screenshots = [
	{
		name: "player-view",
		proves: "a capture with nothing asked is exactly the player's view, HUD included",
		async run(run) {
			// First, as it waits out what a starting test still moves: Studio resizes the view once more a moment after.
			const { width, height } = await viewState(run);
			const shot = await picture(run, "player-view", {});
			if (shot.hud === undefined) return { skip: `saved ${shot.path}; no PowerShell here to measure it` };
			const expected = (240 * 120) / (width * height);
			const sameShape = Math.abs(shot.width / shot.height - width / height) < 0.02;
			return {
				ok: shot.hud > expected * 0.5 && shot.hud < expected * 2 && sameShape,
				value: `HUD block covers ${percent(shot.hud)}, ${percent(expected)} expected; ${shot.width}x${shot.height} of ${width}x${height}: ${shot.path}`,
			};
		},
	},
	{
		name: "custom-camera",
		seconds: 3.5,
		proves: "a posed camera is what gets drawn, with the HUD left out and untouched, and the game's own camera script carries on from where it was",
		async run(run) {
			const before = await viewState(run);
			const posed = await shoot(run, "custom-camera", atRedWall);
			const after = await viewState(run);
			const [shot, next] = await Promise.all([posed, await shoot(run, "after-custom-camera", {})].map(measured));
			if (shot.hud === undefined) return { skip: `saved ${shot.path}; no PowerShell here to measure it` };
			const moved = Math.max(...before.pose.map((value, index) => Math.abs(value - after.pose[index])));
			return {
				ok: shot.red > 0.6 && shot.hud < 0.001 && next.hud > 0.001 && before.hidden.join() === after.hidden.join() && moved < 0.05 && before.lens === after.lens,
				value: `${percent(shot.red)} red wall, ${percent(shot.hud)} HUD, ${percent(next.hud)} HUD in the next player view; the camera moved ${moved.toFixed(4)} studs, ${before.lens} then ${after.lens}: ${shot.path}`,
			};
		},
	},
].map(needsView);

const editView = needsView({
	name: "edit-view",
	proves: "eight cameras and an angle of the edit place come back on two sheets, what couldn't be taken is named, and Studio's camera stays where it was",
	async run(run) {
		const pose = () => run.studio.luau("return tostring(workspace.CurrentCamera.CFrame)");
		const before = await pose();
		const cameras = Array.from({ length: 8 }, (_, index) => ({ ...atRedWall.cameras[0], name: `red ${index + 1}` }));
		const asked = Date.now();
		const { text, images } = await run.studio.raw(
			`return await studio.capture_view(${JSON.stringify({ context: "plugin", cameras: [...cameras, { name: "bad", pos: [1, 2], lookAt: [0, 0, 0] }], angles: ["top", "above"] })});`,
		);
		const took = Date.now() - asked;
		const sheets = [];
		for (const [index, image] of images.entries()) sheets.push(await measured(savePicture(run.out, `edit-view-${index + 1}`, { text, images: [image] })));
		const isNamed = ['camera "bad" not taken', 'no angle "above"'].every((part) => text.includes(part));
		const isRed = sheets.every(({ red }) => red === undefined || red > 0.6);
		return {
			ok: images.length === 2 && isNamed && isRed && before === (await pose()),
			value: `${sheets.map(({ red, width, height, path }) => `${percent(red ?? 0)} red wall, ${width}x${height}: ${path}`).join("; ")} in ${ms(took)}. ${text.split("\n")[0]}`,
		};
	},
});

const editMode = async (studio) => ((await studio.probe("edit_mode")) ? "active" : "not active");
const howLinksArrived = (arrivals) => (!(arrivals.length >= 2) ? "couldn't ask: nobody saw the links arrive" : arrivals.at(-1) - arrivals[0] > 0.02 ? "one at a time" : "together");

const factsSolo = {
	name: "facts-solo",
	asksStudio: true,
	proves: "a solo test behaves as the offline stand-ins assume: links, EditModeActive, when scripts run, and how it ends",
	async run(run) {
		const { studio, facts } = run;
		if (!studio.mayBeRunning) await run.start();
		const marks = [await studio.probe("boot_order", { ...SERVER, ...IN_PLUGIN_VM }), await studio.probe("boot_order", { ...PLAYER, ...IN_PLUGIN_VM })];
		const ask = (only, where) => withSink((url) => studio.probe("facts", { args: { only, url }, timeoutSeconds: 30, ...where }));
		const answers = {
			linkCountSolo: String(await studio.links()),
			linkArrival: howLinksArrived(run.arrivals),
			editModeDuringSolo: await editMode(studio),
			...(await ask(["scriptStart", "streamClients"], { ...SERVER, ...IN_PLUGIN_VM })),
			...(await ask(["clientRequest"], { ...PLAYER, ...IN_PLUGIN_VM })),
			...(await ask(["gameWritesSource"], { context: "server", vm: "game" })),
		};
		const needed = new Set([...NEEDS_TEST, "bootOrder"]);
		// Other plugins' streams come out of the same four, so fewer says nothing about Studio.
		if (Number.parseInt(answers.streamClients, 10) < STREAMS) {
			delete answers.streamClients;
			needed.delete("streamClients");
		}
		if (marks.every((mark) => mark.plugin)) {
			answers.bootOrder = marks.some((mark) => mark.sawPlugin) ? "the plugin can start before the game's scripts" : "the game's scripts start before the plugin";
		}
		const [seconds] = await Promise.all([
			studio.probe("link_loss", { timeoutSeconds: 30 }),
			// The test can be gone before it answers.
			studio.probe("end_test", { ...SERVER, ...IN_PLUGIN_VM }).catch(() => {}),
		]);
		if (seconds >= 0) studio.mayBeRunning = false;
		answers.linkLoss = seconds < 0 ? "never" : seconds < 0.2 ? "at once" : "0.2 s or more after EndTest";
		const { ok, value, skip } = facts.compare(answers, needed);
		const gone = `; links gone ${seconds.toFixed(2)} s after EndTest${"streamClients" in answers ? "" : "; stream limit not compared, as other plugins hold some"}`;
		return skip ? { skip: skip + gone } : { ok, value: value + gone };
	},
};

const stopTruth = {
	name: "stop-is-true",
	proves: "when stop reports success no playtest DataModel is linked to the edit window any more",
	async run({ studio }) {
		if (studio.stops.length === 0 && !studio.mayBeRunning) await studio.start();
		if (studio.mayBeRunning) await studio.stop();
		const { stops } = studio;
		const lied = stops.filter((stop) => stop.leftOver > 0).length;
		const stuck = stops.filter((stop) => stop.gone === undefined).length;
		return {
			ok: lied === 0 && stops.length > 0,
			value: `${stops.length} stops, ${lied} with links left${stuck ? `, ${stuck} never ended` : ""}; answered in ${ms(median(stops.map((stop) => stop.answered)))} (longest ${ms(Math.max(...stops.map((stop) => stop.answered)))})`,
		};
	},
};

/** The processes that the window's DataModels are in: its own, and one for each side of a multiplayer test. None when this machine can't say. */
async function processesOf({ tap }) {
	return process.platform === "win32" ? [...new Set((await processesConnectedTo(tap.port)).values())] : [];
}

const oneProcess = {
	name: "solo-process",
	seconds: 1,
	proves: "Play Solo runs in the window's own process, so it needs no turn among the Studios that start",
	async run(run) {
		const [sockets, processes] = [await run.tap.until(() => run.tap.own().length > 0, 2_000), await processesOf(run)];
		if (processes.length === 0) return { skip: "this machine doesn't say which process a connection belongs to" };
		return { ok: Boolean(sockets) && processes.length === 1, value: `${run.tap.own().length} playtest sockets beside the window's, from ${processes.length} process` };
	},
};

const FIXTURE_MAIN = "ServerScriptService.Fixture.Main";
const fixtureSource = (name) => readFileSync(new URL(`./fixture/server/${name}`, import.meta.url), "utf8");
const PROFILE_SECONDS = 2;

const byTools = [
	{
		name: "profile-counts",
		proves: "breakpoints that never stop count calls and time lines in a running script, inlined functions included, and the script profiler samples its functions",
		async run({ studio }) {
			const source = fixtureSource("Main.server.luau").split("\n");
			const loopOf = (label, header) => {
				const at = source.findIndex((line) => line.includes(header));
				const last = source.findIndex((line, index) => index > at && line.includes("return sum"));
				return { script: FIXTURE_MAIN, fromLine: at + 2, toLine: last, label };
			};
			studio.mayBeRunning = true;
			const { text } = await studio.tool("profile_scripts", {
				observe: { seconds: PROFILE_SECONDS },
				autoSections: [FIXTURE_MAIN],
				sections: [loopOf("inlined loop", "function work("), loopOf("steady loop", "function Jobs.steady(")],
				dump: false,
			});
			const counts = {
				"work calls": /^ {2}(\d+) .* work:\d+/m,
				"steady calls": /^ {2}(\d+) .* Jobs\.steady:\d+/m,
				"inlined loop runs": /inlined loop: (\d+) runs/,
				"steady loop runs": /steady loop: (\d+) runs/,
			};
			const found = Object.entries(counts).map(([name, pattern]) => [name, Number(text.match(pattern)?.[1] ?? 0)]);
			const sampled = /^ {2}[\d.]+ms \([\d.]+\) .*steady/m.test(text);
			// `work` has no samples of its own once it's inlined, and then the reply has to say so.
			const explained = /^ {2}[\d.]+ms \([\d.]+\) .*work/m.test(text) || / work:\d+ \*$/m.test(text);
			// It runs about every 0.1 s.
			const most = PROFILE_SECONDS * 10 + 2;
			return {
				ok: found.every(([, count]) => count >= most / 2 && count <= most) && sampled && explained,
				value: `${found.map(([name, count]) => `${count} ${name}`).join(", ")} in ${PROFILE_SECONDS} s (${most / 2} to ${most} expected), steady ${sampled ? "sampled" : `not sampled: ${text.match(/functions not sampled[^\n]*/)?.[0] ?? "not in the list"}`}, work's time ${explained ? "explained" : "missing without a word"}`,
			};
		},
	},
];

const twoClients = [
	{
		name: "facts-two",
		asksStudio: true,
		proves: "a multiplayer test behaves as the offline stand-ins assume: links and EditModeActive",
		async run({ studio, facts }) {
			return facts.compare({ linkCountTwoClients: String(await studio.links()), editModeDuringTwoClients: await editMode(studio) }, []);
		},
	},
	{
		name: "two-attach",
		proves: "every process of a multiplayer test links to the edit window, and its clients are numbered 1 and 2",
		async run({ studio, startMs }) {
			const [links, { text }] = [await studio.links(), await studio.tool("playtest", { action: "status" })];
			return { ok: links === 3 && /2 client/.test(text), value: `up in ${ms(startMs)}, ${links} links, status "${text}"` };
		},
	},
	needsView({
		name: "two-views",
		proves: "pictures of both clients taken at once each show their own window",
		async run(run) {
			const [one, two] = await Promise.all([picture(run, "client-1", atRedWall), picture(run, "client-2", { player: 2 })]);
			if (one.hud === undefined) return { skip: `saved ${one.path} and ${two.path}; no PowerShell here to measure them` };
			return {
				ok: one.red > 0.6 && one.hud < 0.001 && two.hud > 0.001,
				value: `client 1 posed: ${percent(one.red)} red wall, ${percent(one.hud)} HUD; client 2 as played: ${percent(two.hud)} HUD: ${one.path}, ${two.path}`,
			};
		},
	}),
];

const twoStop = {
	name: "two-stop",
	proves: "ending a multiplayer test closes the server's and both clients' windows",
	async run({ studio, opened }) {
		const left = () => opened.filter(isAlive).length;
		const { answered, leftOver, gone } = await studio.stop();
		const deadline = Date.now() + 10_000;
		while (left() > 0 && Date.now() < deadline) await sleep(100);
		const links = `answered in ${ms(answered)} with ${leftOver} links left${gone === undefined ? " that never went" : ""}`;
		if (leftOver === 0 && opened.length === 0) return { skip: `${links}; this machine doesn't say which processes it opened, so nothing says the windows closed` };
		const still = left();
		return { ok: leftOver === 0 && still === 0, value: `${links}; of the ${opened.length} Studio processes it opened, ${still} still run` };
	},
};

const byHand = [
	{
		name: "hand-started",
		proves: "a test a person starts attaches to its window, and stop ends it",
		async run({ studio, tell, window }) {
			tell(`Press Play (F5) in the window of ${window.file} now. Waiting ${HAND_START_WAIT_MS / 1000} seconds.`);
			const deadline = Date.now() + HAND_START_WAIT_MS;
			let status = "";
			studio.mayBeRunning = true;
			while (!/^Running/.test(status)) {
				if (Date.now() > deadline) return { skip: "nobody pressed Play" };
				await sleep(100);
				status = (await studio.tool("playtest", { action: "status" })).text;
			}
			while (!/1 client/.test(status) && Date.now() < deadline) {
				await sleep(100);
				status = (await studio.tool("playtest", { action: "status" })).text;
			}
			const { answered, leftOver } = await studio.stop();
			return { ok: leftOver === 0 && /1 client/.test(status), value: `found as "${status}", stopped in ${ms(answered)} with ${leftOver} links left` };
		},
	},
];

/** Has a playtest with a changed script start the two-client test, which saves a start of its own. */
async function startBySwap(run) {
	const startedAt = performance.now();
	run.swapped = await swapWith(run.studio, 2).catch((err) => ({ ok: false, value: firstLine(err.message) }));
	const status = async () => (await run.studio.tool("playtest", { action: "status" })).text;
	if (!/^Running/.test(await status())) return run.studio.start({ players: 2 });
	while (!/2 clients/.test(await status()) && performance.now() - startedAt < 90_000) {
		if (!run.swapped.ok && (await run.studio.links()) === 0) throw new Error(`the playtest with a changed script gave up and nothing of its test is linked: ${run.swapped.value}`);
		await sleep(200);
	}
	return performance.now() - startedAt;
}

/** Starts the phase's test while watching its links arrive. */
async function startWith(run, players, start = () => run.studio.start(players > 1 ? { players } : {})) {
	run.start = async () => {
		const watching = run.studio.probe("link_arrival", { args: { links: players + 1 }, timeoutSeconds: 60 }).catch(() => []);
		run.startMs = await start();
		run.arrivals = await watching;
	};
	await run.start();
}

/** The test plugins that these phases need in Studio. */
export function pluginsFor(chosen) {
	const wanted = new Set(["this"]);
	for (const phase of chosen) {
		if (phase.byOriginal) wanted.add("original");
		for (const check of phase.checks) for (const plugin of check.plugins ?? []) wanted.add(plugin);
	}
	return [...wanted];
}

/** `alone`: never two of these at once, as all of Studio has one server.rbxl that multiplayer tests start from, and one saved break mode. */
export const phases = [
	{ name: "edit", opens: "nothing: runs in the open fixture window", checks: [otherTart, ...edit, editView, ...[...styles, reactStory].map((check) => needsDrawing(check, {})), ...editConnections] },
	{
		name: "solo",
		opens: "Play Solo once in the fixture window",
		prepare: (run) => startWith(run, 1),
		checks: [
			oneProcess, ...solo, ...screenshots, ...filmChecks.map(needsView), needsDrawing(touch), needsDrawing(clicks), needsDrawing(input), needsDrawing(play), needsDrawing(timelineEnd), timelineTables, needsDrawing(timelineLimits), ...soloConnections,
			factsSolo,
			leavesNothing("solo-leaves-nothing"),
		],
	},
	{ name: "tools", alone: true, opens: "Play Solo nine times, started by Remotes.Playtest, profile_scripts and playtest", checks: [...toolsEngine, ...byTools, ...variableChecks, ...conditionChecks, ...leakChecks, needsView(filmInRun), ...deviceChecks.map((check) => needsDrawing(check)), stopTruth] },
	{
		name: "two",
		alone: true,
		opens: "one multiplayer test: three extra Studio windows, a server and two clients",
		prepare: async (run) => {
			const before = await processesOf(run);
			await startWith(run, 2, run.wants("swap-two") ? () => startBySwap(run) : undefined);
			await run.tap.until(() => run.tap.own().length === 3, 2_000);
			run.opened = (await processesOf(run)).filter((id) => !before.includes(id));
		},
		checks: [
			swapTwo, ...twoClients, needsView(filmTwo), ...twoConnections, twoStop,
			leavesNothing("two-leaves-nothing"),
		],
	},
	{ name: "lag", opens: "Play Solo four times, each with one slow or healthy game of the check's own", checks: lagChecks.map(lagDrawn) },
	{ name: "errors", opens: "Play Solo twice, once with a script of the check's own that throws", checks: runErrors },
	{ name: "ready", opens: "Play Solo six times, with a game of the check's own that takes a while to build", checks: readyChecks },
	{ name: "lag-rest", opens: "Play Solo twelve times, each with one slow game of the check's own", onRequest: true, checks: otherLagChecks.map(lagDrawn) },
	{ name: "long", opens: "Play Solo once, for over a minute", onRequest: true, prepare: (run) => startWith(run, 1), checks: [timelineLong] },
	{ name: "again", alone: true, opens: "a multiplayer test that is slow to end, and Play Solo meanwhile", onRequest: true, checks: [playAgain] },
	{ name: "server-off", opens: "Play Solo once (four times with --all), losing the server on the way", checks: [serverOff] },
	{ name: "undo", opens: "nothing, but it makes and undoes steps in the fixture window", prepare: ({ studio }) => studio.probe("settled"), checks: undo },
	{ name: "undo-engine", opens: "Play Solo once, and it times and asks what the undo steps stand on", onRequest: true, prepare: ({ studio }) => studio.probe("settled"), checks: undoEngine },
	{ name: "starts", opens: "Play Solo, started and stopped --starts times", onRequest: true, checks: [bootOrder] },
	{ name: "by-hand", opens: "whatever you start: it asks you to press Play", onRequest: true, checks: byHand },
	{ name: "conditions", alone: true, opens: "a multiplayer test: three extra Studio windows", onRequest: true, checks: [conditionsTwo] },
	{ name: "recovery", alone: true, opens: "Play Solo once, and it ends the fixture's Studio in the middle and opens it again", onRequest: true, checks: [recovery] },
	{ name: "open", opens: "a Rojo project four times and a .rbxl three times through tart.open, in a window beside the fixture's", checks: [playsItsFiles, openAndClose, savesAndRecords, syncs] },
	{ name: "turns", alone: true, opens: "a multiplayer test twice, and a window beside the fixture's through tart.open meanwhile", onRequest: true, checks: [oneAtATime] },
	{ name: "killed", opens: "Play Solo eight times through the original's server", onRequest: true, byOriginal: true, checks: [killedServer] },
];
