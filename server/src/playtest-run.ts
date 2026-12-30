import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { hintIn, isErrorLine } from "./bridge/game-errors.js";
import { launchNotes, type Launch } from "./bridge/ready.js";
import type { ProgressUpdate } from "./bridge/session.js";
import { joinToolName, splitToolName } from "./bridge/windows.js";
import { RUN_STEPS } from "./luau-files.js";
import { RequestLimits, cleanupLimits, type CallLimits } from "./limits.js";
import { compact, withoutServerParams } from "./query.js";
import { errorResult, snippetWords, textOf } from "./results.js";
import { videoLine, type Video } from "./studio/recording.js";

export interface ToolCaller {
	call(
		name: string,
		args: Record<string, unknown>,
		onProgress?: (update: ProgressUpdate) => void,
		limits?: CallLimits,
	): Promise<CallToolResult>;
}

// Higher than run_luau's 10s because the character and game scripts are still loading.
const DEFAULT_RUN_TIMEOUT_SECONDS = 20;
const MAX_RUN_TIMEOUT_SECONDS = 60;

const RUN_EXTRA_PROPERTIES: Record<string, unknown> = {
	server: { type: "string", description: "Luau to run on server." },
	client: { type: "string", description: "Luau to run on client 1." },
	check: { type: "string", description: "Luau to run on server after client, such as to read what it changed." },
	waitUntil: { type: "string", description: "Read-only Luau condition that the first of server, client and check waits for." },
	timeoutSeconds: {
		type: "number",
		description: `Limit for each of server, client and check. Defaults to ${DEFAULT_RUN_TIMEOUT_SECONDS}, max ${MAX_RUN_TIMEOUT_SECONDS}.`,
		minimum: 1,
		maximum: MAX_RUN_TIMEOUT_SECONDS,
	},
	format: { type: "string", enum: ["text", "json"], description: "json gives data.server and data.client." },
	logs: { type: "boolean", description: "Return server and client logs before stopping. For action stop too." },
};

const RUN_DESCRIPTION_SUFFIX =
	" action: run, which all arguments from server on are for, starts a playtest, runs server, then client, then check, each once the one before is done, and stops cleanly in one call.";

export function extendPlaytestTool(tool: Tool): Tool {
	const schema = tool.inputSchema;
	const props = (schema.properties ?? {}) as Record<string, unknown>;
	const action = (props.action ?? {}) as Record<string, unknown>;
	return {
		...tool,
		description: (tool.description ?? "") + RUN_DESCRIPTION_SUFFIX,
		inputSchema: {
			...schema,
			properties: {
				...props,
				record: { type: "boolean", description: "Films the player's view with sound, up to 30 s from when the game can be played. The reply that stops the playtest gives the .mp4: data.video {path, seconds}. One player only. To look at moments yourself, tart.Film costs less." },
				action: { ...action, enum: [...((action.enum as string[] | undefined) ?? []), "run"] },
				...RUN_EXTRA_PROPERTIES,
			} as Tool["inputSchema"]["properties"],
		},
	};
}

const FOR_RUN = Object.keys(RUN_EXTRA_PROPERTIES).filter((name) => name !== "format");
/** What an action takes besides `action`, for those that take little. */
const TAKES: Record<string, readonly string[]> = { stop: ["logs"], status: [] };
const NOT_GIVEN = new Set<unknown>([undefined, null, "", false]);

/** What an action other than run would leave out without a word, as a refusal. */
export function findUnused(args: Record<string, unknown>): string | undefined {
	const { action, format: _format, ...given } = withoutServerParams(args);
	const takes = TAKES[String(action)];
	const unused = Object.keys(given).filter((name) => !NOT_GIVEN.has(given[name]) && (takes ? !takes.includes(name) : FOR_RUN.includes(name)));
	if (unused.length === 0) return undefined;
	const isForRun = unused.some((name) => FOR_RUN.includes(name));
	return `action "${String(action)}" has no use for ${unused.join(", ")}, so nothing was done. ${isForRun ? 'action "run" starts a playtest, runs them and stops it; in one that is open already, use run_luau with context "server" or "client"' : 'They are for action "start" or "run"'}`;
}

/** What Tools/Playtest.luau says of a start, and bridge/ready.ts adds. */
interface Launched extends Launch {
	/** Also after a failure, which can leave the playtest open. */
	open?: boolean;
}

/** Without the lines on the game's errors, which the reply to the stop has for the whole test. */
function snippetText(result: CallToolResult): string {
	const { gameErrors: _errors, ...data } = result.structuredContent ?? {};
	return snippetWords(data, JSON.stringify) ?? textOf(result.content.filter((block) => block.type !== "text" || !isErrorLine(block.text))).trim();
}

/** What a snippet gave, without what every one that worked has, and without the game's errors, which the notes have. */
function snippetData({ structuredContent, content }: CallToolResult): unknown {
	if (!structuredContent) return snippetText({ content });
	const { ok: _ok, gameErrors: _errors, logs, ...rest } = structuredContent;
	return Array.isArray(logs) && logs.length > 0 ? { ...rest, logs } : rest;
}

/** Another tool of the same window. */
const beside = (name: string, base: string): string => joinToolName(splitToolName(name).prefix, base);

const bothLogs = (service: ToolCaller, playtestName: string, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits) =>
	Promise.all(["server", "client"].map((context) => service.call(beside(playtestName, "get_logs"), { context }, onProgress, limits))) as Promise<[CallToolResult, CallToolResult]>;

/** They end with the playtest, so they are read before it does. */
export async function stopWithLogs(service: ToolCaller, playtestName: string, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits): Promise<CallToolResult> {
	const logs = await bothLogs(service, playtestName, onProgress, limits);
	const stopped = await service.call(playtestName, { action: "stop" }, onProgress, limits);
	return { ...stopped, content: [...stopped.content, ...logs.map(({ content }, index) => ({ type: "text" as const, text: `${index === 0 ? "server" : "client"}_logs:\n${textOf(content)}` }))] };
}

/** With `format: "json"` the reply also has what each side gave as data, under its name. */
export async function runPlaytestOnce(
	service: ToolCaller,
	playtestName: string,
	args: Record<string, unknown>,
	onProgress?: (update: ProgressUpdate) => void,
	limits: CallLimits = new RequestLimits(),
): Promise<CallToolResult> {
	const { waitUntil, logs, format, timeoutSeconds = DEFAULT_RUN_TIMEOUT_SECONDS, ...others } = args;
	const forStart = Object.fromEntries(Object.entries(others).filter(([name]) => !RUN_STEPS.some((step) => step.name === name)));
	for (const name of ["waitUntil", ...RUN_STEPS.map((step) => step.name)]) {
		if (args[name] !== undefined && (typeof args[name] !== "string" || !args[name])) return errorResult(`${name} must be a non-empty string`);
	}
	const steps = RUN_STEPS.filter(({ name }) => args[name] !== undefined);
	if (waitUntil !== undefined && steps.length === 0) {
		return errorResult("waitUntil is what server, client or check waits for, and none was given");
	}
	if (logs !== undefined && typeof logs !== "boolean") {
		return errorResult("logs must be a boolean");
	}

	if (typeof timeoutSeconds !== "number" || !(timeoutSeconds >= 1 && timeoutSeconds <= MAX_RUN_TIMEOUT_SECONDS)) {
		return errorResult(`timeoutSeconds must be a number from 1 to ${MAX_RUN_TIMEOUT_SECONDS}`);
	}

	const startArgs = { ...compact(forStart), action: "start", _run: true };

	const cleanup = cleanupLimits(limits);
	const startResult = await service.call(playtestName, startArgs, onProgress, limits);
	const { open, noVariables, ready, files }: Launched = startResult.structuredContent ?? {};
	if ((startResult.isError && open) || limits.signal.aborted) {
		const stopAfterFail = await service.call(playtestName, { action: "stop" }, onProgress, cleanup);
		return errorResult(`${textOf(startResult.content)}\n\n${textOf(stopAfterFail.content)}`);
	}
	if (startResult.isError) return startResult;

	const sections: string[] = [];
	const data: Record<string, unknown> = { ...(noVariables && { noVariables }), ...(ready && { ready }), ...(files && { files }) };
	const asked = format === undefined ? { timeoutSeconds } : { timeoutSeconds, format };
	let finishedSteps = 0;
	// Progress restarts the sandbox deadline, so a slow run still reaches the stop below.
	const reportStep = (message: string) => onProgress?.({ progress: ++finishedSteps, message });
	let hadError = false;
	let hint: string | undefined;
	const pictures: CallToolResult["content"] = [];
	const add = (label: string, result: CallToolResult) => {
		if (result.isError) hadError = true;
		hint ??= hintIn(result.content);
		pictures.push(...result.content.filter(({ type }) => type === "image"));
		sections.push(`${label}:\n${snippetText(result)}`);
		data[label] = snippetData(result);
	};
	let stopResult: CallToolResult;

	try {
		reportStep("playtest started");
		for (const [index, { name, context }] of steps.entries()) {
			const wait = index === 0 && waitUntil !== undefined && { waitUntil };
			add(name, await service.call(beside(playtestName, "run_luau"), { code: args[name], context, ...asked, ...wait }, onProgress, limits));
			reportStep(`${name} done`);
		}
		if (logs) {
			const [serverLogs, clientLogs] = await bothLogs(service, playtestName, onProgress, limits);
			add("server_logs", serverLogs);
			add("client_logs", clientLogs);
		}
	} finally {
		stopResult = await service.call(playtestName, { action: "stop" }, onProgress, cleanup);
	}

	if (stopResult.isError) hadError = true;
	const { video } = (stopResult.structuredContent ?? {}) as { video?: Video };
	if (video) data.video = video;
	const { notice } = stopResult;
	const ending =
		stopResult.isError || sections.length === 0
			? [textOf(stopResult.content)]
			: [...(video ? [videoLine(video)] : []), ...(typeof notice === "string" ? [notice] : []), ...stopResult.content.flatMap((block) => (block.type === "text" && isErrorLine(block.text) ? [block.text] : []))];
	if (hint && !hintIn(stopResult.content)) ending.push(hint);
	return {
		content: [{ type: "text", text: [...sections, ...launchNotes({ noVariables, ready, files }), ...ending].join("\n\n") }, ...pictures],
		...(format === "json" && !hadError ? { structuredContent: ending.length > 0 ? { ...data, notes: ending } : data } : {}),
		...(hadError ? { isError: true } : {}),
		...(notice !== undefined && { notice }),
	};
}
