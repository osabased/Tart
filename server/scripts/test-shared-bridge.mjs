// Agents that share one bridge: each has its own folder, what it cancels stops in Studio, and any of them can end, the one with the bridge too.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { connectPlugin, sandbox, startClient, textOf, until, wait } from "./harness.mjs";

let box, owner, session, studio;
/** Has Studio answer every call with this. */
let answer;

const said = (text) => ({ content: [{ type: "text", text }] });
const start = async (name, options) => {
	const cwd = join(box.home, name);
	mkdirSync(cwd);
	writeFileSync(join(cwd, "Kit.luau"), `local from = "${name}"\nreturn from`);
	const client = startClient(box, { cwd, env: { TART_MODE: "hybrid" }, ...options });
	await client.initialize();
	return client;
};
const slow = (client) => client.request("tools/call", { name: "run_luau", arguments: { code: "slow" } });

before(async () => {
	box = await sandbox();
	owner = await start("first");
	studio = await connectPlugin(box, { placeName: "Game", onCall: (call) => answer(call) });
	session = await start("second", { endsWithInput: true });
});

beforeEach(() => {
	studio.calls.length = 0;
	studio.cancelled.length = 0;
	answer = ({ arguments: { code } }) => (code === "slow" ? new Promise(() => {}) : said("ok"));
});

after(async () => {
	await Promise.all([owner.stop(), session.stop()]);
	box.remove();
});

test("each agent runs Luau from its own folder, through a bridge that another one started", async () => {
	const lastCode = () => studio.calls.at(-1).arguments.code;
	for (const [client, name] of [[owner, "first"], [session, "second"]]) {
		const reply = await client.execute({ luau: "@Kit.luau" });
		assert.ok(!reply.isError, textOf(reply));
		assert.equal(lastCode(), `--[[@Kit.luau]]local from = "${name}"\nreturn from`);
	}
	await session.execute({ edits: [{ old: '"second"', new: '"edited"' }] });
	assert.equal(lastCode(), '--[[@Kit.luau (edited)]]local from = "edited"\nreturn from');
	await session.execute({ luau: { kit: "@Kit.luau" }, code: 'await tart.run_luau({ code: luau.kit }); await tart.run_luau({ code: "@Kit.luau" }); await tart.define({ name: "Kit", source: "@Kit.luau" });' });
	assert.deepEqual(studio.calls.slice(-3, -1).map((call) => call.arguments.code), Array(2).fill('--[[@Kit.luau]]local from = "second"\nreturn from'));
	assert.equal(studio.libs.get("Kit"), '--[[@Kit.luau]]local from = "second"\nreturn from');

	await session.execute({ luau: "@native function f() end\nreturn f()" });
	assert.equal(lastCode(), "@native function f() end\nreturn f()");
	const refused = await session.execute({ code: 'return await tart.run_luau({ code: "@../first/Kit.luau" });' });
	assert.ok(refused.isError);
	assert.match(textOf(refused), /outside that folder.*\.luau or \.lua file of up to 4 MB inside/);
});

test("a cancelled script stops where it is, tells Studio, and still cleans up", async () => {
	const code = `try { for (const code of ["quick", "slow", "late"]) await tart.run_luau({ code }); } finally { await tart.playtest({ action: "stop" }); }`;
	for (const client of [owner, session]) {
		studio.calls.length = 0;
		studio.cancelled.length = 0;
		const reply = client.execute({ code });
		await until(() => studio.calls.length === 2);
		reply.cancel();
		await until(() => studio.calls.length === 3);
		await wait(150);
		const [, second, last] = studio.calls;
		assert.equal(studio.calls.length, 3);
		assert.equal(last.arguments.action, "stop");
		assert.deepEqual(studio.cancelled, [second.id]);
		assert.ok(second.remainingMs > 60_000 && last.remainingMs <= 15_000, `${second.remainingMs} and ${last.remainingMs}`);
		assert.equal(textOf(await client.execute({ code: "return tart.run_luau({ code: '', format: 'text' });" })), "ok");
	}
});

test("a tool called by a running tool has the time that one has left, and ends with it or its connection", async () => {
	const peer = await studio.playtest({ role: "server" });
	const invoke = (from, remainingMs, code = "slow") => from.request("tool/invoke", { name: "run_luau", arguments: { code, context: "plugin" }, remainingMs });
	assert.equal(textOf((await invoke(peer, 5_000, "quick")).result.result), "ok");
	const [child] = studio.calls;
	assert.ok(child.remainingMs <= 5_000 && child.remainingMs > 3_000, String(child.remainingMs));

	const asked = invoke(peer, 5_000);
	await until(() => studio.calls.length === 2);
	asked.cancel();
	await until(() => studio.cancelled.length === 1);
	void invoke(peer, 5_000);
	await until(() => studio.calls.length === 3);
	await peer.close();
	await until(() => studio.cancelled.length === 2);
	assert.deepEqual(studio.cancelled, studio.calls.slice(1).map(({ id }) => id));
	assert.match((await invoke(studio, 100)).error.message, /stopped after|deadline/);
});

test("a direct tool call is cancelled too, and so are the calls of a client that dies", async () => {
	const third = await start("third");
	for (const client of [owner, session, third]) {
		studio.calls.length = 0;
		studio.cancelled.length = 0;
		const reply = slow(client);
		reply.catch(() => {}); // the third's dies with it
		await until(() => studio.calls.length === 1);
		if (client === third) await third.stop();
		else reply.cancel();
		await until(() => studio.cancelled.length === 1);
	}
});

// Last, as they end the clients.
test("calls running when the bridge goes away run once and are answered through the next one, as is one made just after", { timeout: 20_000 }, async () => {
	const ends = {};
	answer = async ({ arguments: { code } }) => {
		if (code.startsWith("once") || code.startsWith("while")) await new Promise((resolve) => (ends[code] = resolve));
		return said(`ended ${code}`);
	};
	const run = async (code) => textOf(await session.execute({ code: `return tart.run_luau({ code: ${JSON.stringify(code)}, format: "text" })` }));
	const answers = [run("while away"), run("once back")];
	await until(() => studio.calls.length >= 2);
	await owner.stop();
	answers.push(run("just after"));
	ends["while away"]();
	await studio.back();
	ends["once back"]();
	assert.deepEqual(await Promise.all(answers), ["ended while away", "ended once back", "ended just after"]);
	assert.equal(studio.calls.length, 3);
});

test("a session ends when its client's end of stdin does, whether the bridge is in it or not", async () => {
	const another = await start("another", { endsWithInput: true });
	assert.equal(textOf(await another.execute({ code: "return tart.run_luau({ code: '', format: 'text' });" })), "ok");
	assert.equal(await another.stop(), 0);
	assert.equal(await session.stop(), 0, "the one that took the bridge over");
});
