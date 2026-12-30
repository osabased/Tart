// tart.publish: what it hands to `rojo upload`, and when it sends nothing.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";

const home = mkdtempSync(join(tmpdir(), "tart-publish-"));
const asked = join(home, "asked");
Object.assign(process.env, { TART_HOME: home, TART_GIT: "off", ROBLOX_API_KEY: "secret-key", ROJO_ASKED: asked, ROJO_SAYS: "" });

const { serveHere, textOf } = await import("./harness.mjs");
const { rojo } = await import("../dist/publish.js");
const { KEY_PATH, person } = await import("../dist/key.js");
Object.assign(rojo, { command: process.execPath, args: [join(import.meta.dirname, "fake-rojo.mjs")] });

const file = join(home, "default.project.json");
const project = (more = {}, $className = "DataModel") => writeFileSync(file, JSON.stringify({ name: "Shop", tree: { $className }, ...more }));
const calls = () => (existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);

let end;
let run;
let ask;
before(async () => {
	const { execute } = await serveHere({ after: (work) => (end = work) });
	ask = async (code) => textOf(await execute({ code }));
	run = async (options, on = "tart") => textOf(await execute({ code: `return ${on}.publish(${JSON.stringify({ project: home, ...options })})` }));
});
beforeEach(() => {
	rmSync(asked, { force: true });
	rmSync(KEY_PATH, { force: true });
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

test("sends nothing without live, a place, or a project that is a whole place", async () => {
	assert.match(await run({ placeId: 12 }), /Nothing was sent.*replace all of place 12.*live: true/);
	assert.match(await run({ live: true }), /Which place\?/);
	assert.match(await run({ placeId: "12 --cookie", live: true }), /can't take placeId/);
	project({ placeId: "12 --cookie" });
	assert.match(await run({ live: true }), /placeId has to be a number/);
	project({ placeId: 56 });
	assert.match(await run({ placeid: 12, live: true }), /has no "placeid"/);
	assert.match(await run({ placeId: 12, live: true }, 'tart.place("Shop")'), /nothing to do with a window/);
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

test("asks the user for a key when there is none, keeps it for later, and sends nothing without one", async (t) => {
	process.env.ROBLOX_API_KEY = "";
	let given = "";
	let says = { enabled: true, scopes: [{ name: "asset", operations: ["read", "write"] }, { name: "universe", operations: ["publish"] }] };
	let asks = 0;
	Object.assign(person, { canBeAsked: true, giveKey: async () => (asks++, given) });
	t.mock.method(globalThis, "fetch", async () => Response.json(says));
	const go = () => run({ placeId: 12, live: true });

	assert.match(await go(), /closed the window without giving a key/);
	given = "typed-key";
	says = { ...says, enabled: false };
	assert.match(await go(), /isn't valid or is turned off, so it wasn't saved/);
	assert.deepEqual([calls(), existsSync(KEY_PATH)], [[], false]);

	says = { ...says, enabled: true };
	const said = await go();
	assert.match(said, /^saved the Open Cloud key[^]*\npublished/);
	assert.doesNotMatch(said, /typed-key/);
	await go();
	assert.equal(asks, 3);
	assert.deepEqual(calls().map((args) => args[5]), ["typed-key", "typed-key"]);
	if (process.platform === "win32") assert.doesNotMatch(readFileSync(KEY_PATH, "utf8"), /typed-key/);
	// Another process has to open what this one locked.
	const elsewhere = `process.stdout.write(await (await import(${JSON.stringify(new URL("../dist/key.js", import.meta.url).href)})).apiKey())`;
	assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", elsewhere], { encoding: "utf8" }), "typed-key");

	// One put there by hand works, and doesn't stay readable.
	writeFileSync(KEY_PATH, "by-hand\n");
	await go();
	assert.equal(calls().at(-1)[5], "by-hand");
	if (process.platform === "win32") {
		assert.doesNotMatch(readFileSync(KEY_PATH, "utf8"), /by-hand/);
		writeFileSync(KEY_PATH, "windows:AAAA");
		assert.match(await go(), /another Windows account or computer encrypted/);
	}

	says = { ...says, scopes: [] };
	assert.match(await ask("return tart.key()"), /lacks asset:read, asset:write, universe:publish/);
});
