import assert from "node:assert/strict";
import { randomFillSync } from "node:crypto";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

process.env.TART_HOME = mkdtempSync(join(tmpdir(), "tart-postprocess-"));
process.env.LOCALAPPDATA = process.env.TART_HOME;
const { inlinePicture, settle } = await import("./postprocess.js");

const { localService } = await import("./mcp.js");
const { openAnswering, openRegistry } = await import("./bridge/stand-ins.testing.js");
const { renderUiScene } = await import("./ui.js");
const { encodePng, pngSize, rasterize, Surface } = await import("./image.js");
const { encodeJpeg } = await import("./jpeg.js");
const { receivePicture } = await import("./capture.js");

const upload = { name: "coin", file: "no-such-image-here", userId: 1 };

test("an upload that didn't happen is an error, so code that awaits it stops", async () => {
	const reply = await settle("upload_image", { content: [], job: upload }, "call");
	assert.equal(reply.isError, true);
	assert.match(JSON.stringify(reply.content), /render it first/);
});

test("a picture the API would refuse is shown smaller, in the same format", () => {
	const noise = new Surface(1400, 1000);
	randomFillSync(noise.pixels);
	const png = inlinePicture(encodePng(noise), { text: "" });
	const { width, height } = pngSize(png.bytes!)!;
	assert.ok(png.bytes!.length * (4 / 3) < 5_000_000 && width > 900 && Math.abs(width / height - 1.4) < 0.01, `${png.bytes!.length} bytes, ${width}x${height}`);

	const photo = new Surface(2900, 2000);
	randomFillSync(photo.pixels);
	const jpeg = inlinePicture(encodeJpeg(photo), { text: "", mimeType: "image/jpeg", surface: photo });
	assert.ok(jpeg.bytes!.length * (4 / 3) < 5_000_000 && jpeg.bytes!.readUInt16BE(0) === 0xffd8, jpeg.note);

	const fine = encodePng(new Surface(3000, 2));
	assert.deepEqual(inlinePicture(fine, { text: "" }), { bytes: fine });
});

test("a sheet wider than the API takes comes back smaller, and says so", async () => {
	const folder = join(process.env.LOCALAPPDATA!, "Roblox", "tmp-capture-storage");
	mkdirSync(folder, { recursive: true });
	const asked = Date.now();
	const path = join(folder, "wob-7000001");
	writeFileSync(path, encodePng(new Surface(4000, 100)));
	// Windows dates a file by a coarser clock than Date.now(), up to 16 ms off.
	utimesSync(path, asked / 1000, asked / 1000);
	await receivePicture({ name: "front", asked, written: Date.now() }, { call: "wide", process: async () => 7 });
	const { content } = await settle("capture_view", { content: [], job: { maxSide: 8000 } }, "wide");
	assert.match(JSON.stringify(content[0]), /4000x100.*shown here at 3000x75/);
	assert.equal(content[1]!.type, "image");
});

test("a shrunk picture keeps its clear parts clear and its colors clean", () => {
	const drawn = new Surface(4, 2);
	drawn.pixels.set([200, 100, 50, 255]);
	const small = drawn.shrunk(2, 1);
	assert.deepEqual([...small.pixels], [200, 100, 50, 64, 0, 0, 0, 0]);
});

test("the bridge is busy until the upload is over, or a restart then would publish it twice", async (t) => {
	const images = join(process.env.TART_HOME!, "images");
	mkdirSync(images, { recursive: true });
	writeFileSync(join(images, "coin.png"), encodePng(new Surface(1, 1)));
	process.env.ROBLOX_API_KEY = "test";
	const registry = openRegistry(openAnswering("s", ["upload_image"], () => ({ content: [], job: { ...upload, file: "coin", allowSmall: true } })));
	const busy: boolean[] = [];
	t.mock.method(globalThis, "fetch", async () => {
		busy.push(registry.isBusy());
		return new Response("no", { status: 500 });
	});
	await localService(registry).call("upload_image", { file: "coin" });
	assert.deepEqual([busy, registry.isBusy()], [[true], false]);
});

test("a screenshot draws the picture this server uploaded as an asset", async (t) => {
	const images = join(process.env.TART_HOME!, "images");
	mkdirSync(images, { recursive: true });
	const red = new Surface(1, 1);
	red.pixels.set([255, 0, 0, 255]);
	writeFileSync(join(images, "gem.png"), encodePng(red));
	process.env.ROBLOX_API_KEY = "test";
	t.mock.method(globalThis, "fetch", async () => Response.json({ done: true, response: { assetId: "777" } }));
	const { content } = await settle("upload_image", { content: [], job: { ...upload, file: "gem", allowSmall: true } }, "call");
	assert.match(JSON.stringify(content), /rbxassetid:\/\/777/);

	const image = { color: [1, 1, 1], a: 1, asset: 777 };
	const { surface } = renderUiScene({ width: 4, height: 4, nodes: [{ k: "image", x: 0, y: 0, w: 4, h: 4, image }] } as never);
	assert.deepEqual([...surface.pixels.subarray(0, 4)], [255, 0, 0, 255]);
});

/** Has pictures of one color stand for these assets, as an upload would. */
function uploaded(assets: number[], width: number, height: number) {
	const images = join(process.env.TART_HOME!, "images");
	mkdirSync(images, { recursive: true });
	const green = new Surface(width, height);
	new Uint32Array(green.pixels.buffer).fill(new Uint32Array(Uint8Array.of(0, 255, 0, 255).buffer)[0]!);
	const file = join(images, `${width}x${height}.png`);
	writeFileSync(file, encodePng(green));
	writeFileSync(join(images, "assets.json"), JSON.stringify(Object.fromEntries(assets.map((asset) => [asset, file]))));
}

const draws = (width: number, height: number, asset: number) =>
	renderUiScene({ width, height, nodes: [{ k: "image", x: 0, y: 0, w: width, h: height, image: { color: [1, 1, 1], a: 1, asset, fit: true } }] }).surface;

test("a picture that couldn't be drawn once is drawn when it is there", () => {
	assert.notDeepEqual([...draws(4, 4, 801).pixels.subarray(0, 4)], [0, 255, 0, 255]);
	uploaded([801], 1, 1);
	assert.deepEqual([...draws(4, 4, 801).pixels.subarray(0, 4)], [0, 255, 0, 255]);
});

test("pictures of assets are kept small, and no more than 32 MB of them", () => {
	setFlagsFromString("--expose-gc");
	const collect = runInNewContext("gc") as () => void;
	const held = () => {
		collect();
		// What the first one found is freed beside this thread, and the second waits for that.
		collect();
		return process.memoryUsage().arrayBuffers / 2 ** 20;
	};
	const before = held();
	uploaded([811], 2000, 1000);
	const pixels = draws(8, 8, 811).pixels;
	assert.deepEqual([2, 6].map((row) => pixels[(row * 8 + 4) * 4 + 1]), [255, 0], "it keeps its shape");
	const one = held() - before;
	assert.ok(one < 1.5, `${one} MB of the 7.6 it is`);
	const many = Array.from({ length: 40 }, (_, index) => 900 + index);
	uploaded(many, 512, 512);
	for (const asset of many) draws(1, 1, asset);
	const all = held() - before;
	assert.ok(all < 34, `${all} MB`);
});

test("where a file went reaches a caller who only reads the data", async () => {
	const reply = await settle("export_rbxm", { content: [], structuredContent: { roots: 1 }, job: { name: "map", ext: "rbxm", data: "AAAA" } }, "call");
	assert.match(String(reply.structuredContent?.note), /map\.rbxm/);
	assert.equal(reply.structuredContent?.roots, 1);
});

test("what lies far outside the picture costs nothing to draw", { timeout: 5_000 }, () => {
	const far = 1e6;
	const all = { x: -far, y: -far, w: 2 * far, h: 2 * far };
	const { surface } = renderUiScene({ width: 8, height: 8, nodes: [
		{ k: "rect", ...all, bg: [1, 0, 0], a: 1, stroke: { color: [0, 0, 0], a: 1, t: 1 } },
		{ k: "image", ...all, a: 0, image: { color: [1, 1, 1], a: 0.5 } },
	] });
	assert.equal(surface.pixels[0], 255);
	const drawn = rasterize({ width: 8, height: 8, ops: [
		{ kind: "rect", ...all, color: [0, 1, 0] },
		{ kind: "line", x1: -far, y1: -far, x2: far, y2: far, color: [0, 1, 0] },
		{ kind: "circle", x: 0, y: 0, r: far, color: [0, 1, 0] },
	] });
	assert.equal(drawn.pixels[1], 255);
});

test("a screen that couldn't be drawn is an error", async () => {
	const reply = await settle("screenshot_ui", { content: [], job: { name: "broken", nodes: [null], width: 10, height: 10 } }, "call");
	assert.equal(reply.isError, true);
});
