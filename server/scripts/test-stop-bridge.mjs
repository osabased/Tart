// --stop-bridge has to end the bridge that holds the port, and nothing else.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

process.env.TART_HOME = mkdtempSync(join(tmpdir(), "tart-stop-"));

const { connectPlugin, freePort, sandbox, startClient } = await import("./harness.mjs");
const { loadOrCreateToken } = await import("../dist/auth.js");
const { config } = await import("../dist/config.js");
const { stopBridge } = await import("../dist/proxy.js");

const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

/** What --stop-bridge does, without a process of its own, which takes half a second to start. */
function stopAt(port, tokenPath) {
	Object.assign(config, { port, tokenPath });
	loadOrCreateToken();
	return stopBridge();
}

test("stops the bridge while a window is connected, and one that waits to replace it takes the port only then", async () => {
	const box = await sandbox();
	const start = (...args) => spawn(process.execPath, [entry, "--bridge", ...args], { env: box.env, stdio: "ignore" });
	const bridge = start();
	const running = [bridge];
	try {
		await connectPlugin(box);
		const next = start(String(bridge.pid));
		running.push(next);
		// One that no other asked for finds the port taken and has nothing to do.
		assert.deepEqual(await once(start(), "exit"), [0, null]);
		assert.equal(next.exitCode, null);

		const exited = once(bridge, "exit");
		const { stdout } = await promisify(execFile)(process.execPath, [entry, "--stop-bridge"], { env: box.env });
		assert.equal(stdout.trim(), "The bridge has stopped.");
		assert.deepEqual(await exited, [0, null]);
		await connectPlugin(box);

		const gone = once(next, "exit");
		next.kill();
		await gone;
		assert.equal(await stopAt(box.port, join(box.home, "token")), "No bridge is running.");
	} finally {
		for (const process of running) process.kill();
		box.remove();
	}
});

test("a wrong token, a session's own bridge and another program are left running, and it says so", async () => {
	const box = await sandbox();
	const owner = startClient(box);
	const other = createServer((socket) => void socket.on("error", () => {}).end("HTTP/1.1 404 Not Found\r\n\r\n"));
	try {
		await owner.initialize();
		const window = await connectPlugin(box);
		const own = join(box.home, "token");
		const wrong = join(box.home, "wrong");
		writeFileSync(wrong, "0".repeat(64));
		const elsewhere = await freePort();
		await new Promise((resolve) => other.listen(elsewhere, "127.0.0.1", resolve));
		assert.match(await stopAt(box.port, own), /didn't stop: the bridge runs inside an agent's session/);
		assert.match(await stopAt(box.port, wrong), /didn't stop: invalid token/);
		assert.match(await stopAt(elsewhere, own), /^Couldn't reach the bridge: /);
		// It only closes if the bridge is still there to answer.
		await window.close();
	} finally {
		other.close();
		await owner.stop();
		box.remove();
	}
});
