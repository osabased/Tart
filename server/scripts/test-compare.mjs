// The comparison without Studio: a made-up Roblox server stands in, to see which windows get touched and what gets counted.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { stdioClient } from "./harness.mjs";
import { FIXTURE } from "./live/build.mjs";
import { AGAIN, JOBS, measure, measureAll, printJobs, worsened } from "./live/jobs.mjs";
import { Roblox, bytes } from "./live/products.mjs";
import { Refused } from "./live/studio.mjs";

const LISTING_MS = 60;
AGAIN.ms = 5;

/** Answers in the shapes the real one did on 2026-12-24. `moved` lets the fixture's id change after that many calls into it. */
function fakeRoblox(windows, { says = `${FIXTURE}.rbxl`, moved = Infinity, listingMs = 0 } = {}) {
	const touched = [];
	let source = "";
	let playing = false;
	let refusals = 0;
	const answers = {
		list_roblox_studios: async () => {
			if (listingMs) await delay(listingMs);
			return JSON.stringify({ studios: windows.map((each) => (touched.length >= moved ? { ...each, id: "moved" } : each)) });
		},
		execute_luau: ({ code, datamodel_type }) => {
			if (datamodel_type !== "Edit") {
				if (!playing || ++refusals < 3) throw new Error(`${datamodel_type} is not available`);
				return `${datamodel_type.toLowerCase()} Player1`;
			}
			if (code === "return game.Name") return says;
			if (code.includes("s.Source=")) return "local TartLivePrice = 25";
			if (code.includes("BasePart")) return code.includes("JSONEncode") ? "Red Green Blue Baseplate 20" : "table: 0x1";
			return "7";
		},
		search_game_tree: () => "Red Green Blue Baseplate",
		script_grep: ({ query }) => (query.includes("TartLivePrice") ? (source = "local TartLivePrice = 10") : "Main: math.sqrt"),
		multi_edit: ({ edits: [{ old_string, new_string }] }) => (source = source.replace(old_string, new_string)),
		script_read: () => source,
		start_stop_play: ({ is_start }) => ((playing = is_start), (refusals = 0), "ok"),
		list_roblox_skills: () => "skills",
		get_best_practices: () => "practices",
	};
	const roblox = new Roblox({
		request: async (_, { name, arguments: args }) => {
			if (args.studio_id) touched.push([name, args.studio_id]);
			try {
				return { content: [{ type: "text", text: await answers[name](args) }] };
			} catch (err) {
				return { content: [{ type: "text", text: err.message }], isError: true };
			}
		},
	}, { lookEveryMs: 10 });
	return { roblox, touched };
}

const window = (id, name) => ({ id, name, file: name, mode: "Edit", persistedToCloud: false });
const ours = window("ours", `${FIXTURE}.rbxl`);
const other = window("other", "Somebody's Game");
const keeper = () => {
	const did = [];
	return {
		did,
		luau: async (source) => did.push(source),
		start: async () => did.push("start"),
		untilGone: async () => 5,
		cleanUp: async () => did.push("cleaned up") && { clean: true, detail: "" },
	};
};
const jobsOfRoblox = JOBS.filter((job) => job.ways.roblox);

test("only the fixture's window is touched, whatever else is open", async () => {
	const { roblox, touched } = fakeRoblox([{ id: "gone", name: null, responsive: false }, other, ours]);
	await assert.rejects(roblox.luau("return 1"), Refused);
	await roblox.connect(1_000);
	const kept = keeper();
	const results = await measure([roblox], jobsOfRoblox, kept, () => 2);
	const row = (name) => results[name].roblox;
	for (const name of Object.keys(results)) assert.equal(row(name).samples.length, 2, `${name}: ${row(name).cannot ?? row(name).problems}`);
	const { calls, sent, received } = row("round trip").samples[0];
	assert.equal(calls, 1);
	assert.equal(sent, bytes({ name: "execute_luau", arguments: { code: "return 3+4", datamodel_type: "Edit", studio_id: "ours" } }));
	assert.equal(received, 1);
	assert.equal(row("find, change, verify: tools").samples[0].calls, 3);
	assert.equal(row("playtest: server, client, stop").samples[0].calls, 6, "two reads that came too early count too");
	assert.equal(row("read parts, own Luau").way, 2);
	assert.ok(kept.did.some((source) => source.includes("TartLivePrice = 10")));
	await assert.rejects(roblox.call("close_place", {}), Refused);
	await assert.rejects(roblox.call("execute_luau", { code: "", studio_id: "other" }), Refused);
	assert.deepEqual([...new Set(touched.map(([, id]) => id))], ["ours"]);
});

for (const [name, windows, says, most] of [
	["no window is the fixture's", [other], undefined, 0],
	["one is only called something like it", [other, window("ours", `${FIXTURE} of Somebody`)], undefined, 0],
	["two are", [ours, window("ours2", `${FIXTURE}.rbxl`)], undefined, 0],
	["it is listed as the fixture but isn't", [ours], "Somebody's Game", 1],
]) {
	test(`it refuses when ${name}`, async () => {
		const { roblox, touched } = fakeRoblox(windows, { says });
		await assert.rejects(roblox.connect(100), Refused);
		await assert.rejects(roblox.luau("return 1"), Refused);
		assert.equal(touched.length, most);
	});
}

test("it stops in the middle of a job once the window is another", async () => {
	for (const [name, sent] of [
		["find, change, verify: tools", ["script_grep"]],
		["playtest: server, client, stop", ["start_stop_play"]],
	]) {
		const { roblox, touched } = fakeRoblox([ours], { moved: 2 });
		await roblox.connect(1_000);
		await assert.rejects(measure([roblox], JOBS.filter((job) => job.name === name), keeper(), () => 1), Refused);
		await assert.rejects(roblox.luau("return 1"), Refused);
		assert.deepEqual(touched.slice(1).map(([tool]) => tool), sent);
	}
});

test("looking the window up again takes none of the measured time", async () => {
	const { roblox } = fakeRoblox([ours], { listingMs: LISTING_MS });
	await roblox.connect(1_000);
	const results = await measure([roblox], JOBS.filter(({ name }) => name === "find, change, verify: tools"), keeper(), () => 1);
	const [{ ms, paused }] = results["find, change, verify: tools"].roblox.samples;
	assert.ok(paused >= 3 * (LISTING_MS - 5), `${paused} ms`);
	assert.ok(ms < LISTING_MS, `${ms} ms`);
});

/** Stands in for a CodeMode, whose own way to Studio the live runner's tests cover. */
const codeMode = (label, call) => ({ kind: "code", label, global: label, guard: async () => {}, luau: async () => true, start: async () => 1, stop: async () => ({}), call });

test("a wrong answer isn't scored, and one that stops answering doesn't hold up the other", async () => {
	let calls = 0;
	const products = [codeMode("tart", async () => "right"), codeMode("gizmo", async () => { if (++calls > 2) throw new Error("no answer"); return "right"; })];
	const job = { name: "job", right: (text) => text === "right", ways: { code: [(call) => call("execute", {})] } };
	const { job: rows } = await measure(products, [job], keeper(), () => 10);
	assert.equal(rows.tart.samples.length, 10);
	assert.equal(rows.gizmo.samples.length, 1);
	assert.equal(calls, 5);
	const { job: wrong } = await measure([products[0]], [{ ...job, right: () => false }], keeper(), () => 2);
	assert.match(wrong.tart.cannot, /no right answer/);
	assert.equal(wrong.tart.samples.length, 0);
});

test("every job has a turn, and the shared playtest is ended even when it goes wrong", async () => {
	const kept = keeper();
	const right = async (_, { luau, code }) => (luau?.server ? "server Player1 client Player1" : `${luau}${code} 7 Red Green Blue Baseplate 20 Main math.sqrt TartLivePrice = 25`);
	const results = await measureAll([codeMode("tart", right)], kept, () => 1, () => {});
	assert.deepEqual(Object.keys(results).sort(), JOBS.map(({ name }) => name).sort());
	for (const { name, ways } of JOBS) if (ways.code) assert.equal(results[name].tart.samples.length, 1, name);
	assert.ok(kept.did.indexOf("start") < kept.did.indexOf("cleaned up"));

	const broken = keeper();
	const refusing = codeMode("tart", async (_, { code }) => { if (code?.includes('"server"')) throw new Refused("another window"); return right(_, { code }); });
	await assert.rejects(measureAll([refusing], broken, () => 1, () => {}), /another window/);
	assert.equal(broken.did.at(-1), "cleaned up");
});

test("what got slower or longer is marked, and what only wobbled isn't", () => {
	assert.deepEqual(worsened({ p50: 20, p95: 30 }, { p50: 21, p95: 32 }), []);
	assert.deepEqual(worsened({ p50: 20, p95: 60 }, { p50: 30, p95: 60 }), ["p50 +50%"]);
	assert.deepEqual(worsened({ p50: 20, p95: 30 }, { p50: 20, p95: 60 }), ["p95 +100%"]);
	assert.deepEqual(worsened({ p50: 1, p95: 2, received: 40 }, { p50: 1.9, p95: 4, received: 55 }), []);
	assert.deepEqual(worsened({ p50: 5, received: 400 }, { p50: 5, received: 800 }), ["received +100%"]);
	const lines = [];
	const row = (ms) => ({ samples: ms ? [{ ms, calls: 1, sent: 1, received: 1 }] : [], problems: ms ? [] : ["no answer"] });
	printJobs({ slower: { tart: row(20), gizmo: row(10) }, broken: { tart: row(), gizmo: row(10) }, same: { tart: row(10), gizmo: row(10) } }, (line) => lines.push(line), "tart", "gizmo");
	const text = lines.join("\n");
	assert.match(text, /^slower +tart .*WORSE than gizmo: p50 \+100%$/m);
	assert.match(text, /^broken +tart .*no answer; WORSE than gizmo: now fails$/m);
	assert.match(text, /2 of 3 worse than gizmo: slower; broken/);
});

test("a server behind a shell ends when its input does, and says how it ended", async () => {
	const client = stdioClient(process.execPath, ["-e", "console.log(); process.stdin.on('end', () => process.exit(7)).resume()"], { endsWithInput: true });
	const waiting = assert.rejects(client.request("tools/list"), /exited \(7\)/);
	await client.stop();
	await waiting;
	const missing = stdioClient("no-such-program", []);
	await assert.rejects(missing.request("tools/list"));
	await missing.stop();
});
