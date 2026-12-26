import { resolve } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { config } from "../config.js";
import { NO_PLACE, findWindows, windowsIn, type OpenWindow, type Windows } from "../bridge/windows.js";
import type { ToolService } from "../mcp.js";
import { hintOnce } from "../bridge/game-errors.js";
import type { ProgressUpdate } from "../bridge/session.js";
import { RequestLimits, untilAborted, type CallLimits } from "../limits.js";
import { withoutServerParams } from "../query.js";
import { errorResult } from "../results.js";
import { Deadline } from "./deadline.js";
import { QuickJsExecutor, type CodeExecutor, type InvokeResult, type Returned } from "./executor.js";
import { withErrorHint } from "./error-hints.js";
import { LuauHistory, type LuauEdit, type LuauPayload } from "./luau-history.js";
import { setupTip } from "../init.js";
import { luauFiles } from "../luau-files.js";
import { limitOf, pluginTools } from "./plugin-tools.js";
import { printReturn, renderReturn } from "./render.js";
import { TART_HAS, type RobloxCall } from "../studio/roblox-tools.js";
import { OwnWindows } from "./own-windows.js";
import { Tips, listsWindows, type Step } from "./tips.js";
import { asReply } from "./wire.js";
import { baseNameOf, buildDeclaration, findArgumentProblem, omittedFrom, parseCatalog, searchCatalog, signatureOf, type Catalog } from "./schema-to-ts.js";
import {
	DEFAULT_MAX_RETURN_CHARS,
	MAX_ALLOWED_RETURN_CHARS,
	SpillStore,
	defaultSpillStore,
} from "../spill.js";


const USAGE = `Drives Roblox Studio from async JS. Do a whole job in ONE call (check, change, playtest, verify, clean up in \`finally\`) and \`return\` only the answer. Luau goes in \`luau\`, never in JS strings; one-off Luau needs no types, comments or indentation. Before building a scene or model, read tart.help("build").

`;
const HYBRID_USAGE = "For two or more steps; direct tools suit one. ";

const HYBRID_DIRECT_TOOLS = new Set(["run_luau", "query", "playtest"]);
/** Served by the Tart server itself, so they are listed even while no Studio is connected. */
export const SERVER_TOOLS = new Set(["tart_status", "define", "libs", "open", "close", "sync"]);
const answersAsData = (base: string, args: Record<string, unknown>) => base === "run_luau" || base === "query" || (base === "playtest" && args.action === "run");

/** Replies shown when a script forgets to return, each cut to an equal share. */
const MAX_UNRETURNED = 10;
const MIN_UNRETURNED_CHARS = 256;
const MAX_CONSOLE_CHARS = 4_000;
/** Enough to go on from, for a script that fails after some of its calls. */
const MAX_BEFORE_ERROR_CHARS = 3_000;

interface CollectedImage {
	type: "image";
	data: string;
	mimeType: string;
}

export interface CodeModeOptions {
	executor?: CodeExecutor;
	disabledTools?: ReadonlySet<string>;
	timeoutMs?: number;
	/** When true, exposes core direct MCP tools alongside `execute` so the model can pick per task. */
	hybrid?: boolean;
	/** Optional spill store for testing; defaults to `defaultSpillStore`. */
	spillStore?: SpillStore;
}

interface Live extends Catalog {
	windows: Windows;
}

/** A window to call, with the tools it has under their bare names. */
interface Target {
	window: OpenWindow;
	toolNamed(base: string): Tool | undefined;
}

type Ask = (handle: string) => string;

const NO_WINDOWS: Windows = { open: [], returning: [], settlesAt: 0 };

function handlesOf(windows: readonly OpenWindow[]): string {
	return windows.map((window) => window.handle).join(", ");
}

function parseEdits(raw: unknown): LuauEdit[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const valid = raw.every((edit) => typeof edit?.old === "string" && edit.old.length > 0 && typeof edit.new === "string");
	return valid ? raw : undefined;
}

function tryParseJson(text: string): unknown {
	const trimmed = text.trim();
	if (trimmed.length === 0) return undefined;
	const first = trimmed[0];
	if (first !== "{" && first !== "[") return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

/** What Exec/Serialize.luau says where it leaves something out. */
const CUT = / more entries not shown|\.\.\. \(\+\d+ more\)|<table, too deep>/;

/** Enough of it for an agent to see whether it is the one it meant. */
function gistOf(luau: LuauPayload): string {
	const starts = (text: string) => JSON.stringify(text.trim().slice(0, 60));
	return typeof luau === "string" ? starts(luau) : Object.entries(luau).map(([name, text]) => `${name} ${starts(text)}`).join(", ");
}

const EXECUTE_SCHEMA: Tool["inputSchema"] = {
	type: "object",
	properties: {
		code: { type: "string", description: "Async JS body. Omit to just run a `luau` string." },
		luau: {
			description: "Luau, `@file.luau` or {name: Luau}. `code` reads it as `luau`.",
			oneOf: [{ type: "string" }, { type: "object", additionalProperties: { type: "string" } }],
		},
		edits: {
			type: "array",
			description: "Patches to `luau` you sent before, which then reruns. Each `old` must be unique.",
			items: { type: "object", properties: { old: { type: "string" }, new: { type: "string" } }, required: ["old", "new"] },
		},
	},
};

function withPlace(tool: Tool): Tool {
	const omitted = omittedFrom(tool.name);
	const listed = Object.entries(tool.inputSchema.properties ?? {}).filter(([name]) => !omitted.includes(name));
	return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...Object.fromEntries(listed), place: { type: "string" } } } };
}

/** Everything an MCP client loads. Fixed for the life of the process: see plugin-tools.ts. */
function metaTools(hybrid: boolean, disabled: ReadonlySet<string>): Tool[] {
	const execute: Tool = {
		name: "execute",
		description: (hybrid ? HYBRID_USAGE : "") + USAGE + buildDeclaration((tool) => disabled.has(tool)),
		inputSchema: EXECUTE_SCHEMA,
		annotations: { title: "Execute Tart code", openWorldHint: false },
		_meta: { "anthropic/alwaysLoad": true },
	};
	if (!hybrid) return [execute];
	const direct = pluginTools.filter((tool) => HYBRID_DIRECT_TOOLS.has(tool.name) && !disabled.has(tool.name));
	return [execute, ...direct.map(withPlace)];
}

export function codeModeService(inner: ToolService, options: CodeModeOptions = {}): ToolService {
	const disabled = options.disabledTools ?? config.disabledTools;
	const timeoutMs = options.timeoutMs ?? config.codeTimeoutMs;
	const hybrid = options.hybrid ?? config.mode === "hybrid";
	const history = new LuauHistory();
	const tips = new Tips(disabled, setupTip);
	const own = new OwnWindows();
	let running = 0;
	/** Agents of one client can share this process, and two scripts at once are the sign of it. */
	let isShared = false;
	const spill = options.spillStore ?? defaultSpillStore;
	let executor = options.executor;
	if (!executor) {
		const quickJs = new QuickJsExecutor();
		quickJs.prepare();
		executor = quickJs;
	}

	const listed = metaTools(hybrid, disabled);
	let placeTools = [...pluginTools.map(({ name }) => name), "define", "libs"].filter((name) => !disabled.has(name));
	let live: Promise<Live> | undefined;
	const wakers = new Set<() => void>();

	inner.onChanged(() => {
		live = undefined;
		for (const wake of [...wakers]) wake();
	});

	const fetchLive = async (): Promise<Live> => {
		const tools = await inner.list();
		const catalog = parseCatalog(tools.filter((tool) => !disabled.has(baseNameOf(tool.name))));
		// A plugin newer than this server has some that only `help` tells of.
		placeTools = [...new Set([...placeTools, ...catalog.baseTools.map(({ name }) => name).filter((name) => !SERVER_TOOLS.has(name))])];
		return { ...catalog, windows: windowsIn(tools) ?? NO_WINDOWS };
	};
	const readLive = (): Promise<Live> => {
		if (live) return live;
		const next = fetchLive();
		live = next;
		next.catch(() => {
			if (live === next) live = undefined;
		});
		return next;
	};

	const changed = (withinMs: number, signal: AbortSignal) =>
		new Promise<void>((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", wake);
				wakers.delete(wake);
				resolve();
			};
			const timer = setTimeout(wake, withinMs);
			wakers.add(wake);
			signal.addEventListener("abort", wake);
		});

	/** The window a call means. Waits only while one it could mean is known to be reconnecting, so a drop never sends a call to another window. */
	const findTarget = async (asked: string | undefined, hint: Ask, limits: CallLimits): Promise<Target> => {
		for (;;) {
			limits.signal.throwIfAborted();
			const current = await readLive();
			const { open, returning, settlesAt } = current.windows;
			const back = returning.filter(({ until }) => until > Date.now());
			const matches = asked === undefined ? [...open, ...back] : findWindows<OpenWindow>([...open, ...back], asked);
			const awaited = back.filter((window) => matches.includes(window));
			const until = matches.length === 0 ? settlesAt : Math.min(...awaited.map((window) => window.until));
			const waitMs = Math.min(until, limits.deadline) - Date.now();
			if (Number.isFinite(until) && waitMs > 0) {
				await changed(waitMs, limits.signal);
				continue;
			}

			const [window, ...others] = matches;
			if (window && others.length === 0) {
				const toolNamed = (base: string) => current.byName.get(window.prefix ? `${window.prefix}__${base}` : base);
				return { window, toolNamed };
			}
			if (window) throw new Error(`Several places are open: ${handlesOf(matches)}. Use ${hint(window.handle)}.`);
			if (open.length > 0) throw new Error(`No open place "${asked}". Open: ${handlesOf(open)}.`);
			throw new Error(NO_PLACE);
		}
	};

	/** The window of a call that names none: the one this script opened, else the one its chat did, else the only one there is. */
	const findOwn = async (mine: ReadonlySet<string>, hint: Ask, limits: CallLimits): Promise<{ target: Target; note?: string }> => {
		const handles = mine.size > 0 ? [...mine] : own.handles;
		const [handle] = handles;
		if (handle === undefined) return { target: await findTarget(undefined, hint, limits) };
		if (handles.length > 1) throw new Error(`This chat opened several places: ${handles.join(", ")}. Use ${hint(handle)}.`);
		try {
			const target = await findTarget(handle, hint, limits);
			const others = (await readLive()).windows.open.length > 1;
			return { target, note: others && mine.size === 0 ? `ran in ${handle}, the window this chat opened` : undefined };
		} catch (err) {
			limits.signal.throwIfAborted();
			const { open } = (await readLive()).windows;
			if (open.some((window) => window.handle === handle)) throw err;
			throw new Error(`${handle}, the window this chat opened, is gone. Open its file again${open.length > 0 ? `, or name another: ${hint(open[0]!.handle)}. Open: ${handlesOf(open)}` : ""}.`);
		}
	};

	/** Knows the tool, or throws what the agent can do about it. */
	const resolveTool = ({ toolNamed }: Target, base: string, current: Live): Tool => {
		const tool = toolNamed(base);
		if (tool) return tool;
		throw new Error(`The Tart plugin in that window has no ${base}. It has: ${current.baseTools.map((candidate) => candidate.name).join(", ")}.`);
	};

	/** A value as printed within `limit`, with the rest kept for `tart.out`. */
	const show = ({ printed, whole }: Pick<Returned, "printed" | "whole">, limit: number, chars: () => number): string => {
		const marker = printed.left === undefined ? "" : spill.marker(printed, whole, chars());
		const sections = printed.sections && `\n${spill.cap(printed.sections, Math.max(limit / 2, limit - printed.text.length))}`;
		return printed.text + marker + sections;
	};

	const nameIn = ({ window }: Target, base: string) => `${window.handle}__${base}`;

	const runExecute = async (
		code: string,
		luau: LuauPayload | undefined,
		maxReturnChars: number,
		lent: LuauPayload | undefined,
		limits: CallLimits,
		onProgress?: (update: ProgressUpdate) => void,
	): Promise<CallToolResult> => {
		const collectedImages: CollectedImage[] = [];
		/** The call that failed last, whose pictures show why. */
		let failed: { why: string; images: CollectedImage[] } | undefined;
		/** The last answers, for a script that forgets to return one. */
		const given: { tool: string; reply: InvokeResult }[] = [];
		let answered = 0;
		const steps: Step[] = [];
		const mine = new Set<string>();
		const notes = new Set<string>();
		/** What calls didn't do as asked, which their script may not have returned. */
		const notices = new Map<string, string>();
		const deadline = new Deadline(timeoutMs, limits);

		const route = async (base: string, args: Record<string, unknown>, limits: CallLimits, place?: string): Promise<InvokeResult> => {
			if (base === "tart_help") {
				const current = await readLive();
				const shown = current.windows.open.length > 0 ? current.baseTools : [...current.baseTools, ...pluginTools.filter((tool) => !disabled.has(tool.name))];
				const asked = typeof args.tool === "string" ? args.tool : typeof args.query === "string" ? args.query : undefined;
				const [isRoblox, tool] = asked?.trim().match(/^(?:tart\.)?roblox(?:[.\s]+(\w+))?(?:\(.*)?$/s) ?? [];
				if (isRoblox !== undefined && !disabled.has("roblox")) return callTool("roblox", "roblox", { help: tool && `roblox.${tool}`, full: args.full === true }, limits);
				return { kind: "reply", value: { text: searchCatalog(shown, asked, args.full === true) } };
			}
			if (base === "tart_out") {
				const read = spill.read(typeof args.id === "string" ? args.id : "", {
					offset: typeof args.offset === "number" ? args.offset : undefined,
					limit: typeof args.limit === "number" ? args.limit : undefined,
					grep: typeof args.grep === "string" ? args.grep : undefined,
				});
				if (!read.ok) throw new Error(read.text);
				return { kind: "reply", value: { text: read.text } };
			}
			if (base === "tart_places") return { value: (await readLive()).windows.open.map((window) => window.handle) };
			if (disabled.has(base)) throw new Error(`Tool "${base}" is disabled.`);
			if (base === "roblox") return callRoblox(args, limits, place);
			if (base === "tart_status") {
				const reply = await callTool(base, base, args, limits);
				if (own.handles.length > 0) (reply.value as { text: string }).text += `\nopened by this chat: ${own.handles.join(", ")}`;
				return reply;
			}

			if (base === "open") {
				const { data } = (await callTool(base, base, args, limits)).value as { data: { handle: string; note?: string } };
				const { open, returning } = (await readLive()).windows;
				own.opened(resolve(String(args.file)), data.handle, (handle) => [...open, ...returning].some((window) => window.handle === handle));
				mine.add(data.handle);
				const isOnly = own.handles.length === 1;
				const reach = isOnly ? "tart.* goes to it now" : `this chat has other windows open, so call it by name: tart.place("${data.handle}")`;
				return { value: { handle: data.handle, text: [`${data.handle} is open, and ${reach}`, data.note].filter(Boolean).join("; ") } };
			}

			const asked = place ?? (SERVER_TOOLS.has(base) && typeof args.place === "string" ? args.place : undefined);
			if (base === "close" && asked === undefined && own.handles.length === 0) throw new Error('This chat opened no window. To close another that Tart opened: tart.close("<handle>"). tart.status() lists them');
			// Its project says which window it means, unless this chat has one of its own.
			if (base === "sync" && asked === undefined && mine.size === 0 && own.handles.length === 0) return callTool(base, base, args, limits);
			const hint = (handle: string) => `tart.place("${handle}").${base}(...)`;
			const { target, note } = asked === undefined ? await findOwn(mine, hint, limits) : { target: await findTarget(asked, hint, limits) };
			if (note) notes.add(note);
			if (SERVER_TOOLS.has(base)) {
				const { handle } = target.window;
				const reply = await callTool(base, base, { ...args, place: handle }, limits);
				if (base === "close") {
					own.closed(handle);
					mine.delete(handle);
				}
				return reply;
			}

			const tool = resolveTool(target, base, await readLive());
			const problem = findArgumentProblem(tool, withoutServerParams(args));
			const signature = () => signatureOf({ ...tool, name: base });
			if (problem) throw new Error(`tart.${base} ${problem}. Use ${signature()}`);
			// JSON by default, so the script can filter and count before it returns.
			const asData = answersAsData(base, args) && args.format === undefined;
			return callTool(nameIn(target, base), base, asData ? { ...args, format: "json" } : args, limits, signature);
		};

		/** Roblox's own server has other names for the windows, so it is told what this one is known by. */
		const callRoblox = async (args: Record<string, unknown>, limits: CallLimits, place?: string): Promise<InvokeResult> => {
			// They would give back what the user took away.
			if (disabled.size > 0 && TART_HAS.has(String(args.tool))) throw new Error(`Some of Tart's own tools are turned off here, and with them Roblox's that do the same, such as ${args.tool}.`);
			const { open, returning } = (await readLive()).windows;
			const isGiven = (args.args as { studio_id?: unknown } | undefined)?.studio_id !== undefined;
			if (args.tool === undefined || isGiven || (place === undefined && own.handles.length + open.length + returning.length === 0)) return callTool("roblox", "roblox", args, limits);
			const hint = (handle: string) => `tart.place("${handle}").roblox.${args.tool}(...)`;
			let window: RobloxCall["window"];
			let note: string | undefined;
			try {
				const found = place === undefined ? await findOwn(mine, hint, limits) : { target: await findTarget(place, hint, limits) };
				window = found.target.window;
				note = found.note;
			} catch (err) {
				limits.signal.throwIfAborted();
				// Not every tool is for a window, and which are is known only once the server runs.
				window = (err as Error).message;
			}
			const reply = await callTool("roblox", "roblox", { ...args, window }, limits);
			// One that was refused ran nowhere.
			if (note) notes.add(note);
			return reply;
		};

		const callTool = async (name: string, base: string, args: Record<string, unknown>, limits: CallLimits, signature?: () => string): Promise<InvokeResult> => {
			limits.signal.throwIfAborted();
			const running = deadline.startTool(limitOf(base));
			const forwardProgress = (update: ProgressUpdate) => {
				running.progress();
				onProgress?.({ ...update, message: update.message ? `[${base}] ${update.message}` : `[${base}]` });
			};
			let result: CallToolResult;
			try {
				// Told to stop, a tool may still clean up, so it gets as long as the script does for that.
				result = await untilAborted(inner.call(name, args, forwardProgress, limits), deadline.cleanup.signal);
			} finally {
				running.end();
			}

			const textParts: string[] = [];
			const images: { type: "image"; data: string; mimeType: string }[] = [];
			for (const block of result.content ?? []) {
				if (block.type === "image") images.push(block);
				else if (block.type === "text") textParts.push(block.text);
			}
			const text = textParts.join("\n");
			if (result.isError) {
				// The script gets no data of a call that failed, so what its text leaves out is kept.
				const isCut = result.structuredContent && CUT.test(text);
				const rest = isCut ? `\nAll of it: tart.out("${spill.hold(JSON.stringify(result.structuredContent, null, 1))}",{grep})` : "";
				const why = withErrorHint(text || `${base} failed`, { toolName: base, signature: signature?.() }) + rest;
				failed = { why, images };
				throw new Error(why);
			}

			if (typeof result.notice === "string") notices.set(result.notice, base);
			// Structured data replaces the text that repeats it. Text that was asked for stays text, even if it would parse.
			const data = result.structuredContent ?? (args.format === "text" ? undefined : tryParseJson(text));
			const reply: Record<string, unknown> = data !== undefined ? { data } : { text };
			if (images.length > 0) {
				reply.images = images.map((image) => ({
					index: collectedImages.push(image) - 1,
					mimeType: image.mimeType,
					bytes: Math.floor((image.data.length * 3) / 4),
				}));
			}
			// Parsing it again to be sure would cost as much as the reply did.
			const repeatsData = data === undefined || (text.startsWith("{") && text.endsWith("}"));
			return { kind: base === "run_luau" && result.structuredContent ? "snippet" : "reply", value: reply, text: repeatsData ? undefined : text };
		};

		/** Every answer under its own name, so a script that forgot to return costs no second turn and no clean-up step passes for the result. */
		const renderUnreturned = (heading: string, room = maxReturnChars): string => {
			if (given.length === 0) return "(finished without a `return`)";
			const share = Math.max(MIN_UNRETURNED_CHARS, Math.floor(room / given.length));
			const answers = given.map(({ tool, reply }) => {
				const images = (reply.value as { images?: unknown[] } | null)?.images?.length ?? 0;
				const unseen = images > 0 ? `\n(${images} image${images > 1 ? "s" : ""} not shown: return the reply to see ${images > 1 ? "them" : "it"})` : "";
				const value = reply.kind ? asReply(reply.kind, reply.value as Record<string, unknown>) : reply.value;
				return `${tool}: ${show({ printed: printReturn(value, share), whole: () => renderReturn(value) }, share, () => JSON.stringify(reply.value).length)}${unseen}`;
			});
			const skipped = answered > given.length ? `, last ${given.length} of ${answered} calls` : "";
			return [`(${heading}${skipped})`, ...answers].join("\n");
		};

		const execResult = await executor.execute(code, {
			deadline,
			luau,
			lent,
			onLent: () => {
				notes.add(`no \`luau\` was sent, so this used the last one: ${gistOf(lent!)}`);
				history.record({ luau: lent!, code });
			},
			limit: maxReturnChars,
			tools: placeTools,
			invoke: async (base, sent, limits, place) => {
				// execute's own name for it, one level up.
				const { luau: code, ...others } = sent;
				const args = base === "run_luau" && typeof code === "string" && others.code === undefined ? { ...others, code } : sent;
				const step: Step = { tool: base, args, startedAt: Date.now() };
				steps.push(step);
				const reply = await route(base, args, limits, place);
				step.endedAt = Date.now();
				if (listsWindows(base)) step.windows = (await readLive()).windows.open.map(({ handle }) => handle);
				answered += 1;
				if (given.push({ tool: base.replace(/^tart_/, ""), reply }) > MAX_UNRETURNED) given.shift();
				return reply;
			},
		});

		const sections: string[] = [];
		if (execResult.logs.length > 0) sections.push(`[console]\n${spill.cap(execResult.logs.join("\n"), Math.min(MAX_CONSOLE_CHARS, maxReturnChars / 2))}`);

		if (execResult.error) {
			sections.push(withErrorHint(execResult.error, { code }));
			// Those calls did what they do, and without their answers the agent would make them all again to know.
			if (given.length > 0) sections.push(renderUnreturned("these calls had already answered", MAX_BEFORE_ERROR_CHARS));
			// Images of the calls that worked are never attached: they'd cost vision tokens for nothing.
			const failure = errorResult([spill.cap(sections.join("\n\n"), maxReturnChars), ...notes].join("\n\n"));
			// The script may have caught that one, and ended on something else.
			return { ...failure, content: [...failure.content, ...(failed && execResult.error.includes(failed.why) ? failed.images : [])] };
		}

		const { returned } = execResult;
		if (returned) sections.push(show(returned, maxReturnChars, () => returned.chars));
		else if (sections.length === 0) sections.push(renderUnreturned("no `return`; what each call gave"));
		const images = execResult.images.map((index) => collectedImages[index]!);
		const tip = tips.next(steps);
		const shown = sections.join("\n\n");
		const untold = [...notices].filter(([notice]) => !shown.includes(notice)).map(([notice, tool]) => `${tool}: ${notice}`);
		return { content: [{ type: "text", text: [hintOnce(shown), ...untold, ...notes, ...(tip ? [tip] : [])].join("\n\n") }, ...images] };
	};

	return {
		list: () => listed,
		call: async (name, args, onProgress, limits = new RequestLimits()): Promise<CallToolResult> => {
			if (name === "execute") {
				const rawLuau = args.luau;
				let luau: LuauPayload | undefined;
				if (rawLuau !== undefined) {
					if (typeof rawLuau === "string") {
						luau = rawLuau;
					} else if (typeof rawLuau === "object" && rawLuau !== null && !Array.isArray(rawLuau)) {
						const map: Record<string, string> = {};
						for (const [k, v] of Object.entries(rawLuau as Record<string, unknown>)) {
							if (typeof v !== "string") {
								return errorResult(`luau.${k} must be a string.`);
							}
							map[k] = v;
						}
						luau = map;
					} else {
						return errorResult("`luau` must be a string or Record<string, string>.");
					}
					try {
						luau = luauFiles.load(luau);
					} catch (err) {
						return errorResult((err as Error).message);
					}
				}

				let code = typeof args.code === "string" ? args.code : "";
				if (args.edits !== undefined) {
					const edits = parseEdits(args.edits);
					if (!edits || luau !== undefined) {
						const problem = edits ? "Pass `edits` or `luau`, not both." : "`edits` must be a non-empty array of {old, new} strings.";
						return errorResult(problem);
					}
					const outcome = history.edit(edits);
					if (!outcome.ok) return errorResult(outcome.error);
					luau = outcome.sent.luau;
					luauFiles.edited(outcome.from, luau);
					if (code.trim().length === 0) code = outcome.sent.code;
				}
				if (code.trim().length === 0) {
					if (typeof luau === "string" && luau.trim().length > 0) {
						code = "return await tart.run_luau({ code: luau });";
					} else if (luau && typeof luau === "object") {
						const keys = Object.keys(luau);
						const first = keys[0] ?? "script";
						return errorResult(`When \`luau\` is an object map (keys: ${keys.join(", ") || "none"}), also pass \`code\` (e.g. \`return await tart.run_luau({ code: luau.${first} });\`). Only a plain string \`luau\` runs automatically without \`code\`.`);
					} else {
						return errorResult("`code` must be a non-empty string (or pass a non-empty string in `luau`).");
					}
				}

				const lent = luau === undefined && !isShared ? history.last : undefined;
				if (luau !== undefined) history.record({ luau, code });

				const maxReturnChars =
					typeof args.maxReturnChars === "number" && Number.isFinite(args.maxReturnChars)
						? Math.max(256, Math.min(Math.floor(args.maxReturnChars), MAX_ALLOWED_RETURN_CHARS))
						: DEFAULT_MAX_RETURN_CHARS;

				isShared ||= running > 0;
				running += 1;
				try {
					return await runExecute(code, luau, maxReturnChars, lent, limits, onProgress);
				} finally {
					running -= 1;
				}
			}
			if (hybrid && HYBRID_DIRECT_TOOLS.has(name) && !disabled.has(name)) {
				try {
					const { place, ...own } = args;
					const hint = (handle: string) => `place: "${handle}"`;
					const { target, note } = typeof place === "string" ? { target: await findTarget(place, hint, limits) } : await findOwn(new Set(), hint, limits);
					resolveTool(target, name, await readLive());
					const startedAt = Date.now();
					const { notice: _, ...result } = await inner.call(nameIn(target, name), own, onProgress, limits);
					const tip = result.isError ? undefined : tips.next([{ tool: name, args: own, startedAt, endedAt: Date.now() }]);
					return { ...result, content: [...result.content, ...[note, tip].flatMap((text) => (text ? [{ type: "text" as const, text }] : []))] };
				} catch (err) {
					return errorResult((err as Error).message);
				}
			}
			return errorResult(`Unknown tool "${name}". Use "execute" (with tart.${name} or tart.help()).`);
		},
		// The list never changes, so there is never anything to tell a client.
		onChanged: () => {},
		offChanged: () => {},
	};
}
