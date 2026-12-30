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
const { KEY_PATH, apiKey, keychain, safe, security, storeApiKey } = await import("../dist/key.js");
const { browser } = await import("../dist/key-page.js");
const ownFetch = fetch;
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
	Object.assign(process.env, { ROBLOX_API_KEY: "secret-key", ROJO_SAYS: "", ROJO_IS: "7.8.1" });
	project();
});
after(async () => {
	await end();
	rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

test("uploads the project with the key, to the place asked for or the project's own, with no Studio open", async () => {
	assert.match(await run({ placeId: 12, live: true }), /published .*default\.project\.json to https:\/\/www\.roblox\.com\/games\/12$/);
	project({ placeId: 56 });
	await run({ live: true });
	await run({ placeId: 12, live: true });
	const upload = (place) => ["upload", file, "--asset-id", place, "--api-key", "secret-key"];
	assert.deepEqual(calls(), [upload("12"), upload("56"), upload("12")]);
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
	for (const old of ["7.7.0", "7.8.0"]) {
		process.env.ROJO_IS = old;
		assert.match(await run({ placeId: 12, live: true }), /needs Rojo 7\.8\.1 or later/);
	}
	process.env.ROJO_IS = "7.10.0";
	project({}, "Folder");
	assert.match(await run({ placeId: 12, live: true }), /doesn't build a whole place/);
	writeFileSync(join(home, "default.rogen.json"), "{}");
	assert.match(await run({ placeId: 12, live: true }), /is a Rogen project/);
	rmSync(join(home, "default.rogen.json"));
	assert.deepEqual(calls(), []);
});

test("says why Rojo failed, without the key", async () => {
	process.env.ROJO_SAYS = "Invalid API Key";
	const said = await run({ placeId: 12, live: true });
	assert.match(said, /couldn't publish to place 12:[^]*<key>[^]*universe:publish/);
	assert.doesNotMatch(said, /secret-key/);
});

test("asks the user for a key when there is none, keeps it for later, and sends nothing without one", async (t) => {
	process.env.ROBLOX_API_KEY = "";
	const scopes = [{ name: "asset", operations: ["read", "write"] }, { name: "universe", operations: ["publish"] }];
	let says = { enabled: true, scopes };
	let asks = 0;
	/** What the person does on the page. */
	let act;
	const shown = [];
	const give = async (url, key) => shown.push(await (await ownFetch(url, { method: "POST", body: new URLSearchParams(key && { key }) })).text());
	t.mock.method(globalThis, "fetch", async () => Response.json(says));
	t.mock.method(browser, "open", (url) => void (asks++, act(url)));
	const go = () => run({ placeId: 12, live: true });

	act = (url) => give(url);
	assert.match(await go(), /closed the page without giving a key/);
	assert.deepEqual([calls(), existsSync(KEY_PATH)], [[], false]);

	act = async (url) => {
		assert.equal((await ownFetch(new URL("/", url))).status, 404);
		assert.match(await (await ownFetch(url)).text(), /type="password"/);
		says = { enabled: false };
		await give(url, "<b>-key");
		says = { enabled: true, scopes };
		await give(url, "typed-key");
	};
	const said = await go();
	assert.match(shown.at(-2), /data-state="refused"[^]*role="alert">Roblox says that key isn't valid/);
	assert.match(shown.at(-1), /data-state="saved"/);
	assert.match(said, /^saved the Open Cloud key[^]*\npublished/);
	assert.doesNotMatch(said, /typed-key/);
	await go();
	assert.equal(asks, 2);
	assert.deepEqual(calls().map((args) => args.at(-1)), ["typed-key", "typed-key"]);
	if (process.platform === "win32") assert.doesNotMatch(readFileSync(KEY_PATH, "utf8"), /typed-key/);
	// Another process has to open what this one locked.
	const elsewhere = `process.stdout.write(await (await import(${JSON.stringify(new URL("../dist/key.js", import.meta.url).href)})).apiKey())`;
	assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", elsewhere], { encoding: "utf8" }), "typed-key");

	// One put there by hand works, and doesn't stay readable.
	writeFileSync(KEY_PATH, "by-hand\n");
	await go();
	assert.equal(calls().at(-1).at(-1), "by-hand");
	if (process.platform === "win32") {
		assert.doesNotMatch(readFileSync(KEY_PATH, "utf8"), /by-hand/);
		writeFileSync(KEY_PATH, "windows:AAAA");
		assert.match(await go(), /another account or computer encrypted/);
	}

	says = { enabled: true, scopes: [] };
	act = (url) => give(url, "bare-key");
	assert.match(await ask("return tart.key()"), /lacks asset:read, asset:write, universe:publish/);
});

test("a Mac's Keychain has the key, and the file only its name there", async (t) => {
	process.env.ROBLOX_API_KEY = "";
	process.env.KEYCHAIN = join(home, "keychain");
	t.after(((was) => () => (safe.current = was))(safe.current));
	Object.assign(security, { command: process.execPath, args: [join(import.meta.dirname, "fake-security.mjs")] });
	safe.current = keychain;
	await storeApiKey('mac"key\\');
	const file = readFileSync(KEY_PATH, "utf8");
	assert.match(file, /^keychain:\w+$/);
	await storeApiKey("other");
	assert.equal(await apiKey(), "other");
	writeFileSync(KEY_PATH, file);
	assert.equal(await apiKey(), 'mac"key\\');
});
