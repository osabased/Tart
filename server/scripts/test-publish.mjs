// tart.publish: what it hands to `rojo upload`, and when it sends nothing.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";

const home = mkdtempSync(join(tmpdir(), "tart-publish-"));
const asked = join(home, "asked");
Object.assign(process.env, { TART_HOME: home, TART_GIT: "off", ROBLOX_API_KEY: "secret-key", ROJO_ASKED: asked, ROJO_SAYS: "" });

const { serveHere, textOf } = await import("./harness.mjs");
const { rojo } = await import("../dist/publish.js");
Object.assign(rojo, { command: process.execPath, args: [join(import.meta.dirname, "fake-rojo.mjs")] });

const file = join(home, "default.project.json");
const project = (more = {}, $className = "DataModel") => writeFileSync(file, JSON.stringify({ name: "Shop", tree: { $className }, ...more }));
const calls = () => (existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);

let end;
let run;
before(async () => {
	const { execute } = await serveHere({ after: (work) => (end = work) });
	run = async (options, on = "tart") => textOf(await execute({ code: `return ${on}.publish(${JSON.stringify({ project: home, ...options })})` }));
});
beforeEach(() => {
	rmSync(asked, { force: true });
	Object.assign(process.env, { ROBLOX_API_KEY: "secret-key", ROJO_SAYS: "" });
	project();
});
after(async () => {
	await end();
	rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

test("uploads the project with the key, to the place asked for or the project's own, with no window open", async () => {
	assert.match(await run({ placeId: 12, universeId: 34, live: true }), /published .*default\.project\.json to https:\/\/www\.roblox\.com\/games\/12$/);
	project({ placeId: 56, gameId: 78 });
	await run({ live: true });
	await run({ placeId: 12, live: true });
	const upload = (place, ...more) => ["upload", file, "--asset_id", place, "--api_key", "secret-key", ...more];
	assert.deepEqual(calls(), [upload("12", "--universe_id", "34"), upload("56", "--universe_id", "78"), upload("12")]);
});

test("sends nothing without live, a place, a key, or a project that is a whole place", async () => {
	assert.match(await run({ placeId: 12 }), /Nothing was sent.*replace all of place 12.*live: true/);
	assert.match(await run({ live: true }), /Which place\?/);
	assert.match(await run({ placeId: "12 --cookie", live: true }), /placeId has to be a number/);
	assert.match(await run({ placeId: 12, live: true }, 'tart.place("Shop")'), /not what a window has open/);
	process.env.ROBLOX_API_KEY = "";
	assert.match(await run({ placeId: 12, live: true }), /There is no Open Cloud key/);
	process.env.ROBLOX_API_KEY = "secret-key";
	project({}, "Folder");
	assert.match(await run({ placeId: 12, live: true }), /doesn't build a whole place/);
	writeFileSync(join(home, "default.rogen.json"), "{}");
	assert.match(await run({ placeId: 12, live: true }), /is a Rogen project/);
	rmSync(join(home, "default.rogen.json"));
	assert.deepEqual(calls(), []);
});

test("says why Rojo failed, without the key", async () => {
	process.env.ROJO_SAYS = "--universe_id must be provided to use the Open Cloud API";
	const said = await run({ placeId: 12, live: true });
	assert.match(said, /couldn't publish to place 12:[^]*<key>[^]*pass universeId/);
	assert.doesNotMatch(said, /secret-key/);
});
