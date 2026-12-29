import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

process.env.TART_HOME = mkdtempSync(join(tmpdir(), "tart-context-"));
process.env.TART_GIT = "off";

const { config } = await import("../dist/config.js");
const { loadOrCreateToken } = await import("../dist/auth.js");
const { peerFrame, say } = await import("../dist/bridge/peer-frames.js");
const { openRegistry, openSession } = await import("../dist/bridge/stand-ins.testing.js");
const { classicTools, localService } = await import("../dist/mcp.js");
const { PLAYTEST, agentOf, connectPlugin, serveHere, textOf, until } = await import("./harness.mjs");
const { PROTOCOL_VERSION } = await import("../dist/protocol.js");

function editSession(id) {
	const tools = ["run_luau", "playtest", "get_logs", "run_timeline", "search_scripts", "profile_scripts"].map(name => ({
		name, description: name, inputSchema: { type: "object", properties: { code: { type: "string" } } },
	}));
	return openSession(id, undefined, tools);
}

test("loading hints preserve tool schemas and place routing", async () => {
	const registry = openRegistry(editSession("first"), editSession("second"));
	const list = await localService(registry).list();
	for (const id of ["first", "second"]) {
		const eager = list.find(tool => tool.name === id + "__run_luau");
		const specialist = list.find(tool => tool.name === id + "__profile_scripts");
		assert.equal(eager._meta["anthropic/alwaysLoad"], true);
		const upfront = list.filter(tool => tool.name.startsWith(id + "__") && tool._meta?.["anthropic/alwaysLoad"]);
		assert.deepEqual(upfront.map(tool => tool.name).sort(), [id + "__playtest", id + "__run_luau"]);
		assert.equal(list.filter(tool => tool.name.startsWith(id + "__")).length, 6);
		assert.equal(specialist._meta?.["anthropic/alwaysLoad"], undefined);
		assert.deepEqual(specialist.inputSchema, eager.inputSchema);
		assert.equal(registry.resolve(specialist.name).session.sessionId, id);
	}
});

test("the listing keeps its bytes while a remembered place disconnects and returns", async t => {
	const previous = config.listOfflineTools;
	config.listOfflineTools = true;
	t.after(() => { config.listOfflineTools = previous; });
	const first = editSession("place");
	const registry = openRegistry(first);
	const service = localService(registry);
	const listing = async () => JSON.stringify(classicTools(await service.list()));
	const online = await listing();

	registry.remove(first);
	assert.equal(await listing(), online);
	registry.add(editSession("place"));
	assert.equal(await listing(), online);
});

const contextOf = ({ heard }) => heard.filter(({ method }) => method?.startsWith("ctx/"));

test("timeline notifications stay in one place and reach each solo peer once", { timeout: 5000 }, async t => {
	const { box } = await serveHere(t);
	const [edit, other] = [await connectPlugin(box, { placeName: "Edit" }), await connectPlugin(box, { placeName: "Other" })];
	const solo = await edit.playtest({ role: "server", alsoClient: true });
	const tell = (method, params) => solo.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
	const value = { speed: 16, enabled: false };
	tell("ctx/set", { key: "r", value });
	void solo.request("ctx/snapshot", {});
	tell("ctx/clear", {});
	await solo.request("ctx/snapshot", {});
	// Whatever went to them before is there by the time this is answered.
	for (const window of [edit, other]) await window.request("echo");
	const { heard } = solo;
	assert.deepEqual(heard.map(({ method }) => method ?? "reply"), ["reply", "ctx/clear", "reply"]);
	assert.deepEqual(heard[0].result.values, { r: value });
	assert.deepEqual(heard[2].result.values, {});
	const updates = contextOf(edit);
	const { seq } = updates[0].params;
	assert.deepEqual(updates, [{ jsonrpc: "2.0", method: "ctx/set", params: { key: "r", value, seq } }, heard[1]]);
	assert.ok(heard[1].params.seq > seq);
	assert.deepEqual(contextOf(other), []);
});

test("a session that connects late hears what it missed, in the order the writes have", { timeout: 5000 }, async t => {
	const { registry, box } = await serveHere(t);
	const edit = await connectPlugin(box);
	const { context } = registry.get(edit.sessionId);
	const cleared = context.clear();
	const first = context.set("a", 1, "server");
	const second = context.set("b", 2, "server");
	const { heard } = await edit.playtest({ role: "server" });
	await until(() => heard.length >= 3);
	assert.deepEqual(heard.map(msg => [msg.method, msg.params]), [
		["ctx/clear", { seq: cleared }],
		["ctx/set", { key: "a", value: 1, seq: first }],
		["ctx/set", { key: "b", value: 2, seq: second }],
	]);
	assert.ok(cleared < first && first < second);
});

test("get_logs with onlyNew is told how far this chat has read each log, and no reply shows it", { timeout: 5000 }, async t => {
	const { service, box, execute } = await serveHere(t);
	const answer = (readTo) => () => ({ content: [{ type: "text", text: "a line" }], readTo });
	let cursor = 5;
	const edit = await connectPlugin(box, { onCall: () => answer({ edit: cursor })() });
	const server = await edit.playtest({ role: "server", onCall: answer({ server: 9 }) });
	const read = async (agent, args) => assert.doesNotMatch(textOf(await agent({ code: `return JSON.stringify(await tart.get_logs(${JSON.stringify(args)}))` })), /readTo/);
	await read(execute, {});
	await read(execute, { context: "server", match: "x" });
	await read(execute, { context: "server", onlyNew: true });
	await read((await agentOf(service)).execute, { onlyNew: true });
	assert.deepEqual([...edit.calls, ...server.calls].map((call) => call.arguments._readTo), [undefined, {}, undefined, { edit: 5, server: 9 }]);
	cursor = 4;
	await read(execute, {});
	await read(execute, { onlyNew: true });
	assert.deepEqual(edit.calls.at(-1).arguments._readTo, { edit: 5, server: 9 }, "an answer that comes late takes nothing back");
});

test("a window that is back before its old connection has gone keeps its playtest", async t => {
	const { registry, box } = await serveHere(t);
	const token = loadOrCreateToken();
	const connect = async players => {
		const before = registry.get("window");
		const socket = new WebSocket(`ws://127.0.0.1:${box.port}`);
		t.after(() => socket.terminate());
		await once(socket, "open");
		const params = { token, protocolVersion: PROTOCOL_VERSION, sessionId: "window", placeId: "1", placeName: "W", tools: [], players };
		socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/hello", params }));
		await until(() => ![undefined, before].includes(registry.get("window")), "its hello");
		for (const said of [say.opened, say.ready(PLAYTEST)]) socket.send(peerFrame(1, said));
		await until(() => registry.get("window").tests.get(PLAYTEST), "its playtest");
		return socket;
	};
	const old = await connect();
	const gone = once(old, "close");
	await connect({ [PLAYTEST]: [1] });
	await gone;
	assert.ok(registry.get("window").tests.get(PLAYTEST), "it ended with the old connection");
});

test("a capture during a playtest goes to the client unless it names a context", { timeout: 5000 }, async t => {
	const { registry, box } = await serveHere(t);
	const edit = await connectPlugin(box);
	const service = localService(registry);
	await service.call("capture_view", {});
	const peer = await edit.playtest({ role: "server", alsoClient: true });
	await service.call("capture_view", { devices: ["phone"] });
	await service.call("capture_view", { devices: ["phone"], context: "plugin" });
	await service.call("capture_view", {});
	assert.deepEqual([peer.calls.length, edit.calls.length], [2, 2]);
});
