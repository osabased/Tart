import { queryCall } from "./query.js";
import { findUnused, runPlaytestOnce, stopWithLogs } from "./playtest-run.js";
import { withServerTools } from "./codemode/plugin-tools.js";
import { codeModeService } from "./codemode/service.js";
import { createHash } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	type CallToolResult,
	type Tool,
	type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { config, log } from "./config.js";
import { callWithLibs } from "./lib-ship.js";
import { nextCallId, unsure, type AskedCall } from "./bridge/calls.js";
import { RequestLimits, type CallLimits } from "./limits.js";
import { luauFiles } from "./luau-files.js";
import { LIB_NAME_RE, defaultLibStore, hashSource } from "./libs.js";
import { RETRY_KEY, type ToolDefinition, type ToolResult } from "./protocol.js";
import { settle } from "./postprocess.js";
import { whileTelling } from "./progress.js";
import { storeApiKey } from "./upload.js";
import { StdinMessages } from "./stdin-messages.js";
import { dataResult, errorResult, textOf } from "./results.js";
import { RetryCache } from "./retry-cache.js";
import { DEFAULT_MAX_RETURN_CHARS, defaultSpillStore } from "./spill.js";
import type { ExposedTool, SessionRegistry } from "./bridge/registry.js";
import { contextOf, routeFor } from "./bridge/routing.js";
import { errorsDuring } from "./bridge/game-errors.js";
import { NO_PLACE, findWindows, withWindows, withoutWindows } from "./bridge/windows.js";
import type { ProgressUpdate, Session } from "./bridge/session.js";
import { OpenedWindows } from "./studio/opened.js";
import { findPlace } from "./studio/place-files.js";
import { recorded } from "./studio/recording.js";
import { save } from "./studio/saving.js";
import { findServable } from "./studio/serving.js";
import { Syncing } from "./studio/syncing.js";
import { WAITING_FOR_ITS_TURN } from "./studio/starts.js";

/** They start and end playtests. */
const PLAYS = new Set(["playtest", "run_timeline"]);

const EAGER_TOOLS = new Set(["run_luau", "playtest"]);

const queryMode = process.env.TART_QUERY_MODE ?? "query";
const listsQuery = queryMode === "query" || queryMode === "defer";
const helperHint = "Prefer tart.Find, tart.Rows, tart.Count and tart.Grep over loops in run_luau. Return plain tables. ";

/** How classic mode shows the tools. TART_QUERY_MODE only changes this: the other modes describe their tools themselves. */
export function classicTools(tools: readonly Tool[]): Tool[] {
	return withServerTools(withoutWindows(tools))
		.filter((tool) => listsQuery || !/(^|__)query$/.test(tool.name))
		.map((tool) => {
			if (!(listsQuery || queryMode === "helpers") || !/(^|__)run_luau$/.test(tool.name)) return tool;
			const luau: Tool = { ...tool, description: helperHint + tool.description };
			if (queryMode === "defer") {
				luau._meta = { ...luau._meta };
				delete luau._meta["anthropic/alwaysLoad"];
			}
			return luau;
		});
}

const SERVER_INSTRUCTIONS =
	"Before calling a tool, group work whose inputs are already known. " +
	"Use one call when the tool accepts a list. Send independent reads together where the client supports it. " +
	"Wait when a result determines the next input or when actions share mutable Studio state. " +
	(listsQuery ? "Prefer query for Edit inspection. For custom logic or edits use run_luau. " + helperHint :
		queryMode === "helpers" ? helperHint :
		"For custom counts, filters or property lists, one run_luau read can return the exact result as a plain table, not a JSON string. ") +
	"For one-shot playtest checks, use playtest with action:'run' (pass server/client Luau and/or logs:true) instead of separate start/get_logs/stop calls. " +
	"Answer once the results cover the question. " +
	"Look up additional tools only when you need their capabilities. " +
	"Use one run_timeline for a planned playtest and put known profiling targets in one profile_scripts call. " +
	"Wait for mount_story with keep=true to finish before calling audit_ui on that mount.\n\n" +
	"For a security audit, start with the project's server-side remote handlers and the validation helpers they call. " +
	"Check authorization, input validation, server-owned state, and rate limits before recommending fixes.";

const RETRY_KEY_DESCRIPTION =
	"Optional. An id you choose for this attempt. Reuse the same value when retrying " +
	"after a timeout and the first result is returned instead of the work running twice.";

/**
 * What the stdio MCP server needs from whoever owns the tools. The primary process serves it
 * from its registry; a proxy process serves it over a socket to the primary (see proxy.ts).
 */
export interface ToolService {
	list(): Tool[] | Promise<Tool[]>;
	call(name: string, args: Record<string, unknown>, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits, asked?: AskedCall): Promise<CallToolResult>;
	/** Fires whenever the tool list may have changed. */
	onChanged(listener: () => void): void;
	offChanged(listener: () => void): void;
}

/**
 * Served by this process, not by a plugin, so it's there even when no place is connected. It's
 * the first thing to call when tools are listed but every call says the place isn't connected.
 */
const STATUS_TOOL: Tool = {
	name: "tart_status",
	description:
		"Lists the Studio windows connected to Tart, with their playtests and the file Tart opened each from, or what to do when there is none.",
	inputSchema: { type: "object", properties: {} },
	annotations: { title: "Tart status", readOnlyHint: true },
};

const DEFINE_TOOL: Tool = {
	name: "define",
	description:
		"Define or update one or more reusable Luau libraries stored per place on the Tart server and exposed as `tart.lib.<Name>` in Edit, server, client, and game-VM snippets. Pass `{name, source}` or `{libs: {Name: source, ...}}`. Compiles immediately and returns `{name, hash, exports}` (or `{libs: [...]}`). Pass `source: \"\"` to delete.",
	inputSchema: {
		type: "object",
		properties: {
			name: { type: "string", description: "PascalCase identifier (e.g. `Build`, `Kit`)." },
			source: { type: "string", description: "Luau module source returning a table of helpers. Empty string deletes the library." },
			libs: {
				type: "object",
				description: "Optional batch map `{Name: source, ...}` to define multiple libraries in one call.",
				additionalProperties: { type: "string" },
			},
			place: { type: "string", description: "Optional place name when multiple Studio windows are connected." },
		},
	},
	annotations: { title: "Define reusable Luau library", idempotentHint: true },
};

const LIBS_TOOL: Tool = {
	name: "libs",
	description: "List reusable Luau libraries stored for this place (`name`, `hash`, `exports`, `bytes`).",
	inputSchema: {
		type: "object",
		properties: {
			place: { type: "string", description: "Optional place name when multiple Studio windows are connected." },
		},
	},
	annotations: { title: "List Luau libraries", readOnlyHint: true, idempotentHint: true },
};

const OPEN_TOOL: Tool = {
	name: "open",
	description:
		"Opens a place in a Studio window of its own and answers once Tart's plugin in it is connected. `file` is a .rbxl or .rbxlx, or a Rojo project " +
		"(.project.json or its folder), which is built as its files are now. A file that is open already gives that window. If Tart " +
		"opened it and the file or project has changed since, it gets the changed scripts; when more than scripts changed, it is closed for a new one, or this fails and says why it can't be. A playtest there gets the changed scripts by itself. In `execute`: `const game = await tart.open(\"build/test.rbxl\")`, then game.<tool>() or plain tart.<tool>(), which goes there from now on, and game.close() when done, unless the user is to look at it. Windows only.",
	inputSchema: {
		type: "object",
		properties: {
			file: { type: "string", description: "Relative to the folder the agent was started in." },
			discard: { type: "boolean", description: "Close an outdated window for a new one, whatever was changed in it." },
		},
		required: ["file"],
	},
	annotations: { title: "Open a place in Studio", idempotentHint: true },
};

const CLOSE_TOOL: Tool = {
	name: "close",
	description:
		"Closes a Studio window that `open` opened, with its playtests, and saves nothing. Refuses any other window, and one that somebody changed by hand. " +
		"In `execute`, `tart.close()` closes the one this chat opened and `tart.place(handle).close()` another. tart.status() says which windows Tart opened.",
	inputSchema: {
		type: "object",
		properties: {
			place: { type: "string", description: "The window's handle." },
			discard: { type: "boolean", description: "Close it although somebody changed it by hand. Ask the user first." },
		},
		required: ["place"],
	},
	annotations: { title: "Close a Studio window", destructiveHint: true },
};

const SAVE_TOOL: Tool = {
	name: "save",
	description:
		"Saves the open place to the local .rbxl or .rbxlx file it was opened from, as Ctrl+S does. Not during a playtest, and not for a place on Roblox, a project's build or a place that has no file yet. " +
		"It writes the user's file, so do it only when they want it saved. In `execute`: `tart.save()`, or `tart.place(handle).save()` to pick the window.",
	inputSchema: { type: "object", properties: { place: { type: "string", description: "The window's handle." } }, required: ["place"] },
	annotations: { title: "Save the place to its file", idempotentHint: true },
};

const SYNC_TOOL: Tool = {
	name: "sync",
	description:
		"Connects an open Studio window to a Rojo or Rogen project, and answers once the files are in. It serves the project if nothing does yet. Without `place` it takes the only " +
		"open window, or the one that synced with the project before. It stops and lists what would change when files would delete what only Studio has, or when the place never synced with this project. " +
		"In `execute`: `tart.sync()`, or `tart.place(\"MyGame\").sync()` to pick the window. A place that synced with the project before is connected by itself when a chat begins in its folder.",
	inputSchema: {
		type: "object",
		properties: {
			project: { type: "string", description: "A project file or its folder. Left out, the project of the folder the agent was started in." },
			place: { type: "string", description: "The window's handle." },
			overwrite: { type: "boolean", description: "Go on although the files delete or change what only Studio has. Ask the user first." },
		},
	},
	annotations: { title: "Sync a Rojo project into Studio", destructiveHint: true, idempotentHint: true },
};

async function handleSync(syncing: Syncing, { config: project, tools, place, overwrite, unasked }: Record<string, unknown>, limits?: CallLimits, asked?: AskedCall): Promise<CallToolResult> {
	const which = { config: project as string, tools: tools as string | undefined };
	if (unasked) {
		if (asked?.process !== undefined) syncing.want(which, asked.process);
		return { content: [] };
	}
	try {
		return { content: [{ type: "text", text: await syncing.sync({ ...which, place: place as string | undefined, overwrite: overwrite === true }, limits) }] };
	} catch (err) {
		return errorResult((err as Error).message);
	}
}

async function handleOpen(opened: OpenedWindows, { file, built, project, tools, discard }: Record<string, unknown>, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits, asked?: AskedCall): Promise<CallToolResult> {
	const place = { file: file as string, built: built as string | undefined, project: project as string | undefined, tools: tools as string | undefined };
	try {
		return dataResult({ ...await whileTelling(onProgress, WAITING_FOR_ITS_TURN, (say) => opened.open(place, { discard: discard === true, by: asked?.process }, say, limits)) });
	} catch (err) {
		return errorResult((err as Error).message);
	}
}

async function handleClose(registry: SessionRegistry, opened: OpenedWindows, { place, discard }: Record<string, unknown>, onProgress?: (update: ProgressUpdate) => void, asked?: AskedCall): Promise<CallToolResult> {
	const session = typeof place === "string" ? registry.windowNamed(place) : undefined;
	if (!session) return errorResult(asked?.again ? unsure("close", "Tart's bridge was lost") : `close needs a window's own handle, and none is called ${JSON.stringify(place)}`);
	try {
		return { content: [{ type: "text", text: await whileTelling(onProgress, "closing Studio", () => opened.close(session, discard === true)) }] };
	} catch (err) {
		return errorResult((err as Error).message);
	}
}

async function handleSave(registry: SessionRegistry, opened: OpenedWindows, { place }: Record<string, unknown>, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits): Promise<CallToolResult> {
	const session = typeof place === "string" ? registry.windowNamed(place) : undefined;
	if (!session) return errorResult(`save needs a window's own handle, and none is called ${JSON.stringify(place)}`);
	try {
		return { content: [{ type: "text", text: await whileTelling(onProgress, "saving", () => save(registry, opened, session, limits)) }] };
	} catch (err) {
		return errorResult((err as Error).message);
	}
}

function resolveEditSession(registry: SessionRegistry, place?: string): { session?: Session; error?: string } {
	const { open } = registry.windows();
	if (open.length === 0) {
		return { error: NO_PLACE };
	}
	const found = place ? findWindows(open, place) : open;
	if (found.length === 1) return { session: registry.windowNamed(found[0]!.handle) };
	const handles = (found.length > 0 ? found : open).map((window) => window.handle).join(", ");
	return { error: found.length > 0 ? `Several places are open: ${handles}. Pass \`place\`.` : `No open place "${place}". Open: ${handles}.` };
}

async function defineSingleLib(
	session: Session,
	name: string,
	source: string,
	limits?: CallLimits,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
	if (!LIB_NAME_RE.test(name)) {
		return { ok: false, error: `Invalid library name "${name}". Must match ${LIB_NAME_RE} (e.g. "Build").` };
	}
	if (source.trim().length === 0) {
		const existed = defaultLibStore.delete(session.placeId, name);
		session.shippedLibs.set(name, ""); // the next call tells Studio to drop it
		return { ok: true, data: { name, deleted: existed } };
	}
	const twin = defaultLibStore.twinOf(session.placeId, name);
	if (twin) return { ok: false, error: `"${name}" differs from "${twin}" only in case. Use that name, or delete it first with source: ""` };
	const hash = hashSource(source);
	try {
		const reply = await session.call("run_luau", {
			code: "return nil",
			format: "json",
			_defineLib: { name, hash, source },
		}, undefined, limits);
		if (reply.isError) {
			const text = textOf(reply.content);
			return { ok: false, error: text || `Failed to compile library ${name}` };
		}
		const rawExports = (reply.structuredContent as { value?: { exports?: unknown } } | undefined)?.value?.exports;
		const exportsList = Array.isArray(rawExports) ? rawExports.map(String) : [];
		const stored = defaultLibStore.set(session.placeId, name, source, exportsList);
		session.shippedLibs.set(name, stored.hash);
		return { ok: true, data: { name: stored.name, hash: stored.hash, exports: stored.exports, ...(stored.dropped.length > 0 ? { dropped: stored.dropped } : {}) } };
	} catch (err) {
		return { ok: false, error: (err as Error).message };
	}
}

async function handleDefine(registry: SessionRegistry, args: Record<string, unknown>, limits?: CallLimits): Promise<CallToolResult> {
	const place = typeof args.place === "string" ? args.place : undefined;
	const { session, error } = resolveEditSession(registry, place);
	if (!session) return errorResult(error ?? "No connected Studio session.");

	if (args.libs && typeof args.libs === "object" && !Array.isArray(args.libs)) {
		const entries = Object.entries(args.libs as Record<string, unknown>);
		if (entries.length === 0) {
			return errorResult("`libs` map is empty.");
		}
		const results: Record<string, unknown>[] = [];
		for (const [rawName, rawSource] of entries) {
			const res = typeof rawSource === "string"
				? await defineSingleLib(session, rawName.trim(), rawSource, limits)
				: { ok: false as const, error: `Library "${rawName}" source must be a string.` };
			if (!res.ok) {
				const kept = results.map(({ name }) => name).join(", ");
				return errorResult(res.error + (kept && `\n${kept} ${results.length > 1 ? "were" : "was"} defined; the rest wasn't.`));
			}
			results.push(res.data);
		}
		return dataResult({ libs: results });
	}

	const name = typeof args.name === "string" ? args.name.trim() : "";
	const source = typeof args.source === "string" ? args.source : undefined;
	if (source === undefined) {
		return errorResult("Pass `{name, source}` or `{libs: {Name: source, ...}}`.");
	}
	const res = await defineSingleLib(session, name, source, limits);
	if (!res.ok) return errorResult(res.error);
	return dataResult(res.data);
}

function handleLibs(registry: SessionRegistry, args: Record<string, unknown>): CallToolResult {
	const place = typeof args.place === "string" ? args.place : undefined;
	const { session, error } = resolveEditSession(registry, place);
	if (!session) return errorResult(error ?? "No connected Studio session.");
	return dataResult({ place: session.placeName, libs: defaultLibStore.list(session.placeId) });
}

async function statusReport(registry: SessionRegistry, opened: OpenedWindows): Promise<CallToolResult> {
	const { opened: openedFrom, others } = await opened.describe();
	const [refused] = registry.refused.values();
	const nothing = refused ? `a Studio window was refused: ${refused.why}` : NO_PLACE;
	const lines = registry.hasSessions() ? registry.describe(openedFrom) : [nothing];
	return { content: [{ type: "text", text: [...lines, ...others].join("\n") }] };
}

export function localService(registry: SessionRegistry, opened = new OpenedWindows(registry), syncing = new Syncing(registry, opened)): ToolService {
	const retries = new RetryCache();
	return {
		list: () => [withWindows(STATUS_TOOL, registry.windows()), DEFINE_TOOL, LIBS_TOOL, OPEN_TOOL, CLOSE_TOOL, SAVE_TOOL, SYNC_TOOL, ...registry.list().map(advertise)],
		call: (name, args, onProgress, limits, asked) => {
			if (name === STATUS_TOOL.name) return statusReport(registry, opened);
			if (name === DEFINE_TOOL.name) return handleDefine(registry, args, limits);
			if (name === LIBS_TOOL.name) return Promise.resolve(handleLibs(registry, args));
			if (name === OPEN_TOOL.name) return handleOpen(opened, args, onProgress, limits, asked);
			if (name === CLOSE_TOOL.name) return handleClose(registry, opened, args, onProgress, asked);
			if (name === SAVE_TOOL.name) return registry.whileServing(handleSave(registry, opened, args, onProgress, limits));
			if (name === SYNC_TOOL.name) return registry.whileServing(handleSync(syncing, args, limits, asked));
			return registry.whileServing(callLocal(registry, retries, name, args, onProgress, limits, asked));
		},
		onChanged: (listener) => void registry.on("changed", listener),
		offChanged: (listener) => void registry.off("changed", listener),
	};
}

const CODE_MODE_INSTRUCTIONS =
	"Tart reads, edits, playtests and captures the open Roblox Studio place, all through its one `execute` tool.";

const HYBRID_MODE_INSTRUCTIONS =
	"Tart reads, edits, playtests and captures the open Roblox Studio place. Use `query`, `run_luau` or `playtest` for a single step, and `execute` for anything longer.";

/** Adds the tools this server builds out of the plugin's own. */
export function enhancedService(service: ToolService): ToolService {
	return {
		list: async () => withServerTools(await service.list()),
		call: async (name, given, onProgress, limits) => {
			let args: Record<string, unknown>;
			try {
				args = luauFiles.fill(name.replace(/^.*__/, ""), given);
			} catch (err) {
				return errorResult((err as Error).message);
			}
			if (name === OPEN_TOOL.name) {
				try {
					const place = await whileTelling(onProgress, "building the place", () => findPlace(args.file));
					return await service.call(name, { ...place, discard: args.discard }, onProgress, limits);
				} catch (err) {
					return errorResult((err as Error).message);
				}
			}
			if (name === SYNC_TOOL.name) {
				try {
					const project = findServable(typeof args.project === "string" ? args.project : undefined);
					if (!project) return errorResult("There is no Rojo or Rogen project in the folder this chat was started in, or above it. Name one: tart.sync({project: \"C:/my/game\"})");
					return await service.call(name, { place: args.place, overwrite: args.overwrite, ...project }, onProgress, limits);
				} catch (err) {
					return errorResult((err as Error).message);
				}
			}
			if (/(^|__)playtest$/.test(name)) {
				if (args.action === "run") return runPlaytestOnce(service, name, args, onProgress, limits);
				const unused = findUnused(args);
				if (unused) return errorResult(unused);
				if (args.action === "stop" && args.logs === true) return stopWithLogs(service, name, onProgress, limits);
			}
			if (/(^|__)query$/.test(name)) {
				try {
					const result = await service.call(name.replace(/query$/, "run_luau"), queryCall(args), onProgress, limits);
					const reply = result.structuredContent as { value?: Record<string, unknown> } | undefined;
					if (result.isError || !reply?.value) return result;
					const [, ...notices] = result.content;
					return { ...result, content: [{ type: "text", text: JSON.stringify(reply.value) }, ...notices], structuredContent: reply.value };
				} catch (err) {
					return errorResult((err as Error).message);
				}
			}
			return service.call(name, args, onProgress, limits);
		},
		onChanged: (listener) => service.onChanged(listener),
		offChanged: (listener) => service.offChanged(listener),
	};
}

/** `news` is for this session alone. */
export async function startMcp(service: ToolService, news?: string): Promise<Server> {
	const enhanced = enhancedService(service);
	const exposed =
		config.mode === "classic"
			? { ...enhanced, list: async () => classicTools(await service.list()) }
			: codeModeService(enhanced, { hybrid: config.mode === "hybrid" });
	const always =
		config.mode === "code"
			? CODE_MODE_INSTRUCTIONS
			: config.mode === "hybrid"
				? HYBRID_MODE_INSTRUCTIONS
				: SERVER_INSTRUCTIONS;

	const server = new Server(
		{ name: "tart", version: "0.1.0" },
		{ capabilities: { tools: { listChanged: true } }, instructions: news ? `${always}\n\n${news}` : always },
	);

	let listed: string | undefined;
	server.setRequestHandler(ListToolsRequestSchema, async () => {
		const tools = await exposed.list();
		listed = JSON.stringify(tools);
		return { tools };
	});

	server.setRequestHandler(CallToolRequestSchema, async (request, { signal }): Promise<CallToolResult> => {
		const progressToken = request.params._meta?.progressToken;
		const onProgress =
			progressToken === undefined
				? undefined
				: (update: ProgressUpdate) => {
						server
							.notification({ method: "notifications/progress", params: { progressToken, ...update } })
							.catch(() => {});
					};
		const args = (request.params.arguments ?? {}) as Record<string, unknown>;
		const limits = new RequestLimits(signal);
		try {
			const result = await exposed.call(request.params.name, args, onProgress, limits);
			// `execute` caps its own return.
			return request.params.name === "execute" ? result : capDirectResult(result);
		} finally {
			limits.close();
		}
	});

	exposed.onChanged(async () => {
		// A window can come or go without the client's list changing, and fetching the list again would only cost it.
		try {
			if (listed === undefined || JSON.stringify(await exposed.list()) === listed) return;
			await server.notification({ method: "notifications/tools/list_changed" });
		} catch {
			// the client may not be connected yet; the next tools/list picks it up
		}
	});

	const messages = new StdinMessages(config.maxMessageBytes, (id, bytes) => {
		const [size, limit] = [bytes, config.maxMessageBytes].map((count) => Math.round(count / 1024 / 1024));
		const message = `that request is ${size} MB and Tart takes ${limit} MB, so nothing ran`;
		log(message);
		if (id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: ErrorCode.InvalidRequest, message } })}\n`);
	});
	process.stdin.pipe(messages);
	// The SDK's own limit makes it stop reading for good, without a word to whoever is waiting.
	await server.connect(new StdioServerTransport(messages, process.stdout, { maxBufferSize: Infinity }));
	log(`MCP stdio transport ready (mode=${config.mode})`);
	return server;
}

/** How long a call from a bridge that is gone waits for its window. The plugin's next try is at most as far off as that bridge was away. */
const RECOVER_MS = 15_000;
const RECOVER_POLL_MS = 50;

/** Where a call goes. One whose window is on its way back waits for it, so a lost connection never looks like a tool that isn't there. */
async function findTarget(registry: SessionRegistry, name: string, given: Record<string, unknown>, limits?: CallLimits, asked?: AskedCall) {
	const recoverBy = Date.now() + RECOVER_MS;
	for (;;) {
		const exposed = registry.resolve(name);
		// The lowest open client may not be who it was sent to, unless that is client 1.
		const args = asked?.again && contextOf(name, given, exposed?.session) === "client" ? { player: 1, ...given } : given;
		const { target, problem } = exposed?.session?.isOpen ? await routeFor(exposed.session, name, args, asked?.again ? undefined : limits?.signal) : {};
		if (target || problem) return { exposed, target, problem };
		const until = asked?.again ? recoverBy : registry.expectedBy(name);
		if (Date.now() >= until || (limits?.signal.aborted && !asked?.again)) return { exposed, target, problem };
		await new Promise((resolve) => setTimeout(resolve, RECOVER_POLL_MS));
	}
}

async function callLocal(
	registry: SessionRegistry,
	retries: RetryCache,
	name: string,
	args: Record<string, unknown>,
	onProgress?: (update: ProgressUpdate) => void,
	limits?: CallLimits,
	asked?: AskedCall,
): Promise<CallToolResult> {
	const { exposed, target, problem } = await findTarget(registry, name, args, limits, asked);
	if (!target && asked?.again) return errorResult(unsure(name, "Tart's bridge was lost, and Studio hasn't come back to the next one,"));
	if (!exposed) return errorResult(`No connected Studio window has a tool named "${name}", so nothing ran.`);

	const { session } = exposed;
	if (!session?.isOpen) {
		return errorResult(
			`"${exposed.placeName}" is not connected, so ${exposed.tool.name} can't run. ` +
				"Open that place in Roblox Studio with the Tart plugin enabled.",
		);
	}
	if (!target) return errorResult(problem ?? "nowhere to run that");
	const conditional = target === session && supportsRevisions(exposed.tool);
	const { ifRevision, ...readArgs } = args;
	const cacheKey = conditional && ifRevision !== undefined ? undefined : retryKeyFor(exposed, args);
	if (cacheKey) {
		const cached = retries.get(cacheKey);
		if (cached) {
			log(`returning the cached result for ${exposed.tool.name} (${String(args[RETRY_KEY])})`);
			return cached;
		}
	}

	const withErrors = errorsDuring(session, target);
	const call: AskedCall = asked ? { ...asked, here: registry.windowNamed(name.split("__")[0]!) === target } : { id: nextCallId(), again: false };
	try {
		const { apiKey, ...withoutKey } = args;
		// Stored here: it's the caller's secret, which Studio has no use for.
		const stored = exposed.tool.name === "upload_image" && typeof apiKey === "string" && apiKey.trim() !== "" ? `[remembered the API key in ${storeApiKey(apiKey)}]` : undefined;
		if (stored && !args.file && !args.root) return { content: [{ type: "text", text: stored }] };
		const run = async (sent: Record<string, unknown>) => {
			const reply = await callWithLibs(session, target, exposed.tool.name, sent, onProgress, limits, call);
			return withErrors(exposed.tool.name, target !== session, await settle(exposed.tool.name, reply, call.id));
		};
		const sent = stored ? withoutKey : conditional ? readArgs : args;
		const settled = (PLAYS.has(exposed.tool.name) ? await recorded(registry, session, sent, run, limits) : await run(sent)) as ToolResult;
		if (stored) settled.content.push({ type: "text", text: stored });
		const result = conditional ? validateRead(exposed, readArgs, ifRevision, settled) : settled;
		// Only a real reply is cached: a timeout is exactly what's worth retrying.
		if (cacheKey) retries.set(cacheKey, result);
		return result;
	} catch (err) {
		const failure = errorResult((err as Error).message);
		// What it had taken by then may show why.
		return limits?.signal.aborted ? failure : ((await settle(exposed.tool.name, failure as ToolResult, call.id)) as CallToolResult);
	}
}

function advertise(exposed: ExposedTool): Tool {
	const { tool } = exposed;
	// Connection state stays out of the listing: clients cache it as a byte prefix, and a call to a
	// closed place already says so.
	const advertised: Tool = {
		name: exposed.exposedName,
		description: tool.description,
		inputSchema: withRetryKey(tool) as Tool["inputSchema"],
	};

	if (EAGER_TOOLS.has(tool.name)) advertised._meta = { "anthropic/alwaysLoad": true };
	if (tool.outputSchema) advertised.outputSchema = tool.outputSchema as Tool["outputSchema"];
	if (tool.example) (advertised as Tool & { example?: string }).example = tool.example;

	const annotations = toAnnotations(tool.tags);
	if (annotations) advertised.annotations = annotations;
	return advertised;
}

const REVISION_READS = new Set(["get_tree", "search_scripts", "count_lines", "lint_hotpaths"]);

function supportsRevisions(tool: ToolDefinition): boolean {
	return Boolean(tool.tags?.readOnly && tool.tags.idempotent && REVISION_READS.has(tool.name));
}

// Studio can change outside Tart. Validate the caller's cached text against a fresh read.
function validateRead(
	exposed: ExposedTool,
	args: Record<string, unknown>,
	previous: unknown,
	result: ToolResult,
): ToolResult {
	const [block] = result.content;
	if (result.isError || result.structuredContent || result.content.length !== 1 || block?.type !== "text") return result;
	if (block.text.length < 1024) return result;

	const keys = Object.keys(args).filter(key => key !== RETRY_KEY).sort();
	const query = keys.map(key => [key, args[key]]);
	const scope = [exposed.placeId, exposed.session?.sessionId, exposed.tool.name, query];
	const revision = createHash("sha256").update(JSON.stringify(scope)).update(block.text).digest("base64url").slice(0, 16);
	const text = previous === revision
		? `Unchanged (revision ${revision}). Omit ifRevision for the full result.`
		: `${block.text}\n[revision ${revision}]`;
	return { ...result, content: [{ type: "text", text }] };
}

/** An idempotent tool gets a retryKey argument for free — the server does the deduping. */
function withRetryKey(tool: ToolDefinition): Record<string, unknown> {
	if (!tool.tags?.idempotent) return tool.inputSchema;

	const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
	const extras: Record<string, unknown> = { [RETRY_KEY]: { type: "string", description: RETRY_KEY_DESCRIPTION } };
	if (supportsRevisions(tool)) {
		extras.ifRevision = { type: "string", description: "Prior result revision. Recheck and return only a notice if unchanged." };
	}
	return { ...tool.inputSchema, properties: { ...properties, ...extras } };
}

function retryKeyFor(exposed: ExposedTool, args: Record<string, unknown>): string | undefined {
	if (!exposed.tool.tags?.idempotent) return undefined;

	const key = args[RETRY_KEY];
	if (typeof key !== "string" || key.length === 0) return undefined;
	// Two chats can choose the same key, and so can one chat for two different calls.
	const call = Object.entries(args).sort(([a], [b]) => a.localeCompare(b));
	return `${exposed.session?.sessionId}:${exposed.tool.name}:${JSON.stringify(call)}`;
}

/** Our tag names drop MCP's "Hint" suffix; this puts it back on the way out. */
function toAnnotations(tags: ToolDefinition["tags"]): ToolAnnotations | undefined {
	if (!tags) return undefined;

	const annotations: ToolAnnotations = {};
	if (tags.title !== undefined) annotations.title = tags.title;
	if (tags.readOnly !== undefined) annotations.readOnlyHint = tags.readOnly;
	if (tags.destructive !== undefined) annotations.destructiveHint = tags.destructive;
	if (tags.idempotent !== undefined) annotations.idempotentHint = tags.idempotent;
	if (tags.external !== undefined) annotations.openWorldHint = tags.external;
	// `internal` is ours; MCP has no equivalent and these tools are never advertised anyway.
	return Object.keys(annotations).length > 0 ? annotations : undefined;
}

export function capDirectResult(result: CallToolResult): CallToolResult {
	if (result.structuredContent) {
		const data = JSON.stringify(result.structuredContent);
		if (data.length <= DEFAULT_MAX_RETURN_CHARS) return result;
		// Half a data object is no use as data, so an oversized one goes back as clipped text.
		const { structuredContent: _data, ...rest } = result;
		const others = (result.content ?? []).filter((block) => block.type !== "text" || block.text !== data);
		return capDirectResult({ ...rest, content: [{ type: "text", text: data }, ...others] });
	}
	let changed = false;
	const content = (result.content ?? []).map((block) => {
		if (block.type !== "text" || block.text.length <= DEFAULT_MAX_RETURN_CHARS) return block;
		changed = true;
		return { ...block, text: defaultSpillStore.cap(block.text) };
	});
	return changed ? { ...result, content } : result;
}
