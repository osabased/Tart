// tart.sync: which server and which window it takes, when it stops, and what goes into Rojo's plugin.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";

process.env.TART_HOME = realpathSync.native(mkdtempSync(join(tmpdir(), "tart-sync-")));
process.env.TART_GIT = "off";
process.env.TART_PLUGINS_DIR = join(process.env.TART_HOME, "Plugins");
const HOME = process.env.TART_HOME;
const PLUGINS = process.env.TART_PLUGINS_DIR;
mkdirSync(PLUGINS);
after(() => rmSync(HOME, { recursive: true, force: true, maxRetries: 5 }));

const { connectPlugin, pluginTools, sandbox, serveHere, startClient, textOf, until, untilOwner, wait } = await import("./harness.mjs");
const { Servers, findServable } = await import("../dist/studio/serving.js");
const { Syncing, syncing } = await import("../dist/studio/syncing.js");
const { OpenedWindows } = await import("../dist/studio/opened.js");
const { applyDoor, doorHash, findRojoPlugin, pendingDoor, restoreDoor, withDoor } = await import("../dist/studio/rojo-plugin.js");
const { readPlace } = await import("../dist/studio/place-reader.js");

const ROJO_START = 'local App = require(script.App)\nprint("Rojo")';
let projects = 0;

/** A game's folder, with a Rogen config unless `rojo` has what its default.project.json says. */
function project({ rojo, worktree = false, name = "game" } = {}) {
	const folder = join(HOME, `project${++projects}`);
	mkdirSync(folder);
	if (worktree) writeFileSync(join(folder, ".git"), "gitdir: elsewhere");
	else mkdirSync(join(folder, ".git"));
	writeFileSync(join(folder, rojo ? "default.project.json" : "default.rogen.json"), JSON.stringify({ name, ...rojo }));
	return findServable(folder);
}

/** A machine without Rojo or Rogen: `ports` is who serves on which, and `says` what a command prints and whether it ends with that. */
function fakeMachine(says) {
	const alive = new Set();
	const fake = {
		ports: new Map(),
		commands: [],
		ended: [],
		studioOn: new Set(),
		startApart: async (command, folder, output) => {
			fake.commands.push(command);
			const id = fake.commands.length;
			const { text = "", ends = false, serves } = says(command, folder);
			if (serves) fake.ports.set(serves, "game");
			if (!ends) alive.add(id);
			writeFileSync(output, text);
			return { id, started: id };
		},
		endTree: async ({ id }) => (alive.delete(id), fake.ended.push(id)),
		askRojo: async (port) => fake.ports.get(port),
		freePort: async () => 40_000,
		isAlive: (id) => alive.has(id),
		hasStudio: async (port) => fake.studioOn.has(port),
		startsWithinMs: 2_000,
	};
	return fake;
}

const serves = (port, more) => `${JSON.stringify({ write: {} })}\n${JSON.stringify({ serving: { project: "game", port, ...more } })}\n`;
const rogen = () =>
	fakeMachine((command) => {
		const port = Number(/--port (\d+)/.exec(command)?.[1] ?? 34872);
		return { text: serves(port), serves: port };
	});

describe("serving", () => {
	test("Rogen says when it serves already, takes a free port when its own is taken, and what is wrong with the project", async () => {
		const own = project();
		const running = fakeMachine(() => ({ text: serves(34872, { alreadyRunning: true }) }));
		assert.deepEqual(await new Servers(running).serve(own), { port: 34872, name: "game" });
		running.isAlive = () => false;
		await new Servers(running).endUnused(() => false);
		assert.deepEqual(running.ended, [], "it ended a server that somebody else started");

		const taken = fakeMachine((command) => (command.includes("--port") ? { text: serves(40_000) } : { ends: true, text: JSON.stringify({ diagnostics: [{ severity: "error", code: "serve.portTaken", message: "taken" }] }) }));
		assert.equal((await new Servers(taken).serve(own)).port, 40_000);
		assert.deepEqual(taken.commands, ['rogen serve "default.rogen.json" --json', 'rogen serve "default.rogen.json" --json --port 40000']);

		const broken = fakeMachine(() => ({ ends: true, text: JSON.stringify({ diagnostics: [{ severity: "error", code: "config.invalidSyntax", message: "invalid JSONC" }] }) }));
		await assert.rejects(new Servers(broken).serve(project()), /rogen can't serve .*: invalid JSONC/);
		const missing = fakeMachine(() => ({ ends: true, text: "'rogen' is not recognized" }));
		await assert.rejects(new Servers(missing).serve(project()), /'rogen' is not recognized/);
	});

	test("two that ask at once get one server, and a later bridge finds it", async () => {
		const own = project();
		const on = rogen();
		const servers = new Servers(on);
		await Promise.all([servers.serve(own), servers.serve(own)]);
		await new Servers(on).serve(own);
		assert.equal(on.commands.length, 1);
	});

	test("plain Rojo: the server that is there, but not for a worktree, which has the same name and other files", async () => {
		const on = fakeMachine((command) => ({ serves: Number(/--port (\d+)/.exec(command)[1]) }));
		on.ports.set(34900, "game");
		const rojo = { servePort: 34900 };
		assert.equal((await new Servers(on).serve(project({ rojo }))).port, 34900);
		assert.equal(on.commands.length, 0);
		assert.equal((await new Servers(on).serve(project({ rojo, worktree: true }))).port, 40_000);
		assert.deepEqual(on.commands, ['rojo serve "default.project.json" --port 40000']);
	});

	test("a server that is gone isn't taken for another project's on its port, when its number is some other process's by now", async () => {
		const own = project({ rojo: { servePort: 34900 } });
		const on = fakeMachine((command) => ({ serves: Number(/--port (\d+)/.exec(command)[1]) }));
		assert.equal((await new Servers(on).serve(own)).port, 34900);
		on.ports.set(34900, "another");
		assert.deepEqual(await new Servers(on).serve(own), { port: 40_000, name: "game" });
		assert.equal((await new Servers(on).serve(own)).port, 40_000);
		assert.equal(on.commands.length, 2);
	});

	test("a server ends once its windows are closed, unless some other Studio is on it", async () => {
		const own = project();
		const on = rogen();
		const servers = new Servers(on);
		await servers.serve(own);
		await servers.endUnused(() => false);
		assert.deepEqual(on.ended, [], "no window has used it yet");
		servers.usedBy(own.config, "window");
		await servers.endUnused((window) => window === "window");
		on.studioOn.add(34872);
		await servers.endUnused(() => false);
		assert.deepEqual(on.ended, []);
		on.studioOn.clear();
		await servers.endUnused(() => false);
		assert.deepEqual(on.ended, [1]);
	});
});

/** The door in one window's Rojo, as Door.luau answers. */
function fakeDoor({ before, changes = { deletes: [], deleted: 0, edits: [], edited: 0, added: 1 }, status = "NotConnected", address } = {}) {
	const door = { status, address, before, asked: [], project: address && "game" };
	const said = () => ({ status: door.status, address: door.address, before: door.before, project: door.project, failure: door.failure, changes: door.status === "NotConnected" ? undefined : changes });
	door.onCall = ({ arguments: { action, to } }) => {
		if (action !== "rojo") return undefined;
		if (door.isMissing) return { content: [] };
		if (to) {
			door.asked.push(to);
			const isFree = to.isSure || (to.isKnown && changes.deleted === 0);
			Object.assign(door, isFree ? { status: "Connected", address: `http://localhost:${to.port}`, project: "game" } : { status: "Asking" });
		}
		return { structuredContent: { rojo: said() } };
	};
	return door;
}

/** An agent, and windows with these doors. */
async function setUp(t, doors, on = rogen()) {
	rmSync(join(HOME, "synced.json"), { force: true });
	rmSync(join(HOME, "serving.json"), { force: true });
	const chats = new Set([1]);
	let sync;
	const here = await serveHere(t, {
		opened: (registry) => new OpenedWindows(registry),
		syncing: (registry, opened) => (sync = new Syncing(registry, opened, new Servers(on), { ...syncing, isAlive: (id) => chats.has(id), loadsWithinMs: 20, unusedAfterMs: 20 })),
	});
	const plug = (name, door, tools = pluginTools) => connectPlugin(here.box, { placeName: name, placeId: `file-${name}-0`, tools, onCall: door.onCall });
	const windows = {};
	for (const [name, door] of Object.entries(doors)) windows[name] = await plug(name, door);
	const say = async (code) => textOf(await here.execute({ code }));
	const syncOf = (which, more = "", place = "") => say(`return (await tart${place}.sync({ project: ${JSON.stringify(which.config)}${more} })).text;`);
	return { ...here, sync, on, chats, plug, windows, say, syncOf };
}

describe("tart.sync", () => {
	test("connects the place that synced with this project before, whichever others are open, and answers at once the next time", async (t) => {
		const [mine, other] = [fakeDoor({ before: "game" }), fakeDoor({ before: "another" })];
		const own = project();
		const { syncOf, on } = await setUp(t, { Mine: mine, Other: other });
		assert.match(await syncOf(own), /^Mine\w* is in sync with game \(port 34872\) now, .*Coming in: 1 added/);
		assert.equal(mine.asked[0].isKnown, true);
		assert.deepEqual(other.asked, []);
		assert.match(await syncOf(own), /in sync with game already/);
		assert.equal(on.commands.length, 1);
	});

	test("asks which of several windows is meant when no place knows the project, and takes the one that is named", async (t) => {
		const doors = { One: fakeDoor(), Two: fakeDoor() };
		const own = project();
		const { syncOf, say } = await setUp(t, doors);
		assert.match(await syncOf(own), /None of the open places has synced with this project before, so say which: tart\.place\("One\w*"\)\.sync\(\)/);
		const [, two] = JSON.parse(await say("return tart.places();"));
		const place = `.place(${JSON.stringify(two)})`;
		assert.match(await syncOf(own, "", place), /isn't in sync yet, as this place hasn't synced with this project before: 1 added[^]*overwrite: true/);
		assert.match(await syncOf(own, ", overwrite: true", place), /^Two\w* is in sync/);
		assert.deepEqual(doors.One.asked, []);
	});

	test("stops when files would delete what only Studio has, naming it", async (t) => {
		const changes = { deletes: ["Workspace.Mine (Folder)"], deleted: 3, edits: [], edited: 0, added: 0 };
		const { syncOf } = await setUp(t, { Mine: fakeDoor({ before: "game", changes }) });
		const own = project();
		assert.match(await syncOf(own), /as it would delete what the files don't have: 3 deleted \(Workspace\.Mine \(Folder\) and 2 more\)/);
		assert.match(await syncOf(own, ", overwrite: true"), /is in sync/);
	});

	test("a worktree of the project isn't known by its name, nor is another folder than the last one", async (t) => {
		const door = fakeDoor({ before: "game" });
		const { syncOf } = await setUp(t, { Mine: door });
		assert.match(await syncOf(project({ worktree: true })), /hasn't synced with this project before/);
		door.status = "NotConnected";
		await syncOf(project());
		door.status = "NotConnected";
		assert.match(await syncOf(project()), /hasn't synced with this project before/);
	});

	test("a place that was never saved isn't known, as all of those share an id", async (t) => {
		const door = fakeDoor();
		const { box, syncOf } = await setUp(t, {});
		await connectPlugin(box, { onCall: door.onCall });
		const own = project();
		assert.match(await syncOf(own, ", overwrite: true"), /is in sync/);
		door.status = "NotConnected";
		assert.match(await syncOf(own), /hasn't synced with this project before/);
	});

	test("waits for a window that is on its way back instead of taking the only other one", async (t) => {
		const doors = { Mine: fakeDoor({ before: "game" }), Other: fakeDoor() };
		const { windows, syncOf, registry } = await setUp(t, doors);
		const { back } = await windows.Mine.drop();
		await until(() => registry.all().length === 1);
		const reply = syncOf(project());
		await back;
		assert.match(await reply, /^Mine\w* is in sync/);
		assert.deepEqual(doors.Other.asked, []);
	});

	test("says so when somebody connected the window already", async (t) => {
		const door = fakeDoor({ before: "game", status: "Connected", address: "http://localhost:34872" });
		const { syncOf } = await setUp(t, { Mine: door });
		assert.match(await syncOf(project()), /is in sync with game \(port 34872\) already/);
		assert.deepEqual(door.asked, []);
	});

	test("leaves a window alone that is syncing with something else, or that Rojo asks about something else", async (t) => {
		for (const status of ["Connected", "Asking"]) {
			const door = fakeDoor({ before: "game", status, address: "http://localhost:5000" });
			const { syncOf } = await setUp(t, { Mine: door });
			assert.match(await syncOf(project(), ", overwrite: true"), /is syncing with game at http:\/\/localhost:5000, and not with/);
			assert.deepEqual(door.asked, []);
		}
	});

	test("an older plugin of Tart's isn't sent what it would take for a stop", async (t) => {
		const door = fakeDoor();
		const older = pluginTools.map((tool) => (tool.name === "peer" ? { ...tool, inputSchema: { type: "object" } } : tool));
		const { plug, syncOf } = await setUp(t, {});
		const window = await plug("Old", door, older);
		assert.match(await syncOf(project()), /too old for this[^]*press Update/);
		assert.equal(window.calls.length, 0);
	});

	test("by itself: a place that had this project last, now or when it opens later, but none that somebody disconnected", async (t) => {
		const own = project();
		const [here, stopped, unknown, later] = [fakeDoor({ before: "game" }), fakeDoor({ before: "game", status: "Disconnected" }), fakeDoor(), fakeDoor({ before: "game" })];
		// Rojo reconnects a place by itself too, and then asks.
		const [rojos, elsewhere] = [34872, 5000].map((port) => fakeDoor({ before: "game", status: "Asking", address: `http://localhost:${port}` }));
		const { sync, plug, chats, on } = await setUp(t, { Here: here, Stopped: stopped, Unknown: unknown, Rojos: rojos, Elsewhere: elsewhere });
		sync.want(own, 1);
		await until(() => here.status === "Connected" && rojos.status === "Connected");
		await plug("Later", later);
		await until(() => later.status === "Connected");
		assert.deepEqual([stopped.asked, unknown.asked, elsewhere.asked], [[], [], []]);
		assert.equal(on.commands.length, 1);

		chats.clear();
		const afterwards = fakeDoor({ before: "game" });
		const window = await plug("Afterwards", afterwards);
		await wait(50);
		assert.equal(window.calls.length, 0, "the chat is gone");
	});
});

test("a chat that starts in a game's folder has the place that knows it connected, without a call", async (t) => {
	const rojo = createServer((_, reply) => reply.end(Buffer.from("\x81\xabprojectName\xa4game", "latin1"))).listen(0, "127.0.0.1");
	await once(rojo, "listening");
	const { port } = rojo.address();
	const box = await sandbox();
	const chat = startClient({ env: { ...box.env, TART_AUTO_SYNC: "" } }, { cwd: dirname(project({ rojo: { servePort: port } }).config) });
	t.after(async () => {
		await chat.stop();
		rojo.close();
		box.remove();
	});
	await untilOwner(chat);
	const door = fakeDoor({ before: "game" });
	await connectPlugin(box, { placeName: "Mine", placeId: "1", onCall: door.onCall });
	await until(() => door.status === "Connected");
	assert.deepEqual(door.asked.map(({ port, isUnasked }) => [port, isUnasked]), [[String(port), true]]);
});

describe("Rojo's plugin", () => {
	const file = join(PLUGINS, "RojoManagedPlugin.rbxm");
	const built = new Map();
	const build = (start = ROJO_START) => {
		if (built.has(start)) return writeFileSync(file, built.get(start));
		const folder = join(HOME, "rojo");
		mkdirSync(folder, { recursive: true });
		for (const [name, text] of [["Start.server.lua", start], ["App.lua", "return 1"], ["Other.server.lua", "print(2)"]]) writeFileSync(join(folder, name), text);
		writeFileSync(join(folder, "default.project.json"), JSON.stringify({ name: "Rojo", tree: { $className: "Folder", Plugin: { $path: "Start.server.lua", App: { $path: "App.lua" } }, Other: { $path: "Other.server.lua" } } }));
		execFileSync("rojo", ["build", folder, "-o", file], { stdio: "ignore", cwd: join(import.meta.dirname, "..", "..") });
		built.set(start, readFileSync(file));
	};
	const sources = () => Object.fromEntries(readPlace(file).filter(({ properties }) => properties.has("Source")).map(({ name, properties }) => [name, Buffer.from(properties.get("Source"), "latin1").toString()]));

	test("gets the door ahead of its own start and nothing else, and an older door is replaced", () => {
		build();
		const before = sources();
		const once = withDoor(readFileSync(file));
		assert.ok(withDoor(once).equals(once));
		writeFileSync(file, once);
		const { Plugin, ...others } = sources();
		assert.ok(Plugin.startsWith(`-- tart:door ${doorHash()}\n`) && Plugin.includes("TartRojoDoor") && Plugin.endsWith(ROJO_START));
		assert.deepEqual(others, { App: before.App, Other: before.Other });

		build(`-- tart:door old\nold()\n-- tart:door ends\n${ROJO_START}`);
		writeFileSync(file, withDoor(readFileSync(file)));
		assert.equal(sources().Plugin, Plugin);
	});

	test("is written only with what a person was shown, and put back by itself once they agreed", () => {
		build();
		const offer = pendingDoor();
		assert.equal(offer.destination, file);
		assert.equal(restoreDoor(), false);
		assert.throws(() => applyDoor("another"), /changed since it was offered/);
		assert.equal(findRojoPlugin().door, undefined);
		applyDoor(offer.sha256);
		assert.equal(findRojoPlugin().door, doorHash());
		assert.equal(pendingDoor(), undefined);

		build();
		assert.equal(restoreDoor(), true);
		assert.equal(findRojoPlugin().door, doorHash());
	});

	test("without the door, the project is served and the user told what to press", async (t) => {
		build();
		rmSync(join(HOME, "rojo-door"), { force: true });
		const door = Object.assign(fakeDoor(), { isMissing: true });
		const { syncOf } = await setUp(t, { Mine: door });
		const own = project();
		assert.match(await syncOf(own), /game is served on port 34872, but Tart can't press Connect[^]*press Add beside Rojo/);
		rmSync(file);
		assert.match(await syncOf(own), /Rojo's plugin isn't in Studio's plugins folder/);
	});
});
