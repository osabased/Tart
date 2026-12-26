import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "tart-capture-"));
process.env.TART_HOME = home;
process.env.LOCALAPPDATA = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { receiveNotes, receivePicture, stitchContactSheets } = await import("./capture.js");
const { settle } = await import("./postprocess.js");
const { encodePng, Surface } = await import("./image.js");
const { encodeJpeg } = await import("./jpeg.js");

const folder = join(home, "Roblox", "tmp-capture-storage");
mkdirSync(folder, { recursive: true });
let count = 0;

/** Has a Studio process write a picture at a moment, and gives what the plugin knows of it. */
function studioWrites(process: number, at: number, width = 64, height = 36) {
	const surface = new Surface(width, height);
	surface.pixels.fill(90);
	const path = join(folder, `wob-${process}${String(count++).padStart(6, "0")}`);
	writeFileSync(path, encodePng(surface));
	utimesSync(path, at / 1000, at / 1000);
	return { asked: at - 300, written: at + 1 };
}
const by = (call: string, process?: number, player?: number) => ({ call, player, process: async () => process });
const stitchContactSheet = async (call: string) => (await stitchContactSheets(call))[0];
const sizeOf = async (call: string) => /\((\d+x\d+)/.exec((await stitchContactSheet(call))?.text ?? "")?.[1];

// The first test here, since a process looks for old ones once.
test("a contact sheet goes after 30 days, and nothing that Tart didn't name so", async () => {
	const views = join(home, "views");
	mkdirSync(views, { recursive: true });
	const days = (count: number) => Date.now() / 1000 - count * 86_400;
	for (const [name, age] of [["view-1a2b3c4d-7.jpg", 31], ["view-1a2b3c4d-7-2.jpg", 31], ["view-1a2b3c4d-8.jpg", 29], ["view-mine-2.jpg", 31], ["view-1.txt", 31]] as const) {
		writeFileSync(join(views, name), "");
		utimesSync(join(views, name), days(age), days(age));
	}
	await receivePicture(studioWrites(811, 400_000), by("b0", 811));
	await stitchContactSheet("b0");
	assert.deepEqual(readdirSync(views).sort(), ["view-1.txt", "view-1a2b3c4d-8.jpg", "view-b0.jpg", "view-mine-2.jpg"]);
});

test("pictures become one JPEG, on disk and in the reply, and one that left no file says so", async () => {
	assert.equal(await receivePicture({ name: "front", ...studioWrites(811, 500_000) }, by("b1", 811)), "");
	assert.match(await receivePicture({ name: "back", asked: 1, written: 2 }, by("b1", 811)), /left no file/);
	const { text, png, mimeType, surface } = (await stitchContactSheet("b1"))!;
	assert.equal(mimeType, "image/jpeg");
	assert.match(text, /64x36/);
	assert.deepEqual(readFileSync(join(home, "views", "view-b1.jpg")), png);
	assert.deepEqual(png, encodeJpeg(surface!));
	assert.equal(await stitchContactSheet("b1"), undefined, "it is made once");
});

test("one picture of what a player sees is smaller than one of the place, unless asked for", async () => {
	const widths = [];
	for (const [call, at, views] of [["p1", 0.5, undefined], ["p2", undefined, { plain: true }], ["p3", undefined, {}], ["p4", undefined, { plain: true, maxSide: 1600 }]] as const) {
		await receivePicture({ name: "a", at, ...studioWrites(815, 700_000, 1600, 900) }, by(call, 815));
		widths.push((await stitchContactSheets(call, views))[0]!.surface!.width);
	}
	assert.deepEqual(widths, [1112, 1120, 1568, 1600]);
});

test("a picture is the last one its own process wrote by then, and never another's", async () => {
	studioWrites(812, 1_000_000, 11, 9);
	const own = studioWrites(812, 1_000_300, 12, 9);
	studioWrites(812, 1_000_600, 13, 9);
	assert.equal(await receivePicture(own, by("b2")), "", "the only one there is needs no telling");
	assert.equal(await sizeOf("b2"), "12x9");
	studioWrites(9044, 1_000_300, 14, 9);
	assert.equal(await receivePicture(own, by("b2", 812)), "");
	assert.equal(await sizeOf("b2"), "12x9");
	assert.match(await receivePicture(own, by("b2")), /same moment/);
	assert.match(await receivePicture(own, by("b2", 5)), /left no file/);
});

test("a picture outlives the folder, which a Studio that starts may empty while the process is looked up", async () => {
	const early = studioWrites(40, 1_500_000, 15, 9);
	const process = async () => {
		for (const name of readdirSync(folder)) rmSync(join(folder, name));
		return 40;
	};
	assert.equal(await receivePicture(early, { call: "b4", process }), "");
	assert.equal(await sizeOf("b4"), "15x9");
});

test("every client's pictures of a timeline are on its one sheet, in order of time, and a call with none has none", async () => {
	const taken = async (player: number, at: number, name?: string) => {
		await receivePicture({ name, at, ...studioWrites(30 + player, 3_000_000 + player * 50_000) }, by("t1", 30 + player, player));
		receiveNotes({ notes: [`note ${player}`] }, by("t1"));
	};
	await taken(2, 0.5, "hit");
	const alone = (await stitchContactSheet("t1"))!;
	await taken(2, 0.5, "hit");
	await taken(1, 0.25);
	const { content } = await settle("run_timeline", { content: [{ type: "text", text: "PASS" }] }, "t1");
	assert.deepEqual(content.map(({ type }) => type), ["text", "text", "image"]);
	assert.match(JSON.stringify(content[1]), /note 2; note 1/);
	assert.ok(alone.surface!.height > 36, "the label is above the picture, not over its HUD");
	assert.deepEqual(await settle("run_timeline", { content: [] }, "none"), { content: [] });
	receiveNotes({ notes: ["the display is off"] }, by("t2"));
	assert.equal((await stitchContactSheet("t2"))!.text, "[no pictures: the display is off]");
});

test("the views of capture_view that one sheet can't show legibly go on more, shared out evenly and in order", async () => {
	for (let index = 0; index < 13; index += 1) await receivePicture({ name: `v${index}`, ...studioWrites(50, 6_000_000 + index * 1000, 640, 360) }, by("c1", 50));
	const { content } = await settle("capture_view", { content: [{ type: "text", text: "Captured" }], job: {} }, "c1");
	assert.deepEqual(content.map(({ type }) => type), ["text", "text", "image", "text", "image", "text", "image"]);
	const said = content.flatMap((part) => (part.type === "text" ? [part.text] : []));
	for (const [index, part] of [/view-c1\.jpg \(1920x720/, /view-c1-2\.jpg \(1280x720/, /view-c1-3\.jpg \(1280x720/].entries()) assert.match(said[index + 1]!, part);
});
