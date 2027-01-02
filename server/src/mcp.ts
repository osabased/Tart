import { queryCall } from "./query.js";
import { findUnused, runPlaytestOnce, stopWithLogs } from "./playtest-run.js";
import { withServerTools } from "./codemode/plugin-tools.js";
import { createHash } from "node:crypto";
import type { CallToolResult, Tool, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { log } from "./config.js";
import { callWithLibs } from "./lib-ship.js";
import { nextCallId, unsure, type AskedCall } from "./bridge/calls.js";
import { askForKey, storeApiKey } from "./key.js";
import type { CallLimits } from "./limits.js";
import { luauFiles } from "./luau-files.js";
import { LIB_NAME_RE, defaultLibStore, hashSource } from "./libs.js";
import { RETRY_KEY, type ToolDefinition, type ToolResult } from "./protocol.js";
import { settle } from "./postprocess.js";
import { publish } from "./publish.js";
import { whileTelling } from "./progress.js";
import { dataResult, errorResult, orError, textOf, textResult, withRevision } from "./results.js";
import { RetryCache } from "./retry-cache.js";
import { DEFAULT_MAX_RETURN_CHARS, defaultSpillStore } from "./spill.js";
import type { ExposedTool, SessionRegistry } from "./bridge/registry.js";
import { contextOf, routeFor } from "./bridge/routing.js";
import { errorsDuring } from "./bridge/game-errors.js";
import { NO_PLACE, findWindows, joinToolName, splitToolName, withWindows, withoutWindows } from "./bridge/windows.js";
import type { ProgressUpdate, Session } from "./bridge/session.js";
import { CLOSE_TOOL, DEFINE_TOOL, KEY_TOOL, LIBS_TOOL, OPEN_TOOL, PUBLISH_TOOL, SAVE_TOOL, STATUS_TOOL, SYNC_TOOL, serverTools } from "./server-tools.js";
import { OpenedWindows } from "./studio/opened.js";
import { findPlace } from "./studio/place-files.js";
import { atFullRate, timesFrames } from "./studio/full-rate.js";
import { recorded } from "./studio/recording.js";
import { save } from "./studio/saving.js";
import { findServable } from "./studio/serving.js";
import { Syncing } from "./studio/syncing.js";
import { WAITING_FOR_ITS_TURN } from "./studio/starts.js";

/** They start and end playtests. */
const PLAYS = new Set(["playtest", "run_timeline"]);

const EAGER_TOOLS = new Set(["run_luau", "playtest"]);

export const queryMode = process.env.TART_QUERY_MODE ?? "query";
export const listsQuery = queryMode === "query" || queryMode === "defer";
export const helperHint = "Prefer tart.Find, tart.Rows, tart.Count and tart.Grep over loops in run_luau. Return plain tables. ";

/** How classic mode shows the tools. TART_QUERY_MODE only changes this: the other modes describe their tools themselves. */
export function classicTools(tools: readonly Tool[]): Tool[] {
	return withServerTools(withoutWindows(tools))
		.filter((tool) => listsQuery || splitToolName(tool.name).base !== "query")
		.map((tool) => {
			if (!(listsQuery || queryMode === "helpers") || splitToolName(tool.name).base !== "run_luau") return tool;
			const luau: Tool = { ...tool, description: helperHint + tool.description };
			if (queryMode === "defer") {
				luau._meta = { ...luau._meta };
				delete luau._meta["anthropic/alwaysLoad"];
			}
			return luau;
		});
}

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

async function handleSync(syncing: Syncing, { config: project, tools, place, overwrite, unasked }: Record<string, unknown>, limits?: CallLimits, asked?: AskedCall): Promise<CallToolResult> {
	const which = { config: project as string, tools: tools as string | undefined };
	if (unasked) {
		if (asked?.process !== undefined) syncing.want(which, asked.process);
		return { content: [] };
	}
	return textResult(await syncing.sync({ ...which, place: place as string | undefined, overwrite: overwrite === true }, limits));
}

async function handleOpen(opened: OpenedWindows, { file, built, project, tools, discard }: Record<string, unknown>, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits, asked?: AskedCall): Promise<CallToolResult> {
	const place = { file: file as string, built: built as string | undefined, project: project as string | undefined, tools: tools as string | undefined };
	return dataResult({ ...await whileTelling(onProgress, WAITING_FOR_ITS_TURN, (say) => opened.open(place, { discard: discard === true, by: asked?.process }, say, limits)) });
}

async function handleClose(registry: SessionRegistry, opened: OpenedWindows, { place, discard }: Record<string, unknown>, onProgress?: (update: ProgressUpdate) => void, asked?: AskedCall): Promise<CallToolResult> {
	const session = typeof place === "string" ? registry.windowNamed(place) : undefined;
	if (!session) throw new Error(asked?.again ? unsure("close", "Tart's bridge was lost") : `close needs a window's own handle, and none is called ${JSON.stringify(place)}`);
	return textResult(await whileTelling(onProgress, "closing Studio", () => opened.close(session, discard === true)));
}

async function handleSave(registry: SessionRegistry, opened: OpenedWindows, { place }: Record<string, unknown>, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits): Promise<CallToolResult> {
	const session = typeof place === "string" ? registry.windowNamed(place) : undefined;
	if (!session) throw new Error(`save needs a window's own handle, and none is called ${JSON.stringify(place)}`);
	return textResult(await whileTelling(onProgress, "saving", () => save(registry, opened, session, limits)));
}

function editSession(registry: SessionRegistry, { place }: Record<string, unknown>): Session {
	const { open } = registry.windows();
	if (open.length === 0) throw new Error(NO_PLACE);
	const asked = typeof place === "string" ? place : "";
	const found = asked ? findWindows(open, asked) : open;
	if (found.length === 1) return registry.windowNamed(found[0]!.handle)!;
	const handles = (found.length > 0 ? found : open).map((window) => window.handle).join(", ");
	throw new Error(found.length > 0 ? `Several places are open: ${handles}. Pass \`place\`.` : `No open place "${asked}". Open: ${handles}.`);
}

async function defineLib(session: Session, name: string, source: unknown, limits?: CallLimits): Promise<Record<string, unknown>> {
	if (typeof source !== "string") throw new Error(`Library "${name}" source must be a string.`);
	name = name.trim();
	if (!LIB_NAME_RE.test(name)) throw new Error(`Invalid library name "${name}". Must match ${LIB_NAME_RE} (e.g. "Build").`);
	if (source.trim().length === 0) {
		const existed = defaultLibStore.delete(session.placeId, name);
		session.shippedLibs.set(name, ""); // the next call tells Studio to drop it
		return { name, deleted: existed };
	}
	const twin = defaultLibStore.twinOf(session.placeId, name);
	if (twin) throw new Error(`"${name}" differs from "${twin}" only in case. Use that name, or delete it first with source: ""`);
	const reply = await session.call("run_luau", {
		code: "return nil",
		format: "json",
		_defineLib: { name, hash: hashSource(source), source },
	}, undefined, limits);
	if (reply.isError) throw new Error(textOf(reply.content) || `Failed to compile library ${name}`);
	const exported = (reply.structuredContent as { value?: { exports?: unknown } } | undefined)?.value?.exports;
	const { hash, exports, dropped } = defaultLibStore.set(session.placeId, name, source, Array.isArray(exported) ? exported.map(String) : []);
	session.shippedLibs.set(name, hash);
	return { name, hash, exports, ...(dropped.length > 0 ? { dropped } : {}) };
}

async function handleDefine(registry: SessionRegistry, args: Record<string, unknown>, limits?: CallLimits): Promise<CallToolResult> {
	const session = editSession(registry, args);
	if (!args.libs || typeof args.libs !== "object" || Array.isArray(args.libs)) {
		if (typeof args.source !== "string") throw new Error("Pass `{name, source}` or `{libs: {Name: source, ...}}`.");
		return dataResult(await defineLib(session, typeof args.name === "string" ? args.name : "", args.source, limits));
	}

	const entries = Object.entries(args.libs as Record<string, unknown>);
	if (entries.length === 0) throw new Error("`libs` map is empty.");
	const libs: Record<string, unknown>[] = [];
	for (const [name, source] of entries) {
		try {
			libs.push(await defineLib(session, name, source, limits));
		} catch (err) {
			const kept = libs.map(({ name }) => name).join(", ");
			throw new Error((err as Error).message + (kept && `\n${kept} ${libs.length > 1 ? "were" : "was"} defined; the rest wasn't.`));
		}
	}
	return dataResult({ libs });
}

function handleLibs(registry: SessionRegistry, args: Record<string, unknown>): CallToolResult {
	const session = editSession(registry, args);
	return dataResult({ place: session.placeName, libs: defaultLibStore.list(session.placeId) });
}

async function statusReport(registry: SessionRegistry, opened: OpenedWindows): Promise<CallToolResult> {
	const { opened: openedFrom, others } = await opened.describe();
	const [refused] = registry.refused.values();
	const nothing = refused ? `a Studio window was refused: ${refused.why}` : NO_PLACE;
	const lines = registry.hasSessions() ? registry.describe(openedFrom) : [nothing];
	return textResult([...lines, ...others].join("\n"));
}

type Serve = (...given: Parameters<ToolService["call"]> extends [string, ...infer Rest] ? Rest : never) => CallToolResult | Promise<CallToolResult>;

export function localService(registry: SessionRegistry, opened = new OpenedWindows(registry), syncing = new Syncing(registry, opened)): ToolService {
	const retries = new RetryCache();
	const served = new Map<string, Serve>([
		[STATUS_TOOL.name, () => statusReport(registry, opened)],
		[DEFINE_TOOL.name, (args, _, limits) => handleDefine(registry, args, limits)],
		[LIBS_TOOL.name, (args) => handleLibs(registry, args)],
		[OPEN_TOOL.name, (args, onProgress, limits, asked) => handleOpen(opened, args, onProgress, limits, asked)],
		[CLOSE_TOOL.name, (args, onProgress, _, asked) => handleClose(registry, opened, args, onProgress, asked)],
		[SAVE_TOOL.name, (args, onProgress, limits) => registry.whileServing(handleSave(registry, opened, args, onProgress, limits))],
		[SYNC_TOOL.name, (args, _, limits, asked) => registry.whileServing(handleSync(syncing, args, limits, asked))],
	]);
	return {
		list: () => [...serverTools.map((tool) => (tool === STATUS_TOOL ? withWindows(tool, registry.windows()) : tool)), ...registry.list().map(advertise)],
		call: (name, ...given) => {
			const serve = served.get(name);
			return serve ? orError(() => serve(...given)) : registry.whileServing(callLocal(registry, retries, name, ...given));
		},
		onChanged: (listener) => void registry.on("changed", listener),
		offChanged: (listener) => void registry.off("changed", listener),
	};
}

/** Adds the tools this server builds out of the plugin's own. */
export function enhancedService(service: ToolService): ToolService {
	return {
		list: async () => withServerTools(await service.list()),
		call: async (name, given, onProgress, limits) => {
			const { prefix, base } = splitToolName(name);
			let args: Record<string, unknown>;
			try {
				args = luauFiles.fill(base, given);
			} catch (err) {
				return errorResult((err as Error).message);
			}
			if (name === OPEN_TOOL.name) {
				return orError(async () => {
					const place = await whileTelling(onProgress, "building the place", () => findPlace(args.file));
					return service.call(name, { ...place, discard: args.discard }, onProgress, limits);
				});
			}
			if (name === PUBLISH_TOOL.name) return orError(async () => textResult(await whileTelling(onProgress, "publishing", (say) => publish(args, say, limits?.signal))));
			if (name === KEY_TOOL.name) return orError(async () => textResult(await whileTelling(onProgress, "opening a page for the key", (say) => askForKey(say, limits?.signal))));
			if (name === SYNC_TOOL.name) {
				return orError(() => {
					const project = findServable(typeof args.project === "string" ? args.project : undefined);
					if (!project) throw new Error("There is no Rojo or Rogen project in the folder this chat was started in, or above it. Name one: tart.sync({project: \"C:/my/game\"})");
					return service.call(name, { place: args.place, overwrite: args.overwrite, ...project }, onProgress, limits);
				});
			}
			if (base === "playtest") {
				if (args.action === "run") return runPlaytestOnce(service, name, args, onProgress, limits);
				const unused = findUnused(args);
				if (unused) return errorResult(unused);
				if (args.action === "stop" && args.logs === true) return stopWithLogs(service, name, onProgress, limits);
			}
			if (base === "query") {
				return orError(async () => {
					const result = await service.call(joinToolName(prefix, "run_luau"), queryCall(args), onProgress, limits);
					const reply = result.structuredContent as { value?: Record<string, unknown> } | undefined;
					if (result.isError || !reply?.value) return result;
					const [, ...notices] = result.content;
					return { ...result, content: [{ type: "text", text: JSON.stringify(reply.value) }, ...notices], structuredContent: reply.value };
				});
			}
			return service.call(name, args, onProgress, limits);
		},
		onChanged: (listener) => service.onChanged(listener),
		offChanged: (listener) => service.offChanged(listener),
	};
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
	const call: AskedCall = asked ? { ...asked, here: registry.windowNamed(splitToolName(name).prefix) === target } : { id: nextCallId(), again: false };
	try {
		const { apiKey, ...withoutKey } = args;
		// Stored here: it's the caller's secret, which Studio has no use for.
		const stored = exposed.tool.name === "upload_image" && typeof apiKey === "string" && apiKey.trim() !== "" ? `[remembered the API key in ${await storeApiKey(apiKey)}]` : undefined;
		if (stored && !args.file && !args.root) return textResult(stored);
		const run = async (sent: Record<string, unknown>) => {
			const reply = await callWithLibs(session, target, exposed.tool.name, sent, onProgress, limits, call);
			return withErrors(exposed.tool.name, target !== session, await settle(exposed.tool.name, reply, call.id));
		};
		const sent = stored ? withoutKey : conditional ? readArgs : args;
		const tool = exposed.tool.name;
		const answer = () => (PLAYS.has(tool) ? recorded(registry, session, sent, run, limits) : run(sent));
		const settled = (timesFrames(tool, sent) ? await atFullRate(registry, session, call.id, answer) : await answer()) as ToolResult;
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
		: withRevision(block.text, revision);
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
