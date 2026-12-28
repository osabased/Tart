// The machine's own processes: which one is ended, whose a connection is, and that Studios start one at a time.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { endUnchanged, isAlive, powershell, processesConnectedTo, removeLock, treeOf } from "../dist/studio/processes.js";
import { oneStart } from "../dist/studio/starts.js";
import { until, wait } from "./harness.mjs";

const isWindows = process.platform === "win32";

test("Studios start one at a time, and one that fails lets the next start", async () => {
	const said = [];
	const start = (name, fails) => oneStart(async () => {
		said.push(`${name} starts`);
		await new Promise((resolve) => setTimeout(resolve, 5));
		said.push(`${name} is up`);
		if (fails) throw new Error("signed out");
		return name;
	});
	const all = await Promise.allSettled([start("one"), start("two", true), start("three")]);
	assert.deepEqual(said, ["one starts", "one is up", "two starts", "two is up", "three starts", "three is up"]);
	assert.deepEqual(all.map(({ status }) => status), ["fulfilled", "rejected", "fulfilled"]);
});

describe("the machine's own processes", { skip: !isWindows }, () => {
	test("one is ended only as the process it was when it was judged", async (t) => {
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true });
		t.after(() => child.kill());
		await once(child, "spawn");
		const started = Date.now();
		await endUnchanged([{ id: child.pid, started: started - 60_000, title: "" }]);
		assert.ok(isAlive(child.pid), "it has the number of one that is gone");
		const exact = Number(await powershell(`([DateTimeOffset](Get-Process -Id ${child.pid}).StartTime).ToUnixTimeMilliseconds()`));
		await endUnchanged([{ id: child.pid, started: exact, title: "Burritos - Roblox Studio" }]);
		assert.ok(isAlive(child.pid), "its window shows something else by now");
		await endUnchanged([{ id: child.pid, started: exact, title: "" }]);
		await until(() => !isAlive(child.pid));
	});

	test("one that is ending by itself, or is gone, is as good as ended", async (t) => {
		// Windows needs a moment to take this much back.
		const child = spawn(process.execPath, ["-e", "globalThis.held = Buffer.alloc(6e8, 1); console.log(1); setInterval(() => {}, 1000)"], { windowsHide: true });
		t.after(() => child.kill());
		await once(child.stdout, "data");
		const exact = Number(await powershell(`([DateTimeOffset](Get-Process -Id ${child.pid}).StartTime).ToUnixTimeMilliseconds()`));
		const wanted = { id: child.pid, started: exact, title: "" };
		await endUnchanged([wanted, wanted]);
		await until(() => !isAlive(child.pid));
		await endUnchanged([wanted]);
	});

	test("what a process started is found when that one is gone, and nothing by a number that another has now", async (t) => {
		const from = Date.now();
		const code = `const { pid } = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });
			process.stdout.write(String(pid));
			setInterval(() => {}, 1000);`;
		const parent = spawn(process.execPath, ["-e", code], { windowsHide: true });
		t.after(() => parent.kill());
		const child = Number(String((await once(parent.stdout, "data"))[0]));
		t.after(() => process.kill(child));
		const now = { id: parent.pid, from, until: Date.now() };
		const before = { ...now, from: from - 60_000, until: from - 30_000 };
		const idsOf = async (spawned) => (await treeOf(spawned)).map(({ id }) => id);
		const all = await idsOf(now);
		assert.ok(all.includes(parent.pid) && all.includes(child), "Windows adds a console host of its own");
		assert.deepEqual(await idsOf(before), []);
		parent.kill();
		await once(parent, "exit");
		assert.ok((await idsOf(now)).includes(child));
		assert.deepEqual(await idsOf(before), []);
	});

	test("everything else goes on while Windows holds on to a lock file", async (t) => {
		const folder = mkdtempSync(join(tmpdir(), "tart-lock-"));
		const lock = join(folder, "Shop.rbxl.lock");
		writeFileSync(lock, "");
		const holder = spawn("powershell", ["-NoProfile", "-Command", "$held = [IO.File]::Open($env:LOCK, 'Open', 'Read', 'Read'); 'held'; $null = [Console]::In.ReadLine(); $held.Dispose()"], { env: { ...process.env, LOCK: lock }, windowsHide: true });
		t.after(() => (holder.kill(), rmSync(folder, { force: true, recursive: true, maxRetries: 10 })));
		await once(holder.stdout, "data");
		// Only a process that isn't blocked gets to say so in time.
		setTimeout(() => holder.stdin.end("\n"), 20);
		await removeLock(join(folder, "Shop.rbxl"));
		assert.equal(existsSync(lock), false);
	});

	test("a connection's other end is known by its process", async (t) => {
		const server = createServer().listen(0, "127.0.0.1");
		await once(server, "listening");
		const { port } = server.address();
		const socket = connect(port, "127.0.0.1");
		t.after(() => (socket.destroy(), server.close()));
		await once(socket, "connect");
		const asked = processesConnectedTo(port);
		assert.equal(processesConnectedTo(port), asked, "Windows was asked twice for one look");
		assert.equal((await asked).get(socket.localPort), process.pid);
		assert.notEqual(processesConnectedTo(port), asked);
	});

	test("a start waits for one in another program, however that ends", async () => {
		const starts = new URL("../dist/studio/starts.js", import.meta.url).href;
		const other = spawn(process.execPath, ["--input-type=module", "-e", `import { oneStart } from ${JSON.stringify(starts)}; oneStart(() => { console.log("in"); return new Promise((done) => setTimeout(done, 60_000)); });`]);
		await once(other.stdout, "data");
		let isIn = false;
		const mine = oneStart(() => (isIn = true));
		await wait(200);
		assert.equal(isIn, false);
		other.kill();
		await mine;
	});
});
