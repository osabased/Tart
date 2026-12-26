// The plugin's real playtest code, in simulated Studio windows, against the real bridge.
import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { root, simulate, skip } from "./simulate.mjs";

const { MARKS, attached, openStudio } = await import("./sim-window.mjs");
const { config } = await import("../dist/config.js");
const { CARRY, peerFrame, readPeerFrame, say } = await import("../dist/bridge/peer-frames.js");
const { PLAYTEST, ownerAndSession, textOf, until, wait } = await import("./harness.mjs");
const { nextCallId } = await import("../dist/bridge/calls.js");
const { RequestLimits } = await import("../dist/limits.js");
const { runPlaytestOnce } = await import("../dist/playtest-run.js");
const { queryCode } = await import("../dist/query.js");

/** What follows an error whose variables nobody asked for. */
const HINT = process.platform === "win32" ? "\nplaytest's variables: true shows its variables" : "";

const openLinks = async (call, at = 0) => Number((await call(at, "hands", { press: "count links" })).text);
/** Each test is its own Studio and server, and most of its time is spent waiting. */
const together = { skip, concurrency: 12 };

const server = (code, at = 0) => ({ at, context: "server", code });
const client = (code, player = 1, at = 0) => ({ at, context: "client", player, code });

test("the plugin and the server write and read the same peer frames", { skip }, () => {
	const payload = '{"text":"two\\nlines"}\n';
	const url = "ws://127.0.0.1:1/playtest/x";
	const frames = [say.gone, say.moved, say.socket(url), payload].map((body) => peerFrame(12, body)).concat(payload);
	const { stdout, stderr } = spawnSync("lune", ["run", "tests/sim/PeerFrames", JSON.stringify({ test: PLAYTEST, payload, frames })], { cwd: root, encoding: "utf8" });
	assert.equal(stderr, "");
	const { written, read } = JSON.parse(stdout);
	const { carry, ...relayed } = written;
	assert.equal(carry, CARRY);
	assert.deepEqual(Object.fromEntries(Object.entries(relayed).map(([name, frame]) => {
		const { number, kind, test, player, body } = readPeerFrame(frame);
		return [name, kind === "payload" ? [number, kind, String(body)] : kind === "ready" ? [number, kind, test, player] : [number, kind]];
	})), {
		opened: [1, "opened"], gone: [1, "gone"], moved: [1, "moved"], stay: [1, "stay"],
		server: [1, "ready", PLAYTEST, undefined], client: [12, "ready", PLAYTEST, 3], payload: [1, "payload", payload],
	});
	assert.deepEqual(read, [
		{ number: 12, body: say.gone }, { number: 12, body: say.moved }, { number: 12, body: say.socket(url), url }, { number: 12, body: payload }, { body: "" },
	]);
});

test("the Luau of a query finds what it asks for", { skip }, () => {
	const queries = {
		place: { class: "BasePart" },
		root: { root: "Workspace.Map" },
		none: { root: "Workspace.Map.Lamp", scope: "children", class: ["Part", "Sky"] },
		excluded: { root: "Workspace", exclude: ["Workspace.Map.Lamp"], count: true },
		twice: { roots: ["Workspace.Map", "Workspace", "Lighting"], count: true },
		self: { roots: ["Lighting", "Lighting"], scope: "self", fields: ["Name", "Nmae"] },
		name: { root: "Workspace", name: "Lamp" },
		tag: { class: "PointLight", tag: "Lit", fields: ["attributes", "tags"] },
		plain: { name: "Lamp", fields: ["attributes", "tags"] },
	};
	const codes = Object.fromEntries(Object.entries(queries).map(([name, args]) => [name, queryCode(args)]));
	const { stdout, stderr } = spawnSync("lune", ["run", "tests/sim/Queries", JSON.stringify(codes)], { cwd: root, encoding: "utf8" });
	assert.equal(stderr, "");
	const answers = JSON.parse(stdout);
	const paths = ({ rows }) => rows.map(({ path }) => path.replace("Workspace.Map.", "")).sort();
	assert.deepEqual([answers.place.total, paths(answers.place)], [2, ["Floor", "Lamp"]], "Studio's own services with the place's");
	assert.deepEqual([answers.root.total, paths(answers.root)], [3, ["Floor", "Lamp", "Lamp.Glow"]]);
	assert.equal(answers.none.total, 0);
	assert.deepEqual(answers.excluded, { total: 2, counts: { Folder: 1, Part: 1 } });
	assert.deepEqual(answers.twice, { total: 5, counts: { Folder: 1, Part: 2, PointLight: 1, Sky: 1 } });
	assert.deepEqual(answers.self, { total: 1, rows: [{ path: "Lighting", Name: "Lighting" }], noValue: ["Nmae"] });
	assert.deepEqual([answers.name.total, paths(answers.name)], [1, ["Lamp"]]);
	assert.deepEqual(answers.tag, { total: 1, rows: [{ path: "Workspace.Map.Lamp.Glow", attributes: { Watts: 9 }, tags: ["Lit"] }] });
	assert.deepEqual(answers.plain, { total: 1, rows: [{ path: "Workspace.Map.Lamp" }], noValue: ["attributes", "tags"] });
});

describe("simulated Studios", { concurrency: 3 }, () => {
	for (const sockets of [true, false]) {
		describe(sockets ? "with a socket for each DataModel" : "when Studio refuses them a socket", together, () => {
			it("the reply that ends a playtest says what its game threw, and only that", async (t) => {
				const { call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }], { sockets });
				const logs = (context, entries, says) => call(0, "logs", { context, entries, says });
				const stack = (path) => [["info", "Stack Begin"], ["info", `Script '${path}', Line 9`], ["info", "Stack End"]];
				const stop = () => call(0, "playtest", { action: "stop" });

				await call(0, "playtest", { action: "start" });
				await logs("server", [["print", "hello"], ["error", "Failed to load sound"], ["error", "user_Other.rbxmx.Main:3: noise"],
					["error", "oops"], ...stack("cloud_12.Main")]);
				assert.deepEqual(await stop(), { text: "Playtest stopped. Studio is back in Edit mode.", isError: false });

				await call(0, "playtest", { action: "start" });
				await logs("client", [["error", "Players.P.PlayerScripts.Hud:4: late"]]);
				await logs("server", [["error", "ServerScriptService.Shop:12: boom"], ...stack("ServerScriptService.Shop"), ["error", "ServerScriptService.Shop:12: boom"],
					["error", "bare"], ...stack("ServerScriptService.Bare"), ["error", "ServerScriptService.Seen:1: seen"], ["error", "ServerScriptService.Seen:1: seen"]], "[error] ServerScriptService.Seen:1: seen");
				const { text, isError } = await stop();
				const [stopped, ...lines] = text.split("\n");
				assert.deepEqual([stopped, isError], ["Playtest stopped. Studio is back in Edit mode.", false]);
				assert.ok(text.endsWith(HINT), text);
				assert.match(lines.join("\n").replace(HINT.slice(1), "").trimEnd(), /^game errors: (3 on the server, 1 on client 1; first: ServerScriptService\.Shop:12: boom|1 on client 1, 3 on the server; first: Players\.P\.PlayerScripts\.Hud:4: late)$/);

				await call(0, "playtest", { action: "start" });
				// A DataModel's clock starts seconds after its first scripts, so its own first error looks older than it is.
				await logs("server", [["error", "bare", 60], ...stack("ServerScriptService.Bare")]);
				await wait(150);
				assert.match((await call(0, "playtest", { action: "status" })).text.replace(HINT, ""), /clients?\.\ngame errors: 1 on the server: bare \(at ServerScriptService\.Bare:9\)$/);
				await stop();
			});

			it("a playtest keeps its identity and age across a lost edit connection", async (t) => {
				const { registry, sessions, call, dropEdit } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }], { sockets });
				await call(0, "playtest", { action: "start", players: 2 });
				const { id } = sessions[0].test;
					let window = sessions[0];
				for (const drop of [() => dropEdit(), () => window.closeSocket()]) {
					const gone = window;
					drop();
					await until(() => ![undefined, gone].includes(registry.get(gone.sessionId)), "the window to return");
					window = registry.get(gone.sessionId);
					await until(() => attached(window) === 3, "its playtest to return");
					assert.equal(window.test.id, id);
				}
				assert.match(window.test.describe(), /^[5-9]s old, 2 clients$/);
				const tool = registry.list().find((entry) => entry.tool.name === "playtest");
				assert.equal((await tool.session.call("playtest", { action: "stop" })).isError, undefined);
				assert.equal(window.test.live, false);
			});

			it("a timeline shares ctx across every context", async (t) => {
				const { call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }], { sockets });
				await call(0, "playtest", { action: "start", players: 2 });
				const run = await call(0, "run_timeline", {
					duration: 0.5,
					events: [
						server("ctx.asked = 6 ctx.got = ctx:Await('hit', 3)"),
						server("for i = 1, 60 do ctx:Note('line ' .. i) end"),
						client("local asked = ctx:Await('asked', 3) task.wait(0.2) ctx.hit = asked + 1", 2),
					],
					assertion: "return ctx.got == 7",
				});
				assert.match(run.text, /^PASS -- assertion passed\nctx:/);
				assert.match(run.text, /ctx:\n  asked = 6\n  got = 7\n  hit = 7\nnotes and output:\n  \[server\] line 1\n/);
				assert.doesNotMatch(run.text, /writes/);

				const add = (who) => `local log = ctx:Await('log', 3) task.wait(0.3) for i = 1, 3 do table.insert(log, '${who}' .. i) ctx.state.${who} = i ctx.state.last = '${who}' task.wait(0.03) end`;
				const both = await call(0, "run_timeline", { events: [server("ctx.state = {} ctx.log = { 'start' }"), client(add("one")), client(add("two"), 2)] });
				assert.deepEqual([...both.data.ctx.log].sort(), ["one1", "one2", "one3", "start", "two1", "two2", "two3"], both.text);
				assert.deepEqual([both.data.ctx.state.one, both.data.ctx.state.two], [3, 3]);
				assert.match(both.text, /changed ctx\.state\.last at the same time: "(one|two)" was kept, and client [12]'s "(one|two)" is lost/);

				const cut = await call(0, "run_timeline", { duration: 0, events: [server("task.wait(1)")] });
				assert.match(cut.text, /1 event\(s\) still running at the end/);

				// Without duration it ends a second after the last event of any context, so the others still hear what came of it.
				const whole = await call(0, "run_timeline", {
					events: [server("game:GetService('RunService')"), client("task.wait(1.5) ctx.late = 5 return 'late'"),
						{ ...client("ctx.saw = ctx:Await('late', 4) task.delay(0.5, function() ctx.trailing = true end) return true", 2), label: "watcher" }],
					assertion: "return ctx.late",
				});
				assert.match(whole.text, /^DONE -- assertion returned 5, which is neither true nor false\nreturned:\n  client 1 at 0s = "late"\n  watcher = true\nctx:/);
				assert.equal(whole.isError, false);
				assert.deepEqual([whole.data.value, whole.data.passed, whole.data.returned, whole.data.ctx], [5, undefined, { "client 1 at 0s": "late", watcher: true }, { late: 5, saw: 5, trailing: true }]);

				const started = Date.now();
				const broken = await call(0, "run_timeline", { events: [server("return +"), client("return")] });
				assert.match(broken.text, /^FAIL -- server failed\nran in the playtest that was open already \(\d+s old, 2 clients\)/);
				assert.ok(Date.now() - started < 10_000, "a context that never ran was waited for");

				const short = await call(0, "run_timeline", { events: [client("return", 3)] });
				assert.match(short.text, /this playtest has no client 3; open: client 1, 2/);
				assert.equal(short.isError, true);
			});
		});
	}

	describe("either way", together, () => {
		it("a playtest attaches to the window that started it, whichever connected last", async (t) => {
			const { sessions, call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }, { name: "b.rbxl", placeId: 0 }]);
			const [first, second] = await Promise.all([
				call(0, "playtest", { action: "start" }),
				call(1, "playtest", { action: "start", players: 2 }),
			]);
			assert.match(first.text, /^Playtest started\. Server and 1 client\(s\) are connected\.$/);
			assert.match(second.text, /^Playtest started\. Server and 2 client\(s\) are connected\.$/);
			assert.deepEqual(sessions.map(attached), [2, 3]);
			assert.notEqual(sessions[0].placeId, sessions[1].placeId);
		});

		it("a start Studio refuses fails at once", async (t) => {
			const { call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "hands", { press: "refuse" });
			const start = await call(0, "playtest", { action: "start", players: 2 });
			assert.match(start.text, /couldn't start the playtest: .*a test is already running/);
			assert.equal(start.isError, true);
		});

		it("a timeline starts and stops its own multiplayer test, and a failure keeps the write log", async (t) => {
			const { sessions, call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			const run = await call(0, "run_timeline", {
				duration: 0.5,
				events: [server("ctx.a = 1 ctx.a = 2 error('boom')"), client("ctx.b = ctx:Await('a')", 2, 0.1)],
			});
			assert.match(run.text, /^FAIL -- server failed\nctx:/);
			assert.match(run.text, /writes: \+0\.00s server a x2, \+\d\.\d\ds client 2 b/);
			assert.match(run.text, /\[server\] event at 0s failed: .*boom/);
			assert.equal(attached(sessions[0]), 0);
		});

		it("a solo test a person started and stopped leaves nothing behind", async (t) => {
			const { sessions, call } = await openStudio(t, [{ name: "Place1", placeId: 0 }]);
			await call(0, "hands", { press: "play" });
			await until(() => attached(sessions[0]) === 2, "the test to attach");
			const { test } = sessions[0];
			await call(0, "hands", { press: "stop" });
			await until(() => !test.live, "its links to go");
			assert.equal((await call(0, "playtest", { action: "status" })).text, "No playtest is attached to this window.");
			assert.equal((await call(0, "playtest", { action: "start" })).isError, false);
		});

		it("hand-started tests join the window that linked them, even with one place open twice", async (t) => {
			const { sessions, call } = await openStudio(t, [{ name: "One", placeId: 77 }, { name: "Two", placeId: 77 }]);
			await call(0, "hands", { press: "play" });
			await until(() => attached(sessions[0]) === 2, "the solo test to attach");
			await call(1, "hands", { press: "multiplayer", players: 3 });
			await until(() => attached(sessions[1]) === 4, "the multiplayer test to attach");
			assert.equal(attached(sessions[0]), 2);
			const { test } = sessions[1];
			await call(1, "hands", { press: "stop" });
			await call(1, "hands", { press: "multiplayer", players: 1 });
			// The first one's own DataModels go one by one meanwhile, so a count alone would mean either.
			await until(() => sessions[1].test !== test && sessions[1].peers.server && attached(sessions[1]) === 2, "the next test to replace it");
		});

		it("a test started while the last one is closing is whole, whenever its links go and however slowly it starts", async (t) => {
			const names = [0, 0.09].flatMap((serverLoads) => [0.02, 0.05, 0.08, 0.11, 0.16].map((from) => ({ name: `after ${from}, loads ${serverLoads}`, from, serverLoads })));
			const { sessions, call } = await openStudio(t, names.map(({ name }) => ({ name, placeId: 0 })));
			const wrong = [];
			await Promise.all(names.map(async ({ name, from, serverLoads }, at) => {
				for (const [first, last] of [[from, from], [from, from + 0.1], [from + 0.1, from], [from, from + 0.2]]) {
					await call(at, "hands", { press: "play" });
					await until(() => attached(sessions[at]) === 2, "the first test to attach");
					const { test } = sessions[at];
					await call(at, "hands", { press: "stop", lost: { first, last }, serverLoads });
					await call(at, "hands", { press: "play" });
					const players = () => String(sessions[at].test.clients.map(({ player }) => player));
					const isWhole = () => !test.live && !sessions[at].test.closing && sessions[at].test.server && sessions[at].test.links.size === 2 && players() === "1";
					await until(async () => isWhole() && (await openLinks(call, at)) === 2, "", 1_500).catch(() => {});
					const next = sessions[at].test;
					if (!isWhole()) {
						wrong.push(`${name}, links lost from ${first} to ${last}: ${next === test ? "the old test, " : ""}${next.describe()}, ${next.server ? "with" : "without"} its server, clients ${players()}`);
					}
					await call(at, "hands", { press: "stop", lost: { first: 0, last: 0 } });
					await until(() => !next.live, "its end");
				}
			}));
			assert.deepEqual(wrong, []);
		});

		it("with a person's playtest open beside Tart's, a call stays with the one it is about", async (t) => {
			const { sessions, call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			const { tests } = sessions[0];
			const timeline = call(0, "run_timeline", { players: 2, duration: 30, events: [server("task.wait(30)")] });
			await until(() => tests.started && attached(sessions[0]) === 3, "the timeline's own");
			const { started: ours } = tests;
			await call(0, "hands", { press: "multiplayer", players: 1 });
			await until(() => tests.live.some((test) => test !== ours && test.server && test.clients.length === 1), "the person's");
			const theirs = tests.live.find((test) => test !== ours);
			assert.match((await call(0, "playtest", { action: "status" })).text, /2 clients; 1 other playtest still open/);

			const nested = await theirs.server.call("run_luau", { code: 'local _, said = tart.Tool("reply", { context = "client", player = 2 }) return said' });
			assert.match(JSON.stringify(nested), /this playtest has no client 2; open: client 1/);
			await ours.server.call("peer", { action: "stop" }).catch(() => {});
			assert.equal((await timeline).isError, true);
			assert.equal(ours.live, false);
			assert.ok(theirs.live && !theirs.closing, "ending its own playtest ended the person's");
			assert.match((await call(0, "playtest", { action: "status" })).text, /1 client, started outside Tart\.$/);
		});

		it("a timeline's event that restarts the playtest reaches the new one", async (t) => {
			const { sessions, call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start" });
			const { test: first } = sessions[0];
			const code = `for _, action in { "stop", "start" } do tart.Tool("playtest", { action = action }) end
				local _, said = tart.Tool("reply", { context = "client" })
				ctx.said = said`;
			const run = await call(0, "run_timeline", { duration: 4, events: [{ at: 0, context: "plugin", code }, server("return")], assertion: "return ctx.said == 'player 1'" });
			assert.match(run.text, /said = "?player 1/);
			assert.equal(first.live, false);
			assert.ok(sessions[0].test.live && sessions[0].test !== first);
		});

		for (const [tool, args] of [["playtest", { action: "start", players: 2 }], ["run_timeline", { events: [server("return")], keepOpen: true }]]) {
			it(`a playtest that ${tool} starts waits until its game has built its world`, async (t) => {
				const { call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
				await call(0, "hands", { press: "build", seconds: 2.5 });
				const { text, isError } = await call(0, tool, args);
				assert.equal(isError, false, text);
				assert.ok(Number(/^Ready ([\d.]+)s after connecting\.$/m.exec(text)?.[1]) >= 2.5, text);
				assert.doesNotMatch((await call(0, "run_timeline", { events: [server("return")] })).text, /Ready/, "one that is running isn't waited for again");
				await call(0, "playtest", { action: "stop" });
				assert.doesNotMatch((await call(0, "playtest", { action: "start", ready: false })).text, /Ready/);
			});
		}

		it("a project's own file says when its side can be played", async (t) => {
			const { call, service, sessions, registry } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "hands", { press: "build", seconds: 30 });
			const late = "local marks = game:GetService('RunService') marks:SetAttribute('Polls', (marks:GetAttribute('Polls') or 0) + 1) return marks:GetAttribute('Polls') > 60";
			const { text } = await call(0, "playtest", { action: "start", players: 2 }, { server: late, client: "return true" });
			assert.match(text, /^Ready [\d.]+s after connecting, by \.tart\/ready\.server\.luau and \.tart\/ready\.client\.luau\.$/m);
			await call(0, "playtest", { action: "stop" });

			const broken = { client: "error('no such door')", server: "return true" };
			const failed = await call(0, "playtest", { action: "start" }, broken);
			assert.equal(failed.isError, true);
			assert.match(failed.text, /^the playtest started, but client 1 isn't ready [\d.]+s after connecting, by \.tart\/ready\.client\.luau: .*no such door.*If "a" isn't the game this file is for, pass ready: false\. It stays open/s);
			assert.match((await call(0, "playtest", { action: "status" })).text, /^Running/);
			assert.equal((await call(0, "run_timeline", { events: [server("return")] }, broken)).isError, false, "only the call that started it is told");
			await call(0, "playtest", { action: "stop" });

			const { exposedName } = registry.list().find(({ session, tool }) => session === sessions[0] && tool.name === "playtest");
			const asking = { call: (name, args, onProgress, limits) => service.call(name, args, onProgress, limits, { id: nextCallId(), again: false, ready: broken }) };
			const run = await runPlaytestOnce(asking, exposedName, { action: "run", server: "return 1" });
			assert.equal(run.isError, true);
			assert.match(textOf(run), /no such door[\s\S]*Playtest stopped/);
			assert.match((await call(0, "run_timeline", { events: [server("return")] }, broken)).text, /the playtest started, but client 1 isn't ready/);
			assert.match((await call(0, "playtest", { action: "status" })).text, /No playtest/);
		});

		it("a call cancelled while the game gets ready ends the check and the playtest", async (t) => {
			const { call, sessions } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			const caller = new AbortController();
			const limits = new RequestLimits(caller.signal);
			const starting = call(0, "playtest", { action: "start" }, { server: "return false, 'doors shut'" }, limits);
			await until(() => sessions[0].peers.server?.hasPendingCalls, "the check to run");
			const { server: peer } = sessions[0].peers;
			caller.abort();
			assert.match((await starting).text, /cancelled/);
			await until(() => !sessions[0].test.live, "the playtest to end");
			assert.equal(peer.hasPendingCalls, false);
		});

		it("each DataModel has a socket of its own, and Studio's numbers", async (t) => {
			const { bridge, sessions, call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start", players: 8 });
			assert.equal(attached(sessions[0]), 9);
			await until(() => bridge.clients.size === 10, "their sockets");
			// Studio linked player 8 first, and client 1 is player 1 all the same.
			const players = [1, 2, 3, 4, 5, 6, 7, 8];
			const replies = await Promise.all(players.map((player) => call(0, "reply", { context: "client", player })));
			assert.deepEqual(replies.map((reply) => reply.text), players.map((player) => `player ${player}`));
			assert.equal((await call(0, "reply", { context: "client", player: "Player2" })).text, "player 2");
			assert.match((await call(0, "reply", { context: "client", player: "Nobody" })).text, /no player here is called "Nobody"; client 1 is Player1, client 2 is Player2,/);
		});

		it("a test is over when its last link is lost, not before", async (t) => {
			const { sessions, call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start", players: 2 });
			assert.equal(await openLinks(call), 3);
			assert.match((await call(0, "playtest", { action: "status" })).text, /^Running: \d+s old, 2 clients\.$/);
			assert.match((await call(0, "playtest", { action: "stop" })).text, /^Playtest stopped/);
			assert.equal(await openLinks(call), 0);
			assert.equal(attached(sessions[0]), 0);

			// One a person ends is asked about while its links are still going.
			await call(0, "playtest", { action: "start", players: 2 });
			await call(0, "hands", { press: "stop" });
			await sessions[0].test.until(() => sessions[0].test.closing, 5_000);
			assert.equal((await call(0, "playtest", { action: "status" })).text, "No playtest is attached to this window.");
			assert.equal(await openLinks(call), 0);
		});

		it("a player who leaves takes their calls with them at once, and nobody else's", async (t) => {
			const { registry, service, dropEdit, sessions, call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start", players: 3 });
			const slow = (player) => call(0, "reply", { context: "client", player, wait: 1 });
			let isOver = false;
			const leaving = slow(2);
			const staying = slow(3).finally(() => (isOver = true));
			await wait(200);
			await call(0, "hands", { press: "leave", player: 2 });
			const lost = await leaving;
			assert.equal(lost.isError, true);
			assert.equal(isOver, false, "it waited as long as the one who stayed");
			assert.equal((await staying).text, "player 3");
			assert.equal(attached(sessions[0]), 3);
			assert.equal((await call(0, "reply", { context: "client", player: 3 })).text, "player 3");
			assert.equal((await call(0, "reply", { context: "client", player: 2 })).text, "client 2 left this playtest; open: client 1, 3");
			// The window tells its next connection who is who.
			dropEdit();
			await until(() => registry.get(sessions[0].sessionId) !== sessions[0], "the drop");
			await until(() => registry.get(sessions[0].sessionId), "the window");
			const name = registry.list().find(({ tool }) => tool.name === "reply").exposedName;
			const after = await Promise.all([3, 2, undefined].map((player) => service.call(name, { context: "client", player })));
			assert.deepEqual(after.map(({ content }) => content[0].text), ["player 3", "client 2 left this playtest; open: client 1, 3", "player 1"]);
		});

		it("a reply over 4 MB arrives whole, and a DataModel that hangs holds up nobody", async (t) => {
			const { call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start", players: 2 });
			await call(0, "hands", { press: "freeze", player: 2 });
			let answered = false;
			call(0, "reply", { context: "client", player: 2 }).then(() => (answered = true), () => {});
			const [big, small] = await Promise.all([
				call(0, "reply", { context: "server", bytes: 9_000_000 }),
				call(0, "reply", { context: "client", player: 1 }),
			]);
			assert.ok(big.text === "é".repeat(4_500_000), `${big.text.length} characters: ${big.text.slice(0, 200)}`);
			assert.equal(small.text, "player 1");
			assert.equal(answered, false);
		});

		it("a list of 5,000 items reaches an agent's script whole", async (t) => {
			const { execute } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			const reply = await execute({
				luau: "local list = table.create(5000) for index = 1, 5000 do list[index] = index end return list",
				code: "const list = (await tart.run_luau({ code: luau })).data.value; return `${list.length} items, sum ${list.reduce((total, item) => total + item, 0)}`;",
			});
			assert.equal(textOf(reply), "5000 items, sum 12502500");
		});

		it("an agent that gives up ends the code it left running, and the tool that code waits for in another DataModel", async (t) => {
			const { execute, call, luau } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start" });
			const both = (code) => Promise.all(["server", "client"].map((context) => luau(code, { context })));
			const untilBoth = (wanted) => until(async () => (await both('return marks:GetAttribute("Said")')).every((said) => said === wanted), wanted);
			const waits = `${MARKS} tart.OnEnd(function() say("cleaned up") end) say("waiting") repeat task.wait() until marks:GetAttribute("Go") say("went on")`;
			const nested = `tart.Tool("run_luau", { context = "client", timeoutSeconds = 20, code = [[${waits}]] })`;
			const caller = new AbortController();
			const code = 'await tart.run_luau({ code: luau, context: "server", timeoutSeconds: 20 });';
			const given = [waits, nested].map((luau) => execute({ code, luau }, caller.signal));
			await untilBoth("waiting;");
			caller.abort();
			await untilBoth("waiting;cleaned up;");
			// Cleaned up isn't stopped: code that still ran would go on now.
			const after = await both('marks:SetAttribute("Go", true) task.wait(0.05) return marks:GetAttribute("Said")');
			assert.deepEqual(after, ["waiting;cleaned up;", "waiting;cleaned up;"]);
			await Promise.allSettled(given);
		});

		it("a DataModel whose own socket drops goes on over its link, with the calls it was running", async (t) => {
			const { bridge, sessions, call, luau, own } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start", players: 2 });
			const counted = luau('say("ran") repeat task.wait() until marks:GetAttribute("Go") return "done"');
			const answers = [0, 1, 2].map((player) => call(0, "reply", { context: player ? "client" : "server", player, wait: 0.5 }));
			await until(() => [...sessions[0].test.links].filter((link) => link.isCarried).length === 3, "their moves");
			await wait(200);
			const dropped = Promise.all([...own().values()].map((socket) => once(socket, "close")));
			for (const socket of own().values()) socket.terminate();
			answers.push(call(0, "reply", { context: "server" }));
			await dropped;
			// Nothing has said hello over a link yet, and the playtest is still there.
			answers.push(call(0, "reply", { context: "client", player: 2 }));
			assert.deepEqual((await Promise.all(answers)).map(({ text }) => text), ["player 0", "player 1", "player 2", "player 0", "player 2"]);
			await luau('marks:SetAttribute("Go", true)');
			assert.deepEqual([await counted, await luau('return marks:GetAttribute("Said")')], ["done", "ran;"]);
			assert.equal(attached(sessions[0]), 3);
			assert.deepEqual([bridge.clients.size, own().size], [1, 3]);
			assert.match((await call(0, "playtest", { action: "stop" })).text, /^Playtest stopped/);
		});

		it("an address for a socket works once, and one nobody was given never does", async (t) => {
			const { sessions, call, own } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start" });
			await until(() => own().size === 2, "their sockets");
			for (const path of [...own().keys(), "/playtest/guessed"]) {
				const socket = new WebSocket(`ws://127.0.0.1:${sessions[0].links.port}${path}`);
				const outcome = await Promise.race([once(socket, "error"), once(socket, "open")]);
				socket.terminate();
				assert.match(String(outcome[0]?.message), /Unexpected server response: 401/);
			}
			assert.equal(attached(sessions[0]), 2);
		});

		it("a test a person started comes back with the window, and so do the calls it was running", async (t) => {
			const { registry, sessions, call, dropEdit } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "hands", { press: "multiplayer", players: 2 });
			await until(() => attached(sessions[0]) === 3, "the test to attach");
			const { sessionId, peers } = sessions[0];
			// One finishes while nothing is connected, one after it is again.
			const asked = [[peers.server, 0.5], [peers.clients[0], 0.5], [peers.clients[1], 1.2], [sessions[0], 0.5]];
			const answers = asked.map(([session, wait]) => session.call("reply", { wait }).then((reply) => reply.content[0].text, String));
			await wait(400);
			dropEdit();
			const back = () => (registry.get(sessionId) === sessions[0] ? undefined : registry.get(sessionId));
			await until(() => back() && attached(back()) === 3, "it to come back");
			const window = back();
			assert.match((await window.call("playtest", { action: "status" })).content[0].text, /2 clients, started outside Tart/);
			assert.deepEqual(await Promise.all(answers), ["player 0", "player 1", "player 2", "player 0"]);
			assert.equal((await window.peers.clients[0].call("reply", {})).content[0].text, "player 1");
			assert.equal((await window.call("playtest", { action: "stop" })).isError, undefined);
			assert.equal(window.test.live, false);
		});

		it("a bridge killed during a call to a playtest gives one run and its answer, through the one the agent's server starts instead", async (t) => {
			const { box, owner, session } = await ownerAndSession(t);
			let askedAgain = false;
			const close = simulate({ port: String(box.port), token: readFileSync(join(box.home, "token"), "utf8").trim(), patience: 20, windows: [{ name: "a.rbxl", placeId: 0 }] }, ({ event }) => (askedAgain ||= event === "asked again"));
			t.after(close);
			const luau = async (code) => textOf(await session.execute({ luau: `${MARKS} ${code}`, code: 'return (await tart.run_luau({ code: luau, context: "server", timeoutSeconds: 20 })).data.value;' }));
			// Under load it starts later than a call waits for it.
			await until(async () => textOf(await session.execute({ code: "return tart.places()" })) !== "[]", "the window to connect");
			assert.match(textOf(await session.execute({ code: 'return tart.playtest({ action: "start" });' })), /"open":true.*"ready":\{"seconds":/);
			const said = 'return marks:GetAttribute("Said")';
			const running = luau('say("ran") repeat task.wait() until marks:GetAttribute("Go") return "done"');
			await until(async () => (await luau(said)) === "ran;", "it to run");
			await owner.stop();
			// One that ended before the next bridge asked after it could never have run twice.
			await until(() => askedAgain, "the next bridge to ask after it");
			await luau('marks:SetAttribute("Go", true)');
			assert.deepEqual([await running, await luau(said)], ["done", "ran;"]);
		});

		it("a call made while a window comes back goes to the player it names, and isn't told there is no playtest", async (t) => {
			const { registry, service, sessions, call, dropEdit } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "hands", { press: "multiplayer", players: 3 });
			await until(() => attached(sessions[0]) === 4, "the test to attach");
			const [{ sessionId }] = sessions;
			await call(0, "hands", { press: "stall", player: 1, seconds: 0.6 });
			dropEdit();
			await until(() => registry.get(sessionId) !== sessions[0], "the drop");
			await until(() => registry.get(sessionId), "the window");
			const asked = [];
			for (let round = 0; round < 15; round++) {
				for (const [player, context] of ["server", "client", "client", "client"].entries()) {
					asked.push(service.call("reply", { context, player }).then((reply) => [reply.content[0].text, `player ${player}`]));
				}
				await wait(5);
			}
			const answers = await Promise.all(asked);
			assert.deepEqual(answers.map(([got]) => got), answers.map(([, wanted]) => wanted));
		});

		it("an error on either side of a test is read when asked for and never holds it", async (t) => {
			const { sessions, call } = await openStudio(t, [{ name: "TartLiveFixture.rbxl", placeId: 0 }]);
			const hands = async (press, args) => (await call(0, "hands", { press, ...args })).text;
			assert.doesNotMatch((await call(0, "playtest", { action: "start", variables: true })).text, /No variables/);
			for (const player of [undefined, 1]) {
				assert.deepEqual(JSON.parse(await hands("throw", { player })), { isHeld: false, stops: 1, locals: "locals: hp = 7" });
			}
			await hands("stop");
			await until(() => attached(sessions[0]) === 0, "its end");

			// Nobody listens in a test the person starts, so nothing of ours may be left for it.
			await hands("multiplayer", { players: 1 });
			await until(() => attached(sessions[0]) === 2, "their test");
			assert.equal(await hands("break mode"), "Never");
			assert.equal(JSON.parse(await hands("throw", { player: 1 })).stops, 0);
			await call(0, "playtest", { action: "stop" });

			assert.match((await call(0, "playtest", { action: "start", players: 2, variables: true })).text, /are connected\.\nNo variables: only tests with one player can show them\.$/m);
			assert.equal(await hands("break mode"), "Never");
		});

		it("a breakpoint the person set holds a test Tart started", async (t) => {
			const { call } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
			await call(0, "playtest", { action: "start", variables: true });
			assert.equal(JSON.parse((await call(0, "hands", { press: "breakpoint", player: 1 })).text).isHeld, true);
			assert.equal((await call(0, "hands", { press: "break mode" })).text, "Never");
		});
	});
});

test("a dropped window is waited for until its plugin has dialled twice", () => {
	const source = readFileSync(join(root, "src/plugin/Bridge/init.luau"), "utf8");
	const seconds = (name) => Number(new RegExp(`^local ${name} = (\\d+)$`, "m").exec(source)[1]);
	const first = seconds("BACKOFF_START");
	assert.ok(first + Math.min(first * 2, seconds("BACKOFF_MAX")) < config.returnMs / 1000);
});
