import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test, type TestContext } from "node:test";

process.env.TART_HOME = mkdtempSync(join(tmpdir(), "tart-assets-home-"));
const { runAssets, syncAssets } = await import("./assets.js");
const { encodeJpeg } = await import("./jpeg.js");
const { encodePng, pictureSize, Surface } = await import("./image.js");

const KEY = "the-secret-key";
const UPLOADS = join(process.env.TART_HOME, "uploads");
const OUTPUT = "src/Assets/Shared/assets.luau";
const LOCK = "tart.assets.lock.json";
const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

beforeEach(() => {
	process.env.ROBLOX_API_KEY = KEY;
	delete process.env.ROBLOX_GROUP_ID;
	rmSync(UPLOADS, { recursive: true, force: true });
});

function game(files: Record<string, string | Buffer> = {}, settings: object | null = { creator: { userId: 7 } }) {
	const folder = mkdtempSync(join(tmpdir(), "tart-assets-"));
	const write = (name: string, text: string | Buffer) => {
		mkdirSync(join(folder, name, ".."), { recursive: true });
		writeFileSync(join(folder, name), text);
	};
	for (const [name, text] of Object.entries(files)) write(name, text);
	if (settings) write("tart.assets.json", JSON.stringify(settings));
	const waits: number[] = [];
	const said: string[] = [];
	return {
		folder,
		write,
		waits,
		said,
		read: (name: string) => readFileSync(join(folder, name), "utf8"),
		has: (name: string) => existsSync(join(folder, name)),
		remove: (name: string) => rmSync(join(folder, name), { recursive: true }),
		lock: () => JSON.parse(readFileSync(join(folder, LOCK), "utf8")).assets as Record<string, { sha256: string; id: number }>,
		sync: () => syncAssets(folder, { say: (line) => said.push(line), sleep: async (ms) => waits.push(ms) }),
		check: () => syncAssets(folder, { check: true }),
		[Symbol.dispose]: () => rmSync(folder, { recursive: true, force: true }),
	};
}

interface Sent {
	assetType: string;
	displayName: string;
	creationContext: { creator: object; expectedPrice?: number };
	mimeType: string;
	fileName: string;
	text: string;
}

/** Stands in for Open Cloud. `answer` can take over what a create or a poll gets, by the display name or the operation. */
function roblox(t: TestContext, answer: (name: string, tries: number) => Response | undefined | void = () => {}) {
	const sent: Sent[] = [];
	const polled: string[] = [];
	const tries = new Map<string, number>();
	let made = 100;
	const take = (name: string) => {
		tries.set(name, (tries.get(name) ?? 0) + 1);
		return answer(name, tries.get(name)!);
	};
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		assert.equal((init.headers as Record<string, string>)["x-api-key"], KEY);
		if (init.method !== "POST") {
			const path = url.replace("https://apis.roblox.com/assets/v1/", "");
			polled.push(path);
			return take(path) ?? Response.json({ path, done: true, response: { assetId: path.split("/")[1] } });
		}
		assert.equal(url, "https://apis.roblox.com/assets/v1/assets");
		const form = init.body as FormData;
		const file = form.get("fileContent") as File;
		const request = JSON.parse(form.get("request") as string);
		sent.push({ ...request, mimeType: file.type, fileName: file.name, text: await file.text() });
		return take(request.displayName) ?? Response.json({ path: `operations/${++made}` });
	});
	return { sent, polled, names: () => sent.map(({ displayName }) => displayName) };
}

test("a first sync uploads every file and writes the lock and the module, and a second one asks Roblox nothing", async (t) => {
	using made = game({ "assets/ui/coin.png": "coin", "assets/ui/close-button.jpg": "close", "assets/ui/end.bmp": "end", "assets/hit.MP3": "hit", "assets/.DS_Store": "", "assets/.cache/x.txt": "" });
	const { sent } = roblox(t);
	assert.deepEqual(await made.sync(), []);

	assert.deepEqual(sent[2], { assetType: "Image", displayName: "coin", description: "Uploaded with Tart", creationContext: { creator: { userId: "7" } }, mimeType: "image/png", fileName: "coin.png", text: "coin" });
	assert.deepEqual([sent[0]!.assetType, sent[0]!.mimeType], ["Audio", "audio/mpeg"]);
	const row = (key: string, text: string, id: number) => `\t\t"${key}": {\n\t\t\t"sha256": "${sha256(text)}",\n\t\t\t"id": ${id}\n\t\t}`;
	const rows = [row("hit.MP3", "hit", 101), row("ui/close-button.jpg", "close", 102), row("ui/coin.png", "coin", 103), row("ui/end.bmp", "end", 104)];
	assert.equal(made.read(LOCK), `{\n\t"version": 1,\n\t"assets": {\n${rows.join(",\n")}\n\t}\n}\n`);
	assert.equal(
		made.read(OUTPUT),
		`--!strict
-- Written by Tart (assets); do not edit.

return {
	hit = "rbxassetid://101",
	ui = {
		["close-button"] = "rbxassetid://102",
		coin = "rbxassetid://103",
		["end"] = "rbxassetid://104",
	},
}
`,
	);
	assert.deepEqual(readdirSync(UPLOADS), []);

	const again = roblox(t);
	delete process.env.ROBLOX_API_KEY;
	assert.deepEqual([await made.sync(), await made.check()], [[], []]);
	assert.deepEqual([again.sent, again.polled], [[], []]);
});

test("only a changed file is uploaded again, a renamed one keeps its id, and a deleted one goes", async (t) => {
	using made = game({ "assets/a.png": "a", "assets/b.png": "b", "assets/c.png": "c" });
	roblox(t);
	await made.sync();
	made.write("assets/a.png", "a2");
	made.write("assets/new/b2.png", "b");
	made.remove("assets/b.png");
	made.remove("assets/c.png");
	const { names } = roblox(t);
	assert.deepEqual(await made.sync(), []);
	assert.deepEqual(names(), ["a"]);
	assert.deepEqual(made.lock(), { "a.png": { sha256: sha256("a2"), id: 101 }, "new/b2.png": { sha256: sha256("b"), id: 102 } });

	made.remove("assets");
	assert.deepEqual(await made.sync(), []);
	assert.match(made.read(OUTPUT), /\nreturn \{\}\n$/);
	assert.deepEqual(made.lock(), {});
});

test("one that fails is named, keeps its old asset, and takes nothing from the others", async (t) => {
	using made = game({ "assets/a.png": "a", "assets/b.png": "b" });
	roblox(t);
	await made.sync();
	for (const name of ["a", "b", "c", "d"]) made.write(`assets/${name}.png`, `${name}2`);
	roblox(t, (name) => {
		if (name === "b") return new Response("bad picture", { status: 400 });
		if (name === "c") return Response.json({ done: true, error: { message: "moderated" } });
	});
	const problems = await made.sync();
	assert.equal(problems.length, 2);
	assert.match(problems[0]!, /^b\.png wasn't uploaded: upload rejected: 400 bad picture/);
	assert.match(problems[1]!, /^c\.png wasn't uploaded: upload failed: moderated/);
	assert.deepEqual(Object.entries(made.lock()).map(([key, { id }]) => [key, id]), [["a.png", 101], ["b.png", 102], ["d.png", 102]]);
	assert.doesNotMatch(made.read(OUTPUT), /\bc = /);
	assert.deepEqual(await made.check(), ["b.png changed since it was uploaded", "c.png isn't uploaded"]);

	const { names } = roblox(t);
	assert.deepEqual(await made.sync(), []);
	assert.deepEqual(names(), ["b", "c"], "a refused upload can be tried again");
});

test("a run that stops leaves what it uploaded in the lock, and the next one goes on from there", async (t) => {
	using made = game({ "assets/a.png": "a", "assets/b.png": "b", "assets/c.png": "c" });
	// Ends the run where a killed process would: Roblox has b, and nothing more is heard of it.
	let stop!: () => void;
	const stopped = new Promise<void>((resolve) => (stop = resolve));
	roblox(t, (name) => {
		if (name === "operations/102") {
			stop();
			return new Promise(() => {}) as never;
		}
	});
	void made.sync();
	await stopped;
	assert.deepEqual(Object.keys(made.lock()), ["a.png"]);

	const { names, polled } = roblox(t);
	assert.deepEqual(await made.sync(), []);
	assert.deepEqual(names(), ["c"]);
	assert.deepEqual(polled[0], "operations/102", "b is asked after, not sent again");
	assert.equal(made.lock()["b.png"]!.id, 102);
});

test("an upload that may have arrived is never sent again, until the person says what became of it", async (t) => {
	for (const lost of [() => new Response("oops", { status: 502 }), () => new Response("<html>"), () => { throw new TypeError("fetch failed"); }]) {
		using made = game({ "assets/a.png": "a", "assets/b.png": "b" });
		const first = roblox(t, (name) => (name === "a" ? lost() : undefined));
		const [problem] = await made.sync();
		assert.match(problem!, /^a\.png wasn't uploaded: .*Roblox may have made the asset.*"a\.png": \{ "sha256": "[0-9a-f]{64}", "id": ID \}/);
		assert.deepEqual(first.names(), ["a", "b"]);

		const second = roblox(t);
		assert.match((await made.sync())[0]!, /^a\.png wasn't uploaded: an earlier run stopped/);
		assert.deepEqual(second.sent, []);

		rmSync(/delete (.*?\.json)\./.exec(problem!)![1]!);
		assert.deepEqual(await made.sync(), []);
		assert.deepEqual(second.names(), ["a"]);
	}
});

test("what never left this computer can be sent again", async (t) => {
	using made = game({ "assets/a.png": "a" });
	roblox(t, () => { throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }); });
	assert.deepEqual(await made.sync(), ["a.png wasn't uploaded: couldn't reach Roblox: ENOTFOUND"]);
	assert.deepEqual([made.has(LOCK), made.has(OUTPUT)], [false, false]);
	roblox(t);
	assert.deepEqual(await made.sync(), []);
});

test("too many requests are waited out as long as Roblox asks, and a slow asset is polled until it is there", async (t) => {
	using made = game({ "assets/a.png": "a", "assets/b.png": "b", "assets/c.png": "c" });
	const { names } = roblox(t, (name, tries) => {
		if (name === "a" && tries === 1) return new Response("", { status: 429, headers: { "retry-after": "17" } });
		if (name === "operations/101" && tries < 3) return Response.json({ path: name, done: false });
		if (name === "operations/101" && tries === 3) return new Response("", { status: 503 });
		if (name === "operations/102") return new Response("no", { status: 403 });
		if (name === "c") return new Response("", { status: 429, headers: { "retry-after": "86400" } });
	});
	const problems = await made.sync();
	assert.deepEqual([made.waits[0], made.lock()["a.png"]!.id], [17_000, 101]);
	assert.match(problems[0]!, /^b\.png.*403 no.*run this again later/);
	assert.match(problems[1]!, /^c\.png.*rejected: 429/);
	assert.deepEqual(names(), ["a", "a", "b", "c"], "a day is too long to wait");
});

test("a key that Roblox doesn't take is tried once, and never shown", async (t) => {
	using made = game({ "assets/a.png": "a", "assets/b.png": "b" });
	const { names } = roblox(t, () => new Response("Invalid API Key", { status: 401 }));
	const problems = await made.sync();
	assert.deepEqual(names(), ["a"]);
	assert.match(problems[1]!, /^b\.png wasn't uploaded: not tried after Roblox answered 401/);

	process.env.ROBLOX_API_KEY = "half-a-key\nother-half";
	await assert.rejects(made.sync(), (err: Error) => /copy it again/.test(err.message) && !/half/.test(err.message));
});

test("identical files are uploaded once, unless one is to be an Animation and the other a Model", async (t) => {
	using made = game({ "assets/a.png": "same", "assets/b.png": "same", "assets/run.rbxm": "rbxm", "assets/npc/Animations/run.rbxm": "rbxm" });
	const { sent } = roblox(t);
	assert.deepEqual(await made.sync(), []);
	assert.deepEqual(sent.map(({ assetType, mimeType }) => [assetType, mimeType]), [["Image", "image/png"], ["Animation", "model/x-rbxm"], ["Model", "model/x-rbxm"]]);
	assert.equal(made.lock()["a.png"]!.id, made.lock()["b.png"]!.id);
});

test("names that clash and files Roblox doesn't take stop it before any upload", async (t) => {
	const { sent } = roblox(t);
	const cases: [string[], RegExp][] = [
		[["coin.png", "coin.mp3", "ok.png"], /coin\.mp3 and coin\.png/],
		[["ui/coin.png", "ui.png"], /ui\/ and ui\.png/],
		[["notes.txt", "sub/art.psd", "ok.png"], /notes\.txt\n {2}sub\/art\.psd/],
	];
	for (const [names, told] of cases) {
		using made = game(Object.fromEntries(names.map((name) => [`assets/${name}`, name])));
		await assert.rejects(made.sync(), told);
		await assert.rejects(made.check(), told);
		assert.equal(made.has(LOCK), false);
	}
	assert.deepEqual(sent, []);
});

test("--check lists what a sync would change, and neither writes nor asks Roblox anything", async (t) => {
	using made = game({ "assets/a.png": "a", "assets/b.png": "b" });
	roblox(t);
	await made.sync();
	made.write(OUTPUT, made.read(OUTPUT).replaceAll("\n", "\r\n"));
	assert.deepEqual(await made.check(), [], "Git may change the line endings");

	made.write("assets/a.png", "a2");
	made.write("assets/c.png", "c");
	made.remove("assets/b.png");
	made.write(OUTPUT, "-- by hand");
	const before = made.read(LOCK);
	const { sent } = roblox(t);
	delete process.env.ROBLOX_API_KEY;
	const told = ["a.png changed since it was uploaded", "c.png isn't uploaded", `b.png is in ${LOCK}, but the file is gone`, `${OUTPUT} is out of date`];
	assert.deepEqual(await made.check(), told);
	assert.deepEqual([made.read(LOCK), made.read(OUTPUT), sent], [before, "-- by hand", []]);

	const lines: string[] = [];
	t.mock.method(console, "error", (line: string) => lines.push(line));
	assert.deepEqual([await runAssets([made.folder, "--check"]), lines], [1, told]);
	assert.equal(await runAssets(["--chekc"]), 1);
});

test("a game without assets is left as it is", async (t) => {
	const { sent } = roblox(t);
	using made = game({}, null);
	assert.deepEqual([await made.sync(), await made.check(), readdirSync(made.folder), sent], [[], [], [], []]);
	t.mock.method(console, "log", () => {});
	assert.equal(await runAssets([made.folder, "--check"]), 0);
});

test("without an owner, a key or a yes to a video's price nothing is uploaded, and it says what to fill in", async (t) => {
	const { sent } = roblox(t);
	for (const settings of [null, {}, { creator: null }]) {
		using made = game({ "assets/a.png": "a" }, settings);
		await assert.rejects(made.sync(), /Put "creator": \{ "userId": 123 \}/);
	}
	using video = game({ "assets/a.png": "a", "assets/intro.mp4": "film" });
	await assert.rejects(video.sync(), /intro\.mp4 is a video.*"videoPrice": 2000/);
	assert.deepEqual(sent, []);
	video.write("tart.assets.json", JSON.stringify({ creator: { groupId: 9 }, videoPrice: 2000 }));
	assert.deepEqual(await video.sync(), []);
	assert.deepEqual(sent.map(({ creationContext }) => creationContext), [{ creator: { groupId: "9" } }, { creator: { groupId: "9" }, expectedPrice: 2000 }]);

	delete process.env.ROBLOX_API_KEY;
	using keyless = game({ "assets/z.png": "z" });
	await assert.rejects(keyless.sync(), /ROBLOX_API_KEY or .*roblox-api-key/);
});

test("a file over Roblox's limits isn't sent", async (t) => {
	const { names } = roblox(t);
	const wide = (width: number) => {
		const png = encodePng(new Surface(1, 1));
		png.writeUInt32BE(width, 16);
		return png;
	};
	using made = game({ "assets/big.png": wide(8000), "assets/fits.png": wide(7999), "assets/heavy.mp3": Buffer.alloc(20 * 1024 * 1024 + 1), "assets/none.ogg": "" });
	const problems = await made.sync();
	assert.deepEqual(names(), ["fits"]);
	assert.match(problems.join("\n"), /^big\.png.*8000x1,.*\nheavy\.mp3.*20\.0 MB.*\nnone\.ogg.*empty$/);
});

test("a picture's size is read from each format", () => {
	const bmp = Buffer.alloc(26);
	bmp.write("BM", "latin1");
	bmp.writeInt32LE(300, 18);
	bmp.writeInt32LE(-200, 22);
	const tga = Buffer.alloc(18);
	tga.writeUInt16LE(300, 12);
	tga.writeUInt16LE(200, 14);
	const picture = new Surface(300, 200);
	for (const [bytes, extension] of [[bmp, ".bmp"], [tga, ".tga"], [encodeJpeg(picture), ".jpg"], [encodePng(picture), ".png"]] as const) {
		assert.deepEqual({ ...pictureSize(bytes, extension) }, { width: 300, height: 200 }, extension);
		assert.equal(pictureSize(bytes.subarray(0, 3), extension), undefined);
	}
});

test("nothing outside the game's folder is read or written", async (t) => {
	const { sent } = roblox(t);
	using outside = game({ "assets/a.png": "a" });
	const cases: [object, RegExp][] = [
		[{ input: "../assets" }, /"input".*isn't inside/],
		[{ input: "." }, /"input".*isn't inside/],
		[{ output: "../assets.luau" }, /"output".*isn't inside/],
		[{ output: join(outside.folder, "assets.luau") }, /"output".*isn't inside/],
		[{ input: "linked/assets" }, /"input".*isn't inside/],
		[{ output: "linked/new/assets.luau" }, /"output".*isn't inside/],
		[{ output: "assets/ids.luau" }, /inside the input folder/],
		[{ output: "ids.json" }, /should be a \.luau file/],
	];
	for (const [settings, told] of cases) {
		using made = game({ "assets/a.png": "a" }, { creator: { userId: 7 }, ...settings });
		symlinkSync(outside.folder, join(made.folder, "linked"), "junction");
		await assert.rejects(made.sync(), told);
		await assert.rejects(made.check(), told);
	}
	using linked = game({ "assets/a.png": "a" });
	symlinkSync(outside.folder, join(linked.folder, "assets", "more"), "junction");
	await assert.rejects(linked.sync(), /is a link/);
	assert.deepEqual(sent, []);
});

test("settings, a lock or a module that isn't as Tart writes it stops the sync, and stays", async (t) => {
	const { sent } = roblox(t);
	const cases: [Record<string, string>, RegExp][] = [
		[{ "tart.assets.json": '{ "ouput": "x.luau" }' }, /"ouput".*isn't a setting/],
		[{ "tart.assets.json": '{ "creator": { "userId": 1, "groupId": 2 } }' }, /"creator".*should be/],
		[{ [LOCK]: "<<<<<<< HEAD" }, /can't be read/],
		[{ [LOCK]: '{ "version": 2, "assets": {} }' }, /version 2/],
		[{ [LOCK]: '{ "version": 1, "assets": { "a.png": { "id": 1 } } }' }, /"a\.png".*should have/],
		[{ [OUTPUT]: "return {}" }, /isn't a file that Tart wrote/],
	];
	for (const [files, told] of cases) {
		using made = game({ "assets/a.png": "a" });
		for (const [name, text] of Object.entries(files)) made.write(name, text);
		await assert.rejects(made.sync(), told);
		for (const [name, text] of Object.entries(files)) assert.equal(made.read(name), text);
	}
	assert.deepEqual(sent, []);
});
