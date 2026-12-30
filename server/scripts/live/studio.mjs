// Drives one Studio window through `execute`, the only tool an agent has, and never any place but the fixture.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startClient } from "../harness.mjs";
import { FIXTURE, IS_FIXTURE } from "./build.mjs";

export { sleep };
const PROBES = join(dirname(fileURLToPath(import.meta.url)), "probes");
const GONE_WITHIN_MS = 20_000;
const MARK = "@@live@@";
// What the original calls every place that was never published. The place's own name is checked before anything runs in it.
const UNNAMED = "Unsaved Place";

export const SERVER = { context: "server" };
export const IN_PLUGIN_VM = { vm: "plugin" };
export const client = (player) => ({ context: "client", player });

export const firstLine = (text) => text.split("\n")[0];
export const problem = (err) => firstLine(err.message).slice(0, 200);
export const ms = (value) => `${Math.round(value)} ms`;
/** The smallest sample that `share` of them don't exceed. */
export function percentile(samples, share) {
	const sorted = [...samples].sort((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)];
}

export function median(samples) {
	const sorted = [...samples].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function toLuau(value) {
	if (value === null || value === undefined) return "nil";
	if (Array.isArray(value)) return `{${value.map(toLuau).join(",")}}`;
	if (typeof value === "object") return `{${Object.entries(value).map(([key, item]) => `[${toLuau(key)}]=${toLuau(item)}`).join(",")}}`;
	return JSON.stringify(value);
}

/** A file from probes/, with ARGS on its first line so line numbers still match the file. */
export function probe(name, args = {}) {
	return `local ARGS = ${toLuau(args)}; ${readFileSync(join(PROBES, `${name}.luau`), "utf8")}`;
}

/** Has the edit place, and so every test started while `job` runs, hold these scripts: `server` and `client` are Luau. */
export async function withScripts(studio, name, { server, client: own }, job) {
	const make = (className, parent, source) =>
		source === undefined ? "" : `do local s = Instance.new("${className}") s.Name = "${name}" s.Source = ${JSON.stringify(source)} s.Parent = ${parent} end\n`;
	await studio.luau(make("Script", 'game:GetService("ServerScriptService")', server) + make("LocalScript", 'game:GetService("StarterPlayer").StarterPlayerScripts', own));
	try {
		return await job();
	} finally {
		if (studio.mayBeRunning) await studio.stop();
		await studio.luau(`for _, s in game:QueryDescendants("#${name}") do s:Destroy() end`);
	}
}

export class Refused extends Error {}

/** A bridge that outlives this run would hold its port, and git must not mistake .local for a checkout. */
export function serverEnv({ home, port, product = "Tart" }) {
	const own = { HOME: home, PORT: String(port), NO_DAEMON: "1", MODE: "", PLUGINS_DIR: home, AUTO_SYNC: "0" };
	// A server looks for updates of its clone as its panel opens, and no run has to wait for GitHub.
	return { ...process.env, GIT_ALLOW_PROTOCOL: "none", ...Object.fromEntries(Object.entries(own).map(([name, value]) => [`${product.toUpperCase()}_${name}`, value])) };
}

export class Studio {
	client;
	#handle;
	/** The agent's folder, where it looks for .tart/. */
	folder;
	/** What a script calls the product. */
	global;
	mayBeRunning = false;
	/** What every stop() so far gave back. */
	stops = [];

	constructor({ home, port, dist, product = "Tart" }) {
		this.global = product.toLowerCase();
		this.folder = home;
		this.client = startClient({ env: serverEnv({ home, port, product }) }, { dist, cwd: home });
	}

	/** Resolves once the fixture answers. Refuses when anything else is what's connected. */
	async connect(waitMs, onWaiting) {
		await this.client.initialize();
		return this.find(waitMs, onWaiting);
	}

	/** Also for a window that was closed and opened again, which may go by another name than before. */
	async find(waitMs, onWaiting) {
		const deadline = Date.now() + waitMs;
		let told = false;
		for (;;) {
			const { open, prefixed } = await this.#places();
			const ours = open.filter((name) => name.startsWith(FIXTURE) || name === UNNAMED);
			if (ours.length > 1) throw new Refused(`${FIXTURE} is open in ${ours.length} windows; close all but one`);
			if (ours.length === 1) {
				const handle = ours[0];
				this.#handle = prefixed ? `${this.global}.place(${JSON.stringify(handle)})` : this.global;
				const name = await this.run('return (await studio.run_luau({ code: "return game.Name" })).data.value;');
				if (!IS_FIXTURE.test(name)) throw new Refused(`the connected place is "${name}", not ${FIXTURE}`);
				return name;
			}
			if (open.length > 0) throw new Refused(`the connected place is ${open.join(", ")}, not ${FIXTURE}`);
			if (Date.now() > deadline) throw new Refused(`${FIXTURE} never connected`);
			if (!told) onWaiting?.();
			told = true;
			await sleep(100);
		}
	}

	async #places() {
		const listed = () => this.#run(`return ${this.global}.places();`);
		let open = await listed();
		if (open.length > 0) return { open, prefixed: true };
		// The original names places only when there are two or more, and then its status lists the one.
		const status = await this.#run(`return (await ${this.global}.status()).text;`);
		const connected = [...status.matchAll(/^connected: "(.*?)" placeId/gm)].map(([, name]) => name);
		// One that connected between the two questions has a name of its own after all.
		if (connected.length > 0) open = await listed();
		return open.length > 0 ? { open, prefixed: true } : { open: connected, prefixed: false };
	}

	async #run(code, luau) {
		const wrapped = `const answer = await (async () => { ${code}\n})(); return "${MARK}" + JSON.stringify(answer ?? null) + "${MARK}";`;
		const reply = await this.client.execute({ code: wrapped, luau, maxReturnChars: 60_000 });
		const text = reply.content.map((block) => block.text ?? "").join("\n");
		if (reply.isError) throw new Error(text);
		const [, json] = text.split(MARK);
		if (json === undefined) throw new Error(`unreadable reply: ${text.slice(0, 200)}`);
		return JSON.parse(json);
	}

	/** `code` is what an agent would send, with `studio` for the fixture in place of `tart`. */
	run(code, luau) {
		return this.#run(`const studio = ${this.#handle}; ${code}`, luau);
	}

	/** The reply exactly as an agent gets it, pictures included. */
	async raw(code, luau, mayFail = false) {
		const reply = await this.client.execute({ code: `const studio = ${this.#handle}; ${code}`, luau });
		if (reply.isError && !mayFail) throw new Error(reply.content.map((block) => block.text ?? "").join("\n"));
		return {
			text: reply.content.filter((block) => block.type === "text").map((block) => block.text).join("\n"),
			images: reply.content.filter((block) => block.type === "image").map((block) => Buffer.from(block.data, "base64")),
		};
	}

	/** Runs a file from probes/ and gives back what it returned. */
	probe(name, { args, ...where } = {}) {
		return this.luau(probe(name, args), where);
	}

	luau(source, where = {}) {
		return this.run(`return (await studio.run_luau({ code: luau, ...${JSON.stringify(where)} })).data.value;`, source);
	}

	tool(name, args = {}) {
		return this.run(`return (await studio.${name}(${JSON.stringify(args)}));`);
	}

	links() {
		return this.probe("links");
	}

	async start(args = {}) {
		this.mayBeRunning = true;
		const startedAt = performance.now();
		await this.tool("playtest", { action: "start", ...args });
		return performance.now() - startedAt;
	}

	/** How long `stop` took to answer, how many playtest windows were still linked when it did, and when none were. */
	async stop() {
		const startedAt = performance.now();
		await this.tool("playtest", { action: "stop" });
		const answered = performance.now() - startedAt;
		const leftOver = await this.links();
		const gone = leftOver === 0 ? answered : await this.untilGone(startedAt);
		if (gone !== undefined) this.mayBeRunning = false;
		const stop = { answered, leftOver, gone };
		this.stops.push(stop);
		return stop;
	}

	/** Ms from `since` until no playtest is linked, or undefined if one stays. */
	async untilGone(since = performance.now()) {
		for (const until = performance.now() + GONE_WITHIN_MS; performance.now() < until; await sleep(50)) {
			// The window can fail to answer while a playtest goes.
			if ((await this.links().catch(() => undefined)) === 0) return performance.now() - since;
		}
		return undefined;
	}

	/** Ends any playtest by whatever works, and says what it took. `clean` only when no window is linked any more. */
	async cleanUp() {
		const startedAt = performance.now();
		const problems = [];
		const attempts = [
			["stop", () => this.tool("playtest", { action: "stop" })],
			["EndTest", () => this.probe("end_test", { ...SERVER, ...IN_PLUGIN_VM })],
		];
		try {
			for (const [name, attempt] of attempts) {
				if ((await this.links()) === 0) break;
				await attempt().catch((err) => problems.push(`${name}: ${firstLine(err.message)}`));
				await this.untilGone();
			}
			const links = await this.links();
			this.mayBeRunning = links !== 0;
			return { clean: links === 0, detail: [`${links} playtest links`, `${Math.round(performance.now() - startedAt)} ms`, ...problems].join(", ") };
		} catch (err) {
			return { clean: false, detail: `couldn't count playtest links: ${firstLine(err.message)}` };
		}
	}

	close() {
		return this.client.stop();
	}
}
