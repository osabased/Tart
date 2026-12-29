import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { connectPlugin, pluginTools, sandbox, startClient, textOf } from "./harness.mjs";

/** Characters every agent pays in every session: the tool list plus the server's instructions. */
const UPFRONT_BUDGET = { code: 3_380, hybrid: 9_100 };

const listBytes = async (client) => JSON.stringify((await client.request("tools/list")).tools);

const servers = {};
before(async () => {
	for (const mode of ["code", "hybrid"]) {
		const box = await sandbox();
		const client = startClient(box, { env: { TART_MODE: mode, TART_MAX_MESSAGE_MB: "20" } });
		const { instructions } = await client.initialize();
		servers[mode] = { box, client, instructions, first: await listBytes(client) };
	}
});
after(async () => {
	for (const { box, client } of Object.values(servers)) {
		await client.stop();
		box.remove();
	}
});

// First, because a call waits a while for windows that just closed.
test("a window is told how large a message may be, and a query there reads the running playtest as data, without the wait for output", async () => {
	const { box, client } = servers.code;
	const edit = await connectPlugin(box);
	assert.equal(edit.welcome.maxMessageBytes, 20 * 1024 * 1024);
	const peer = await edit.playtest({
		role: "server",
		onCall: () => ({ structuredContent: { ok: true, value: { total: 3, counts: { Part: 3 } }, logs: [] } }),
	});
	const result = await client.execute({ code: 'return (await tart.query({ class: "Part", count: true, context: "server" })).data.counts;' });
	assert.equal(textOf(result), '{"Part":3}');
	assert.equal(peer.calls[0].arguments._quiet, true);
	assert.equal(edit.calls.length, 0);
});

test("a request past the SDK's own 10 MB runs, and one past Tart's limit is refused and the next still answered", async () => {
	const { client } = servers.code;
	const run = async (length) => textOf(await client.execute({ code: "return luau.length", luau: "x".repeat(length) }));
	assert.equal(await run(12_000_000), "12000000");
	await assert.rejects(run(22_000_000), /that request is 21 MB and Tart takes 20 MB, so nothing ran/);
	assert.equal(await run(5), "5");
});

for (const [mode, budget] of Object.entries(UPFRONT_BUDGET)) {
	test(`the up-front text stays under budget, and keeps its bytes whatever connects (${mode})`, async () => {
		const { box, client, instructions, first } = servers[mode];
		const size = first.length + instructions.length;
		assert.ok(size <= budget, `up-front text is ${size} characters, over the ${budget} budget`);

		const same = async (when) => assert.equal(await listBytes(client), first, when);
		const edit = await connectPlugin(box);
		await same("a place connected");
		const peer = await edit.playtest({ role: "server", alsoClient: true });
		await same("a playtest started");
		await peer.close();
		const older = await connectPlugin(box, { placeName: "Older Plugin", tools: pluginTools.slice(0, 5) });
		await same("a second place with an older plugin connected");
		const future = { name: "future_tool", description: "Not in the snapshot.", inputSchema: { type: "object" } };
		const newer = await connectPlugin(box, { placeName: "Newer Plugin", tools: [...pluginTools, future] });
		await same("a third place with a newer plugin connected");
		for (const window of [edit, older, newer]) await window.close();
		await same("they all closed");
		assert.deepEqual(client.notifications.map((message) => message.method), []);
	});
}

// Claude Code cuts a server's instructions there, and says so nowhere.
const MOST_INSTRUCTIONS = 2_048;

test("an agent that starts in a game with an older Tart's block has the file updated and is told in full, and gets its tools though the bridge never answers", { timeout: 20_000 }, async (t) => {
	const box = await sandbox();
	const sockets = [];
	const silent = createServer((socket) => sockets.push(socket.on("error", () => {}))).listen(box.port, "127.0.0.1");
	const game = join(box.home, "game");
	const agents = join(game, "AGENTS.md");
	mkdirSync(join(game, ".git"), { recursive: true });
	writeFileSync(agents, "# Mine\n\n<!-- tart:start (old) -->\nold\n<!-- tart:end -->\n");
	const both = [startClient(box, { cwd: game }), startClient(box, { cwd: game })];
	t.after(async () => {
		await Promise.all(both.map((client) => client.stop()));
		for (const socket of sockets) socket.destroy();
		silent.close();
		box.remove();
	});
	const [instructions] = (await Promise.all(both.map((client) => client.initialize()))).map((answer) => answer.instructions).sort((a, b) => b.length - a.length);
	assert.match(instructions, /Go by this:[^]*tart-code-orchestration`: splitting work between agents$/);
	assert.ok(instructions.length <= MOST_INSTRUCTIONS, `${instructions.length} characters`);
	assert.match(readFileSync(agents, "utf8"), /^# Mine\n\n<!-- tart:start \d+ [^]*tart-ui[^]*<!-- tart:end -->\n$/);
	assert.equal((await both[0].request("tools/list")).tools[0].name, "execute");
});

test("the up-front text names every tool", async () => {
	const [{ description }] = (await servers.code.client.request("tools/list")).tools;
	for (const { name, tags } of pluginTools) assert.equal(description.includes(name), !tags?.internal, name);
});
