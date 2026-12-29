// What one connection sends must stay that connection's problem.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket, { WebSocketServer } from "ws";

process.env.TART_HOME = mkdtempSync(join(tmpdir(), "tart-faults-"));

const { PLAYTEST, agentOf, connectPlugin, pluginTools, sandbox, textOf, until, wait } = await import("./harness.mjs");
const { loadOrCreateToken } = await import("../dist/auth.js");
const { BridgeLink, RefusedError } = await import("../dist/bridge-link.js");
const { CARRY, peerFrame, readPeerFrame, say } = await import("../dist/bridge/peer-frames.js");
const { config } = await import("../dist/config.js");
const { PROTOCOL_VERSION } = await import("../dist/protocol.js");
const { connectProxy } = await import("../dist/proxy.js");

const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const LARGE = 9_000_000;

/** The one bridge all of them talk to at once, each through windows of its own. */
let box, bridge, token;
let printed = "";
let isOver = false;
/** A session goes on looking for its bridge for good, which would keep this process running. */
const attach = ({ onLost }) => (isOver ? new Promise(() => {}) : connectProxy(onLost));

before(async () => {
	box = await sandbox();
	bridge = spawn(process.execPath, [entry, "--bridge"], { env: { ...box.env, TART_MAX_MESSAGE_MB: "10" }, stdio: ["ignore", "ignore", "pipe"] });
	bridge.stderr.on("data", (chunk) => (printed += chunk));
	await (await connectPlugin(box)).close();
	config.port = box.port;
	config.tokenPath = join(box.home, "token");
	token = loadOrCreateToken();
});

after(() => {
	isOver = true;
	bridge.kill();
	box.remove();
});

/** An agent's session on that bridge, without a process of its own. The folder is where its agent works. */
function sessionIn(folder) {
	const { cwd } = process;
	const there = resolve(folder);
	// Not chdir: a sandbox that another test starts meanwhile would look for the files of `node --import` there.
	process.cwd = () => there;
	try {
		return agentOf(new BridgeLink(attach));
	} finally {
		process.cwd = cwd;
	}
}

const text = (said) => ({ content: [{ type: "text", text: said }] });
const helloOf = (params) => JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/hello", params });

describe("one bridge", { concurrency: true }, () => {
	/** Sends `frames` on a connection of their own and waits until the bridge has answered or dropped it. */
	function sendAll(frames) {
		return new Promise((resolve) => {
			const socket = new WebSocket(`ws://127.0.0.1:${box.port}`);
			const heard = [];
			const done = () => {
				clearTimeout(timer);
				socket.terminate();
				resolve(heard);
			};
			const timer = setTimeout(done, 300);
			socket.on("open", () => frames.forEach((frame) => socket.send(frame)));
			socket.on("message", (raw) => heard.push(JSON.parse(raw.toString())));
			socket.on("close", done);
			socket.on("error", done);
		});
	}

	function get(path) {
		return new Promise((resolve) => {
			const asked = request({ host: "127.0.0.1", port: box.port, path }, (reply) => resolve(reply.resume().statusCode));
			asked.on("error", (err) => resolve(err.code));
			asked.end();
		});
	}

	test("nothing a connection sends ends the bridge", async () => {
		const window = await connectPlugin(box);
		const accepted = helloOf({ token, protocolVersion: PROTOCOL_VERSION, sessionId: "odd", placeId: "9", placeName: "Odd", tools: [] });
		const alive = (what) => assert.equal(bridge.exitCode, null, `${what} ended it:\n${printed}`);

		for (const frame of ["null", "5", "[]", helloOf({ token: "é".repeat(token.length) }), helloOf(null)]) {
			await sendAll([frame]);
			alive(frame);
		}
		assert.equal(await get("//"), 426);
		alive("GET //");
		for (const odd of [{ id: 2, method: 5 }, { id: 2, method: "tool/progress" }, { id: 2, result: { content: [null] } }]) {
			const socket = new WebSocket(`ws://127.0.0.1:${box.port}`);
			await once(socket, "open");
			socket.send(accepted);
			await once(socket, "message");
			const heard = [];
			socket.on("message", (raw) => heard.push(raw.toString()));
			socket.send(JSON.stringify(odd));
			socket.send('{"jsonrpc":"2.0","id":"after","method":"echo"}');
			await until(() => socket.readyState !== WebSocket.OPEN || heard.some((message) => message.includes('"after"')));
			socket.terminate();
			alive(JSON.stringify(odd));
		}
		assert.equal((await window.request("test/status")).error, undefined);
	});

	test("a call too large for one frame, but not for the bridge, reaches Studio once, through a shared bridge", async () => {
		const studio = await connectPlugin(box, { placeName: "Large", onCall: ({ arguments: { code } }) => text(`got ${code.length}`) });
		const session = await sessionIn(".");
		const run = (length) => session.execute({ code: `return tart.place("Large").run_luau({ code: "x".repeat(${length}), format: "text" })` });
		const answer = await run(LARGE);
		assert.equal(textOf(answer), `got ${LARGE}`);
		assert.equal(studio.calls.length, 1);
		const tooLarge = await run(LARGE + 2_000_000);
		assert.match(textOf(tooLarge), /It is \d+ MB and Tart's bridge takes 10 MB, so nothing was sent to Studio/);
	});

	test("whatever the server sends Studio past what one frame takes comes in parts", async () => {
		const long = "x".repeat(5_000_000);
		const studio = await connectPlugin(box, { onCall: () => text(long) });
		const { result } = await studio.request("tool/invoke", { name: "run_luau", arguments: { code: "x" } });
		assert.equal(result.result.content[0].text, long);
		assert.ok(studio.largestFrame() < 4.1 * 1024 * 1024, `a frame of ${studio.largestFrame()} bytes`);
	});

	test("a call that costs Studio its connection each time it is sent ends at its own timeoutSeconds, not at the tool's limit", async (t) => {
		const runLuau = pluginTools.find(({ name }) => name === "run_luau");
		const most = runLuau.inputSchema.properties.timeoutSeconds.maximum;
		// Room for one second past what a call asks for, where the real one leaves fourteen.
		const tools = [{ ...runLuau, timeoutMs: (most + 1) * 1_000 }];
		const params = { token, protocolVersion: PROTOCOL_VERSION, sessionId: "fragile", placeId: "9", placeName: "Fragile", tools };
		let drops = 0;
		const dial = () => {
			if (t.signal.aborted) return;
			const socket = new WebSocket(`ws://127.0.0.1:${box.port}`);
			t.after(() => socket.terminate());
			socket.on("error", () => {});
			socket.on("open", () => socket.send(helloOf(params)));
			socket.on("message", (raw) => {
				if (!raw.toString().includes('"tool/call"')) return;
				drops += 1;
				socket.terminate();
				setTimeout(dial, 250);
			});
		};
		dial();
		const session = await sessionIn(".");
		await until(async () => textOf(await session.execute({ code: "return tart.places()" })).includes('"Fragile'));
		const startedAt = Date.now();
		const answer = await session.execute({ code: 'return tart.place("Fragile").run_luau({ code: "fatal", timeoutSeconds: 1, format: "text" })' });
		const took = Date.now() - startedAt;
		assert.match(textOf(answer), /did not finish before its deadline/);
		assert.ok(took < 10_000, `it took ${took} ms`);
		assert.ok(drops > 1, "the connection never dropped twice, so this proves nothing");
	});

	test("a plugin or session of another version is told to update both, in one line", async () => {
		for (const [who, params] of [["the plugin", { protocolVersion: 3 }], ["the plugin", {}], ["this session", { protocolVersion: 3, role: "proxy" }]]) {
			const socket = new WebSocket(`ws://127.0.0.1:${box.port}`);
			// Two messages can come in one read, and one that nobody waits for yet is kept here.
			const heard = on(socket, "message");
			const next = async () => JSON.parse((await heard.next()).value[0]);
			await once(socket, "open");
			socket.send(helloOf({ token, ...params }));
			const { error } = await next();
			assert.equal(error.message, `${who} is version ${params.protocolVersion ?? "unknown"} and the server ${PROTOCOL_VERSION}: update both from the same clone`);
			if (params.role) {
				await once(socket, "close");
				continue;
			}
			// Its window can still get the plugin that fits, and nothing else.
			const { method, params: offered } = await next();
			assert.equal(method, "updates/state");
			assert.ok("plugin" in offered);
			const ask = async (asked, params) => {
				socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: asked, params }));
				return next();
			};
			assert.deepEqual((await ask("updates/check", {})).result, { ok: true, ...offered });
			assert.match((await ask("plugin/update-apply", { sha256: "not the one offered" })).error.message, /changed since it was offered|nothing to update/);
			assert.match((await ask("tool/invoke", { name: "reply" })).error.message, /can only update/);
			socket.terminate();
		}
	});

	/** An edit window with one playtest DataModel linked, as the frames on its socket. */
	async function linkedWindow(t, word = say.ready(PLAYTEST)) {
		const open = async (url) => {
			const socket = new WebSocket(url);
			const heard = [];
			const waiting = new Set();
			socket.on("message", (raw) => {
				heard.push(raw.toString());
				for (const check of waiting) check();
			});
			t.after(() => socket.terminate());
			await once(socket, "open");
			const next = (what, find) =>
				new Promise((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error(`no ${what} among ${heard.join("\n")}`)), 3_000);
					const check = () => {
						const found = heard.map((text) => (find instanceof RegExp ? find.exec(text) : find(readPeerFrame(text)))).find(Boolean);
						if (!found) return;
						clearTimeout(timer);
						waiting.delete(check);
						resolve(found);
					};
					waiting.add(check);
					check();
				});
			return { socket, heard, next };
		};
		const window = await open(`ws://127.0.0.1:${box.port}`);
		const tools = [{ name: "reply", description: "x", inputSchema: { type: "object" } }];
		window.socket.send(helloOf({ token, protocolVersion: PROTOCOL_VERSION, sessionId: randomUUID(), placeId: "1", placeName: "W", tools }));
		await window.next("welcome", /"ok":true/);
		const relay = (body) => window.socket.send(peerFrame(1, body));
		relay(say.opened);
		if (word) relay(word);
		const address = await window.next("address", (frame) => frame?.url);
		const hello = helloOf({ sessionId: "p", role: "server" });
		return { window, relay, address, hello, open };
	}

	test("what a playtest DataModel asked for is cancelled when its own socket drops", async (t) => {
		const { window, relay, address, hello, open } = await linkedWindow(t);
		const own = await open(address);
		relay(hello);
		relay(say.moved);
		own.socket.send(CARRY);
		await window.next("move", (frame) => frame?.kind === "moved");
		own.socket.send(JSON.stringify({ id: 2, method: "tool/invoke", params: { name: "reply", arguments: { context: "plugin" } } }));
		const [, id] = await window.next("call", /"id":"([^"]+)","method":"tool\/call"/);
		own.socket.terminate();
		await window.next("cancel", new RegExp(`"method":"tool/cancel","params":{"id":"${id}"}`));
	});

	test("a playtest DataModel's own socket takes nothing but `carry` first, and costs it only that socket", async (t) => {
		const { window, relay, address, hello, open } = await linkedWindow(t);
		const own = await open(address);
		own.socket.send(hello);
		assert.equal((await once(own.socket, "close"))[0], 1008);
		assert.deepEqual(own.heard, []);
		relay(hello);
		await window.next("welcome", (frame) => /"ok":true/.test(frame?.body));
	});

	test("a hello before its window has said which DataModel it is from is refused", async (t) => {
		for (const [word, role] of [["", "server"], ["", "client"], [say.ready(PLAYTEST), "client"]]) {
			const { window, relay } = await linkedWindow(t, word);
			relay(helloOf({ sessionId: "p", role }));
			await window.next("refusal", (frame) => /hasn't said which/.test(frame?.body));
			await window.next("end", (frame) => frame?.kind === "gone");
		}
	});

	test("a connection that was refused can't try again before it has closed", async () => {
		const socket = new WebSocket(`ws://127.0.0.1:${box.port}`);
		await once(socket, "open");
		const closed = once(socket, "close");
		socket.send(helloOf({ token: "wrong" }));
		socket.send(helloOf({ token, protocolVersion: PROTOCOL_VERSION, sessionId: "second", placeId: "9", placeName: "Second Try", tools: [] }));
		await closed;
		await connectPlugin(box, { placeName: "Good Try" });
		await until(() => printed.includes("Good Try connected"));
		assert.doesNotMatch(printed, /Second Try/);
	});

	test("a DataModel whose own socket died before its hello was read stays in its playtest, and each hello is answered before what came after it", async (t) => {
		const { window, address, hello, open } = await linkedWindow(t, "");
		const own = await open(address);
		own.socket.send(CARRY);
		await wait(50);
		own.socket.terminate();
		await wait(50);
		// All in one read, as from a window that stalled.
		const { _socket: raw } = window.socket;
		raw.cork();
		for (const body of [say.ready(PLAYTEST), hello, say.moved, hello.replace('"id":1', '"id":2')]) window.socket.send(peerFrame(1, body));
		raw.uncork();
		await window.next("second welcome", (frame) => /"id":2/.test(frame?.body));
		const said = window.heard.flatMap((text) => readPeerFrame(text) ?? []).map(({ kind, body }) => (kind === "payload" ? JSON.parse(body).id : kind));
		assert.deepEqual(said, ["socket", 1, "moved", 2]);
	});

	test("an edit window may update Tart, and a DataModel of its playtest may not", async () => {
		const studio = await connectPlugin(box, { placeName: "Updating" });
		const peer = await studio.playtest({ role: "server" });
		assert.equal((await studio.request("updates/check", {})).result.ok, true);
		for (const method of ["updates/check", "server/update-apply", "plugin/update-apply"]) assert.match((await peer.request(method, {})).error.message, /only the edit session/);
	});

	test("an address Studio didn't use is worth nothing once its DataModel says it stays on the link", async (t) => {
		const { window, relay, address, hello } = await linkedWindow(t);
		relay(hello);
		await window.next("welcome", (frame) => frame && /"ok":true/.test(frame.body));
		relay(say.stay);
		window.socket.send('{"jsonrpc":"2.0","id":"after","method":"echo"}');
		await window.next("echo", /"after"/);
		const late = new WebSocket(address);
		const [outcome] = await Promise.race([once(late, "error"), once(late, "open")]);
		late.terminate();
		assert.match(String(outcome?.message), /Unexpected server response: 401/);
	});

	test("a window that sends its tools again has the new ones at once, and one it got wrong changes nothing", async () => {
		const studio = await connectPlugin(box, { placeName: "Reloading", tools: [{ name: "get_tree", description: "Waves.", inputSchema: { type: "object" } }], onCall: ({ name }) => text(`ran ${name}`) });
		const session = await sessionIn(box.home);
		const run = async (tool) => textOf(await session.execute({ code: `return await tart.place("Reloading").${tool}()` }));
		assert.equal(await run("get_tree"), "ran get_tree");
		assert.ok((await studio.request("tools/changed", { tools: "none" })).error);
		assert.equal(await run("get_tree"), "ran get_tree");
		assert.equal((await studio.request("tools/changed", { tools: [{ name: "get_logs", description: "Waves.", inputSchema: { type: "object" } }] })).error, undefined);
		assert.equal(await run("get_logs"), "ran get_logs");
	});

	test("a window runs one playtest of Tart's at a time, and the next once Studio is done with it", async () => {
		const studio = await connectPlugin(box, { placeName: "Testing" });
		const { result } = await studio.request("test/start", { players: 1 });
		assert.match((await studio.request("test/start", { players: 1 })).error.message, /already running/);
		await studio.request("test/ended", { id: result.id });
		assert.ok((await studio.request("test/start", { players: 1 })).result.id);
	});

	test("a call that waits for its game to get ready doesn't time out meanwhile, and only its reply says how long that took", async () => {
		const tool = (name) => ({ name, description: "Waves.", inputSchema: { type: "object" }, timeoutMs: 3_000 });
		const studio = await connectPlugin(box, {
			placeName: "Building",
			tools: [tool("get_tree"), tool("get_logs")],
			onCall: async ({ id, name }) => {
				if (name === "get_logs") return wait(500).then(() => text("other"));
				const { result } = await studio.request("test/start", { players: 1 }, id);
				await wait(1_300);
				await studio.playtest({ role: "server", alsoClient: true, player: 1, test: result.id, onCall: () => wait(2_000).then(() => ({ content: [], structuredContent: { waited: false } })) });
				assert.equal((await studio.request("test/await", { clients: 1 }, id)).result.connected, true);
				assert.equal((await studio.request("test/ready", {}, id)).result.problem, undefined);
				return text("began");
			},
		});
		const session = await sessionIn(box.home);
		const run = async (name) => textOf(await session.execute({ code: `return await tart.place("Building").${name}()` }));
		const [began, other] = await Promise.all([run("get_tree"), run("get_logs")]);
		assert.match(began, /^began\nReady 2\.\ds after connecting\.$/);
		assert.equal(other, "other");
	});

	test("a copy of the server outside a clone runs on a machine without git", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "tart-no-git-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const dist = join(root, "server", "dist");
		mkdirSync(dist, { recursive: true });
		for (const file of ["config.js", "server-update.js"]) copyFileSync(join(dirname(entry), file), join(dist, file));
		writeFileSync(join(root, "package.json"), '{"type":"module"}');
		// Windows gives a new process its own ProgramFiles back, so it's cleared from inside.
		const code = `process.env.PATH = process.env.ProgramFiles = process.env.LOCALAPPDATA = "";
			const { gitProblem } = await import(${JSON.stringify(pathToFileURL(join(dist, "server-update.js")).href)});
			await new Promise((resolve) => setTimeout(resolve, 200));
			console.log(await gitProblem());`;
		const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, TART_GIT: "" }, stdio: ["ignore", "pipe", "ignore"] });
		let printed = "";
		child.stdout.on("data", (chunk) => (printed += chunk));
		await once(child, "close");
		assert.match(printed, /isn't a git clone/);
	});

	test("a script's file is the one in the project of the chat that asked, whoever started the bridge", async (t) => {
		const path = ["ReplicatedStorage", "Shop"];
		const write = (source, call) => studio.request("source/write", { path, className: "ModuleScript", source }, call);
		const ended = [];
		let meet = Promise.resolve();
		const studio = await connectPlugin(box, {
			placeName: "Shared",
			onCall: async ({ id, arguments: { script, source, code } }) => {
				await meet;
				if (source === "slow") {
					await until(() => studio.cancelled.includes(id));
					ended.push(await write("put back", id));
					return text("put back");
				}
				if (source === "restore") {
					const over = (held) => studio.request("source/write", { path, className: "ModuleScript", source: held, base: "candidate", isRestore: true }, id);
					return text(`${(await over("old")).error?.message}; ${(await over("put back")).error?.message}`);
				}
				if (source === "drift") {
					const drift = await studio.request("source/drift", { scripts: [{ path, className: "ModuleScript", hash: 1 }, { path: "Shop", hash: 1 }] }, id);
					return text(drift.error?.message ?? drift.result.drift.map(({ path, problem }) => `${path} ${problem}`).join());
				}
				const { error, result } = code ? await studio.request("tool/invoke", { name: "apply_fix", arguments: { script: "nested", source: code } }, id) : await write(source, id);
				return text(error?.message ?? (script === undefined ? "passed on" : result.file));
			},
		});
		const chat = async (hasProject) => {
			const root = mkdtempSync(join(tmpdir(), "tart-project-"));
			const file = join(root, "src", "Shop.luau");
			mkdirSync(dirname(file));
			writeFileSync(file, "old");
			if (hasProject) writeFileSync(join(root, "default.project.json"), JSON.stringify({ tree: { ReplicatedStorage: { $path: "src" } } }));
			const client = await sessionIn(root);
			t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
			return {
				fix: async (source) => textOf(await client.execute({ code: `return tart.place("Shared").apply_fix({ script: "x", source: "${source}" })` })),
				start: (source, signal) => client.execute({ code: `return tart.place("Shared").apply_fix({ script: "x", source: "${source}" })` }, signal),
				nest: async (code) => textOf(await client.execute({ code: `return tart.place("Shared").run_luau({ code: "${code}", format: "text" })` })),
				saved: () => readFileSync(file, "utf8"),
			};
		};
		const [first, second, none] = await Promise.all([chat(true), chat(true), chat(false)]);
		await first.fix("one");
		await second.fix("two");
		assert.deepEqual([first.saved(), second.saved()], ["one", "two"]);
		assert.equal(await second.nest("three"), "passed on");
		assert.deepEqual([first.saved(), second.saved()], ["one", "three"]);
		assert.match(await none.fix("four"), /Rojo project/);
		assert.equal(await first.fix("drift"), "ReplicatedStorage.Shop differs");

		const caller = new AbortController();
		const gone = first.start("slow", caller.signal).catch(() => {});
		await until(() => studio.calls.at(-1).arguments.source === "slow");
		caller.abort();
		await until(() => ended.length > 0);
		await gone;
		assert.deepEqual([ended[0].error, first.saved()], [undefined, "put back"], "a cancelled call puts back what it wrote");
		assert.match(await first.fix("restore"), /Shop[.]luau was edited meanwhile, which that would undo; undefined$/, "only what isn't back already counts as somebody's edit");
		assert.equal(first.saved(), "put back");

		const before = studio.calls.length;
		let go;
		meet = new Promise((resolve) => (go = resolve));
		const both = [first.fix("five"), second.fix("five")];
		await until(() => studio.calls.length >= before + 2);
		go();
		for (const answer of await Promise.all(both)) assert.match(answer, /Shop\.luau/);
		assert.deepEqual([first.saved(), second.saved()], ["five", "five"]);
	});
});

// These two change what the whole process goes by, so they run by themselves.
test("another program on Tart's port is named, whether it says nothing or something else", { timeout: 10_000 }, async (t) => {
	let kept;
	const silent = createServer((socket) => (kept = socket.on("error", () => {})));
	const chatty = createHttpServer();
	new WebSocketServer({ server: chatty }).on("connection", (socket) => socket.send("hello"));
	const own = config.port;
	t.after(() => {
		config.port = own;
		kept?.destroy();
		silent.close();
		chatty.close();
	});
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const other of [silent, chatty]) {
		other.listen(0, "127.0.0.1");
		await once(other, "listening");
		config.port = other.address().port;
		const refused = assert.rejects(connectProxy(() => {}), { name: "Error", constructor: RefusedError, message: /is held by something that isn't answering as Tart/ });
		if (other === silent) {
			await once(silent, "connection");
			t.mock.timers.tick(5_000);
		}
		await refused;
	}
});

test("a session the bridge refuses soon says why, and stays to say it again", async (t) => {
	const { tokenPath } = config;
	config.tokenPath = join(process.env.TART_HOME, "another-token");
	loadOrCreateToken();
	t.after(() => {
		config.tokenPath = tokenPath;
		loadOrCreateToken();
	});
	const { execute } = await agentOf(new BridgeLink(attach, { retryMs: 100 }));
	for (let ask = 0; ask < 2; ask++) {
		const asked = Date.now();
		assert.match(textOf(await execute({ code: "return tart.places()" })), /refused this session \(invalid token\)\. Nothing was sent to Studio/);
		assert.ok(Date.now() - asked < 10_000);
	}
});
