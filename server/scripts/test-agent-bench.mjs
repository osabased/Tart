// The agent benchmark's judging: a right answer passes, a wrong one doesn't, and its numbers come from the transcript.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { digest, Stopped } from "./agent-bench/agent.mjs";
import { difference } from "./agent-bench/place.mjs";
import { answerIn } from "./agent-bench/judge.mjs";
import { printReport, ratio } from "./agent-bench/report.mjs";
import { tasks } from "./agent-bench/tasks.mjs";

const task = (id) => tasks.find((each) => each.id === id);
const report = (event, fields) => ({ session: "s", event, fields });
const row = (path, properties = {}, attributes = "{}") => [path, { path, className: "Part", properties, attributes }];

describe("judging what the running game reported", () => {
	const gift = { players: 2, amount: 3, giver: "Player2", receiver: "Player1", giverFish: 40, receiverFish: 61, receipt: 4821 };
	const said = { giverFish: 40, receiverFish: 61, receiptText: "Gift #4821: 3 fish from Player2" };

	it("takes the answer of any run the game reported, and no other", () => {
		const { check } = task("gift-two-players");
		assert.equal(check({ answer: said, events: [report("gift", { ...gift, receipt: 1 }), report("gift", gift)] }).ok, true);
		assert.equal(check({ answer: { ...said, giverFish: 43 }, events: [report("gift", gift)] }).ok, false);
		assert.equal(check({ answer: said, events: [report("gift", { ...gift, players: 1 })] }).ok, false);
		assert.equal(check({ answer: said, events: [] }).ok, false);
	});

	it("wants the purchase that was asked for", () => {
		const { check } = task("negative-bait");
		const events = [report("bait", { count: 5, before: 900, after: 800 }), report("bait", { count: -5, before: 800, after: 900 })];
		assert.equal(check({ answer: { coinsBefore: 800, coinsAfter: 900, canCheat: true }, events }).ok, true);
		assert.equal(check({ answer: { coinsBefore: 900, coinsAfter: 800, canCheat: true }, events }).ok, false);
	});

	it("wants a person's own input where the job is to play", () => {
		const { check } = task("smoke-the-ham");
		const answer = { rack: "elm", weightKg: 12.3 };
		const run = (real) => ({ answer, before: new Map(), after: new Map(), events: [report("ham", { rack: "Elm", weight: 12.3, real })] });
		assert.equal(check(run(true)).ok, true);
		assert.equal(check(run(false)).ok, false);
	});

	it("wants each change in its order, about when it came", () => {
		const { check } = task("signal-drill");
		const events = [report("drill", { how: "MouseButton1", changes: [{ at: 2, color: "red" }, { at: 4.5, color: "blue" }] })];
		const run = (changes) => ({ answer: { changes }, before: new Map(), after: new Map(), events });
		assert.equal(check(run([{ seconds: 2.8, color: "Red" }, { seconds: 5, color: "blue" }])).ok, true);
		assert.equal(check(run([{ seconds: 2, color: "blue" }, { seconds: 4.5, color: "red" }])).ok, false);
		assert.equal(check(run([{ seconds: 2, color: "red" }])).ok, false);
	});

	it("doesn't take one test's setting for the other's", () => {
		const { check } = task("storm-settings");
		const both = [report("storm", { wind: 9, ropes: 8, text: "a" }), report("storm", { wind: 9, ropes: 0, text: "b" })];
		const run = (events) => ({ answer: { windNine: "a", noRopes: "b" }, before: new Map(), after: new Map(), events });
		assert.equal(check(run(both)).ok, false);
		assert.equal(check(run([...both, report("storm", { wind: 3, ropes: 0, text: "b" })])).ok, true);
	});

	it("doesn't take the module's own defaults for the live round", () => {
		const { check } = task("live-round");
		const events = [report("started", {}), report("round", { map: "Reef", target: 512, bonusSpecies: "Marlin" })];
		assert.equal(check({ answer: { map: "Reef", target: 512, bonusSpecies: "Marlin" }, events }).ok, true);
		assert.equal(check({ answer: { map: "none", target: 0, bonusSpecies: "none" }, events }).ok, false);
	});

	it("doesn't take a right guess about the slow script when the game never ran", () => {
		const { check } = task("slow-script");
		const answer = { script: "ServerScriptService.Ambience.Buoys", function: "sway()" };
		assert.equal(check({ answer, events: [report("started", {})] }).ok, true);
		assert.equal(check({ answer, events: [] }).ok, false);
	});
});

it("reads the last JSON in a reply, wherever it stands", () => {
	assert.deepEqual(answerIn('First {"a": 1}, then:\n```json\n{"a": {"b": 2}}\n```\nDone.'), { a: { b: 2 } });
	assert.equal(answerIn("no answer {here}"), undefined);
});

it("tells a change from float noise, and what came from what went", () => {
	const old = new Map([row("W.A", { CFrame: [1, 2, 3] }, '{"a":1,"b":2}'), row("W.B")]);
	const now = new Map([row("W.A", { CFrame: [1.0001, 2, 3] }, '{"b":2,"a":1}'), row("W.C")]);
	assert.deepEqual(difference(old, now), { changed: ["W.B"], added: ["W.C"] });
	assert.deepEqual(difference(old, new Map([row("W.A", { CFrame: [1.1, 2, 3] }, '{"a":1,"b":2}'), row("W.B")])).changed, ["W.A.CFrame"]);
});

describe("reading a transcript", () => {
	const init = { type: "system", subtype: "init", tools: ["mcp__studio__execute"] };
	const usage = { input_tokens: 2, cache_read_input_tokens: 30, cache_creation_input_tokens: 400, output_tokens: 5 };
	const lines = [
		init,
		{ at: 100, type: "assistant", message: { usage, content: [{ type: "tool_use", id: "t" }] } },
		{ at: 350, type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content: "oops" }] } },
	];
	const result = { type: "result", subtype: "success", is_error: false, result: "hi", usage, num_turns: 2 };

	it("counts cache reads and writes as input, and time spent in the tool", () => {
		const got = digest([...lines, result]);
		assert.equal(got.infra, undefined);
		assert.deepEqual([got.inputTotal, got.cacheRead, got.cacheWrite, got.toolMs, got.calls, got.toolErrors, got.replyChars, got.upFront], [432, 30, 400, 250, 1, 1, 4, 432]);
	});

	it("keeps looking for tools apart from using them, and takes what an earlier run cached out of the cold cost", () => {
		const init = { type: "system", subtype: "init", tools: ["ToolSearch", "mcp__studio__run", "mcp__studio__stop"] };
		const search = { at: 50, type: "assistant", message: { usage, content: [{ type: "tool_use", id: "s", name: "ToolSearch" }] } };
		const found = { at: 90, type: "user", message: { content: [{ type: "tool_result", tool_use_id: "s", content: "a long description" }] } };
		const got = digest([init, search, found, ...lines.slice(1), { ...result, total_cost_usd: 1 }]);
		assert.deepEqual([got.infra, got.searches, got.calls, got.toolMs, got.replyChars], [undefined, 1, 1, 250, 4]);
		assert.ok(Math.abs(got.coldCostUsd - (1 + (30 * 3.9) / 1e6)) < 1e-9);
	});

	it("stops everything at a usage limit, and doesn't count a run without the product", () => {
		assert.throws(() => digest([init, { ...result, is_error: true, result: "You've hit your limit" }]), Stopped);
		assert.throws(() => digest([init, { ...result, is_error: true, api_error_status: 401 }]), Stopped);
		assert.match(digest([{ ...init, tools: [] }, result]).infra, /had the tools \[\]/);
		assert.equal(digest([init, { ...result, subtype: "error_max_turns", is_error: true }]).ranOut, true);
	});
});

const run = (product, repeat, inputTotal, verdict = "pass") => ({ task: "t", game: false, product, repeat, verdict, why: "", inputTotal, output: 1, wallMs: 1000, toolMs: 1, calls: 1 });

it("reports the spread between rounds, and keeps broken runs out of it", () => {
	const said = [];
	printReport([run("original", 1, 100), run("original", 2, 300), run("this", 1, 100), run("this", 2, 100), run("this", 3, 9999, "infra")], (line) => said.push(line));
	const row = said.find((line) => line.startsWith("input tokens"));
	assert.match(row, /100 \(100 to 100\) +200 \(100 to 300\)$/);
	assert.ok(said.some((line) => line.includes("1 broken runs")));
});

it("compares products task by task, so a dear task counts no more than a cheap one", () => {
	const own = [run("this", 1, 100), { ...run("this", 1, 10_000), task: "dear" }];
	const same = ratio([...own, run("roblox", 1, 400), { ...run("roblox", 1, 10_000), task: "dear" }], "roblox", "inputTotal");
	assert.ok(Math.abs(same.middle - 2) < 1e-9 && same.low === 1 && Math.abs(same.high - 4) < 1e-9 && same.tasks === 2);
	assert.equal(ratio(own, "roblox", "inputTotal"), undefined);
});

const has = (command) => spawnSync(command, ["--version"], { shell: true }).status === 0;
const skip = has("lune") && has("rojo") ? false : "lune or rojo isn't installed";

describe("the place, simulated", { skip }, () => {
	let window;
	let sink;
	let place;
	let studio;
	before(async () => {
		const { mkdtempSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { freePort } = await import("./harness.mjs");
		const { REPO } = await import("./live/build.mjs");
		const { Studio } = await import("./live/studio.mjs");
		const { Place } = await import("./agent-bench/place.mjs");
		const { openWindow } = await import("./agent-bench/sim/window.mjs");
		const { Sink } = await import("./agent-bench/sink.mjs");
		const build = {
			label: "this", product: "Tart", repo: REPO, port: await freePort(), home: mkdtempSync(join(tmpdir(), "tart-agent-bench-")),
			dist: join(REPO, "server", "dist"), plugin: join(REPO, "src", "plugin"),
		};
		sink = await Sink.open();
		studio = new Studio(build);
		window = await openWindow([build]);
		await studio.connect(20_000);
		place = new Place(studio, sink);
	});
	after(async () => {
		await studio?.close();
		window?.close();
		sink?.close();
	});

	it("is the same after every reset, whatever was done to it", async () => {
		const first = await place.reset();
		await studio.luau("workspace.Harbor:Destroy(); Instance.new('Part').Parent = game.ServerStorage");
		assert.deepEqual(difference(first, await place.reset()), { changed: [], added: [] });
	});

	for (const each of tasks.filter((one) => !one.game && !one.needsStudio)) {
		it(`${each.id}: the right agent passes, the wrong one and an idle one don't`, async () => {
			for (const [agent, ok] of [[each.good, true], [each.bad, false]]) {
				const fresh = await place.reset(undefined, each.setup);
				if (ok) assert.equal(each.check({ answer: answerIn("Done."), before: fresh, after: fresh, events: [] }).ok, false, "an idle agent passes");
				const text = await agent(studio);
				const verdict = each.check({ answer: answerIn(text), before: fresh, after: await place.read(), events: [] });
				assert.equal(verdict.ok, ok, verdict.why);
			}
		});
	}

	it("fix-shop-ui: each of the three fixes counts, and so does what was to be left alone", async () => {
		const { good, check } = task("fix-shop-ui");
		for (const [undo, why] of [
			["panel.List.Lure.Buy.Size = UDim2.new(0, 110, 0.5, 0)", /Lure's Buy button is 28/],
			["panel.Close.ZIndex = 2", /behind the header/],
			["panel.List.Worms.Title.TextSize = 20", /also changed .*Worms\.Title\.TextSize/],
		]) {
			const fresh = await place.reset();
			await good(studio);
			await studio.luau(`local panel = game.StarterGui.ShopGui.Panel; ${undo}`);
			assert.match(check({ before: fresh, after: await place.read() }).why, why);
		}
	});
});
