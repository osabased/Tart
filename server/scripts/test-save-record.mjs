// Saving to a file, recording video and the full frame rate, which Tart has Studio's own MCP server do.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const { isWindows, js, records, withStudio } = await import("./fake-studio.mjs");
const { connectPlugin, until } = await import("./harness.mjs");
const { studioServer } = await import("../dist/studio/studio-server.js");
const { recorder } = await import("../dist/studio/recording.js");
const { config } = await import("../dist/config.js");

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-studio-server.mjs");
const shop = { id: "shop", name: "Shop.rbxl", mode: "Edit" };

/** `answers` is what Studio's server says from then on. */
async function withServer(t) {
	const box = await withStudio(t);
	const script = join(box.folder, "server.json");
	Object.assign(studioServer, { command: process.execPath, args: [FAKE, script], settings: box.folder, listedWithinMs: 300, lookEveryMs: 5 });
	const answers = (next) => writeFileSync(script, JSON.stringify({ studios: [[shop]], ...next }));
	const asked = () => (existsSync(`${script}.asked`) ? readFileSync(`${script}.asked`, "utf8").trim().split("\n") : []);
	return { ...box, answers, asked };
}

describe("tart.save", { skip: !isWindows }, () => {
	test("writes the window's file, which is then no other file to the next open", async (t) => {
		const { fake, place, run, answers, asked } = await withServer(t);
		const file = place("Shop.rbxl");
		// The server doesn't know its windows at first.
		answers({ studios: [[], [{ ...shop, name: null }], [shop]], save: { status: "Saved", filePath: file, writes: "saved" } });
		assert.match(await run(`await tart.open(${js(file)}); return tart.save()`), /saved .*Shop\.rbxl$/);
		assert.equal(readFileSync(file, "utf8"), "saved");
		await until(() => asked().includes("ended"), "the server to end");
		assert.deepEqual(asked(), ["save_place shop ", "ended"]);
		assert.match(await run(`await tart.open(${js(file)})`), /open already/);
		assert.deepEqual([fake.opens.length, fake.updates], [1, []]);

		answers({ save: { status: "NotNeeded", filePath: file } });
		assert.match(await run("return tart.save()"), /up to date already/);
		answers({ save: { status: "Busy", message: "A playtest is running." } });
		assert.match(await run("return tart.save()"), /not saved: A playtest is running\./);
	});

	test("leaves alone what isn't surely the window's own file", async (t) => {
		const { fake, folder, place, run, answers, asked, service } = await withServer(t);
		const file = place("Shop.rbxl");
		answers({ save: { status: "Saved", filePath: file, writes: "saved" } });
		await run(`await tart.open(${js(file)})`);
		writeFileSync(file, "somebody's");
		assert.match(await run("return tart.save()"), /was changed since it was opened here/);
		assert.equal(readFileSync(file, "utf8"), "somebody's");
		writeFileSync(file, "place");

		answers({ studios: [[shop, { ...shop, id: "other" }]] });
		assert.match(await run("return tart.save()"), /lists 2 windows with Shop/);
		answers({ studios: [[shop, { id: "silent", name: null, mode: "Edit" }]] });
		assert.match(await run("return tart.save()"), /another Studio window doesn't answer/);
		answers({ studios: [[]] });
		assert.match(await run("return tart.save()"), /Enable Studio as MCP server/);

		const online = await fake.plug(fake.run(place("Online.rbxl")), "123456");
		const [handle] = JSON.parse(await run("return (await tart.places()).filter((name) => name.startsWith('123456'))"));
		assert.ok(online);
		assert.match(await run(`return tart.place(${js(handle)}).save()`), /is on Roblox/);

		const built = JSON.parse((await service.call("open", { file: join(folder, "Built.rbxl"), built: place("Built.new.rbxl"), project: join(folder, "Built.project.json") })).content[0].text);
		assert.match(await run(`return tart.place(${js(built.handle)}).save()`), /is a build of .*Built\.project\.json/);
		assert.ok(!asked().some((line) => line.startsWith("save_place")));
		assert.equal(records().length, 2);
	});
});

/** As little of an .mp4 as says how long it plays. */
function film(seconds) {
	const box = (name, content) => Buffer.concat([Buffer.from([0, 0, 0, 8 + content.length]), Buffer.from(name), content]);
	const header = Buffer.alloc(100);
	header.writeUInt32BE(1000, 12);
	header.writeUInt32BE(Math.round(seconds * 1000), 16);
	return Buffer.concat([box("ftyp", Buffer.from("mp42")), box("mdat", Buffer.from("film")), box("moov", box("mvhd", header))]);
}

/** A window whose playtests start and end as Studio's do. `atStop` has what Studio's server had been asked when each game was told to end. */
async function withPlays(t) {
	const box = await withServer(t);
	const actions = [];
	const atStop = [];
	/** What happens in the window during a call, by the tool's name. */
	const during = {};
	let test;
	const end = async () => {
		for (const peer of test.peers) await peer.close();
		await window.request("test/ended", { id: test.id, reason: "stopped" });
	};
	/** As the plugin does it for a call: one with several players has a Studio for each side. Gives what `test/await` said. */
	const launch = async (call, players = 1) => {
		const { id } = (await window.request("test/start", { players }, call)).result;
		const joined = window.request("test/await", { test: id, clients: players }, call);
		const onCall = ({ name, arguments: { action } }) => void (name === "peer" && action === "stop" && (atStop.push(box.asked()), setTimeout(end, 5)));
		test = { id, peers: [await window.playtest({ role: "server", alsoClient: players === 1, test: id, onCall })] };
		for (let player = 1; players > 1 && player <= players; player++) test.peers.push(await window.playtest({ role: "client", player, test: id }));
		return (await joined).result;
	};
	const onCall = async ({ id: call, name, arguments: { action, ...others } }) => {
		if (name !== "playtest") return void (await during[name]?.((players) => launch(call, players)));
		actions.push(action);
		assert.equal(others.record, undefined, "Studio's plugin doesn't know it");
		if (action === "start") {
			await launch(call);
			return { content: [{ type: "text", text: "started" }], structuredContent: { open: true, players: 1 } };
		}
		await window.request("test/stop", { test: test.id }, call);
		return { content: [{ type: "text", text: "stopped" }] };
	};
	const window = await connectPlugin(box.box, { placeName: "Shop.rbxl", placeId: "Shop.rbxl", onCall });
	const answers = (seconds, { bytes = film(seconds ?? 0), ...next } = {}) => {
		const files = { video: join(box.folder, "wob.mp4"), manifest: join(box.folder, "manifest.json") };
		writeFileSync(files.video, bytes);
		writeFileSync(files.manifest, JSON.stringify({ video: { duration_seconds: seconds } }));
		box.answers({ ...(seconds && { video: files }), ...next });
	};
	return { ...box, answers, actions, atStop, during, byHand: () => end() };
}

describe("a playtest with record", () => {
	const RUN = 'await tart.playtest({ action: "run", record: true })';
	const START = 'await tart.playtest({ action: "start", record: true })';
	const STOP = 'await tart.playtest({ action: "stop" })';

	test("gives its video, collected before the game ends, and says when Studio cut it short or it is lost", async (t) => {
		const { run, answers, actions, atStop } = await withPlays(t);
		answers(5.095);
		const { path, seconds } = JSON.parse(await run(`return (${RUN}).data.video`));
		assert.deepEqual([readFileSync(path), seconds, actions], [film(5.095), 5.1, ["start", "stop"]]);
		assert.deepEqual(atStop.map((asked) => asked.slice(0, 2)), [["video_capture shop true", "video_capture shop false"]]);

		answers(30.015);
		assert.match(await run(`${RUN}; return 1`), /^1\n\nplaytest: Studio records 30 s at most/);
		answers();
		assert.match(await run(`${RUN}; return 1`), /playtest: the recording is lost: Client datamodel/);
		await run('await tart.playtest({ action: "start" })');
		assert.doesNotMatch(await run(`return ${STOP}`), /video|recording/);
	});

	test("says how long the file plays, not what Studio counted, and that one that doesn't play is lost", async (t) => {
		const { run, answers } = await withPlays(t);
		answers(8.047, { bytes: film(1.18) });
		assert.match(await run(`return (${RUN}).data.video.seconds`), /^1\.2\n\nplaytest: the video stops after 1\.2 s of the 8 s/);
		answers(8.047, { bytes: Buffer.from("film") });
		assert.match(await run(`${RUN}; return 1`), /the recording is lost: Studio's file can't be played/);
	});

	test("is stopped again when it can't be recorded, and never started for several players", async (t) => {
		const { run, answers, actions } = await withPlays(t);
		assert.match(await run('return tart.playtest({ action: "run", record: true, players: 2 })'), /one player, so nothing was started/);
		assert.deepEqual(actions, []);
		answers(0, { refuses: "MCP video recording already started" });
		assert.match(await run(`return ${RUN}`), /it isn't recorded: MCP video recording already started/);
		assert.deepEqual(actions, ["start", "stop"]);
	});

	test("keeps its video when Studio ended the recording first, and the next reply gives it, whoever ended the game", async (t) => {
		const { run, answers, asked, byHand } = await withPlays(t);
		t.after(((ms) => () => (recorder.collectAfterMs = ms))(recorder.collectAfterMs));
		recorder.collectAfterMs = 10;
		answers(30);
		await run(START);
		await until(() => asked().includes("ended"), "the video to be collected");
		await byHand();
		assert.match(await run('return (await tart.playtest({ action: "start" })).data.video.seconds'), /^30/);
		assert.doesNotMatch(await run(`return ${STOP}`), /video/);
	});
});

describe("the full frame rate of a window without the focus", () => {
	const PROFILE = "await tart.profile_scripts({}); return 1";
	async function withRate(t) {
		t.after(() => (config.fullRate = false));
		config.fullRate = true;
		return withPlays(t);
	}

	test("is there before frames are timed, asked for once a playtest, and never by what times none", async (t) => {
		const { run, answers, asked, during } = await withRate(t);
		answers();
		const START = 'await tart.playtest({ action: "start" })';
		const STOP = 'await tart.playtest({ action: "stop" })';
		const timeline = (server) => `await tart.run_timeline(${js({ events: [{ at: 0, server }] })}); return 1`;
		await run(`${START}; await tart.run_luau({ code: "return 1", context: "server" }); ${STOP}; ${timeline("return 1")}`);
		assert.deepEqual(asked(), []);

		const counts = [];
		const count = () => void counts.push(asked().filter((line) => line.startsWith("get_studio_state")).length);
		during.profile_scripts = count;
		during.run_timeline = async (launch) => {
			assert.equal((await launch()).connected, true);
			count();
		};
		assert.equal(await run(timeline("tart.Profile.Observe({})")), "1");
		await run(`${STOP}; ${START}`);
		assert.match(await run(PROFILE), /full frame rate.* until this playtest ends/);
		assert.equal(await run(PROFILE), "1");
		await run(`${STOP}; ${START}`);
		await run(PROFILE);
		assert.deepEqual(counts, [1, 2, 2, 3]);
	});

	test("is there on every side of a playtest with several players, each a Studio that may be listed late", async (t) => {
		const { run, answers, asked, during } = await withRate(t);
		const side = (id) => ({ id, name: null });
		const all = [shop, side("server"), side("one"), side("two")];
		answers(0, { studios: [[shop], [shop, side("server")], all] });
		let before;
		during.profile_scripts = async (launch) => {
			await launch(2);
			before = asked();
		};
		const STOP = 'await tart.playtest({ action: "stop" })';
		assert.equal(await run(PROFILE), "1");
		for (const { id } of all.slice(1)) assert.ok(before.some((line) => line.startsWith(`get_studio_state ${id} `)), id);

		await run(STOP);
		answers(0, { studios: [all.slice(0, 3)] });
		assert.match(await run(PROFILE), /quarter of its frame rate.*lists 2 of the playtest's 3 windows/);
	});

	test("is said to be missing when Studio's server isn't on, which isn't looked into at every call", async (t) => {
		const { run, answers } = await withRate(t);
		await run('await tart.playtest({ action: "start" })');
		answers(0, { studios: [[]] });
		assert.match(await run(PROFILE), /quarter of its frame rate.*Enable Studio as MCP server/);
		studioServer.command = "gone";
		assert.match(await run(PROFILE), /Enable Studio as MCP server/);
	});

	test("isn't waited for when Studio's settings have its server off for every account", async (t) => {
		const { run, answers, asked, folder } = await withRate(t);
		answers();
		studioServer.settings = mkdtempSync(join(folder, "settings-"));
		const choose = (account, settings) => writeFileSync(join(studioServer.settings, `${account}.json`), JSON.stringify(settings));
		await run('await tart.playtest({ action: "start" })');
		choose(1, { "mcp-server": { enabled: false } });
		choose(2, {});
		assert.match(await run(PROFILE), /server is off\. .*Enable Studio as MCP server/);
		assert.deepEqual(asked(), []);
		choose(2, { "mcp-server": { enabled: true } });
		assert.match(await run(PROFILE), /until this playtest ends/);
		assert.ok(asked().length > 0);
	});
});
