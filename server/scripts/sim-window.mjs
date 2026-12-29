// Simulated Studio windows on a server in this process.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simulate } from "./simulate.mjs";

// Before anything of dist/ is loaded, which would use the person's own.
process.env.TART_HOME = mkdtempSync(join(tmpdir(), "tart-sim-"));
process.env.TART_GIT = "off";

const { loadOrCreateToken } = await import("../dist/auth.js");
const { nextCallId } = await import("../dist/bridge/calls.js");
const { studioSettings } = await import("../dist/studio-settings.js");
const { serveHere, until } = await import("./harness.mjs");

studioSettings.breakMode = async () => "never";

/** Luau whose `marks` last as long as its DataModel, and whose `say` adds to one of them. */
export const MARKS = `local marks = game:GetService("RunService")
	local function say(what) marks:SetAttribute("Said", (marks:GetAttribute("Said") or "") .. what .. ";") end`;

export async function openStudio(t, windows, { sockets: ownSockets = true } = {}) {
	const { registry, service, bridge, execute } = await serveHere(t);
	const warnings = [];
	const sockets = new Map();
	bridge.on("connection", (socket, { url }) => sockets.set(url, socket));
	const setup = { port: String(bridge.address().port), token: loadOrCreateToken(), broken: ownSockets ? undefined : ["no own sockets"], windows };
	const close = simulate(setup, (event) => {
		if (event.event === "warn") warnings.push(event);
		else sockets.get(event.socket)?.terminate();
	});
	t.after(close);
	// Long, because a whole suite of these starts at once.
	await until(() => new Set(registry.list().map((tool) => tool.session)).size === windows.length, "the windows to connect", 40_000);
	const sessions = windows.map(({ name }) =>
		registry.list().find((tool) => tool.session.placeName === name.replace(/\.rbxlx?$/, "")).session);
	/** `ready` is what the agent's own process read from its folder, see LuauFiles.readyChecks. */
	const call = async (index, tool, args, ready, limits) => {
		const { exposedName } = registry.list().find((entry) => entry.session === sessions[index] && entry.tool.name === tool);
		const result = await service.call(exposedName, args, undefined, limits, ready && { id: nextCallId(), again: false, ready });
		return { text: result.content.map((block) => block.text).join("\n"), isError: result.isError === true, ...(result.structuredContent && { data: result.structuredContent }) };
	};
	/** What Luau returned in the first window or a DataModel of its playtest. */
	const luau = async (code, where = { context: "server" }) => {
		const { exposedName } = registry.list().find((entry) => entry.session === sessions[0] && entry.tool.name === "run_luau");
		return (await service.call(exposedName, { ...where, code: `${MARKS} ${code}` })).structuredContent.value;
	};
	return { registry, service, execute, sessions, call, luau, warnings, bridge, own: () => new Map([...sockets].filter(([path]) => path.startsWith("/playtest/"))), dropEdit: () => sockets.get("/?socket=1").terminate() };
}

export const attached = (session) => (session.peers.server ? 1 : 0) + session.peers.clients.length;
