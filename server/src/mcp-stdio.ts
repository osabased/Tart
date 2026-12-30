import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ProgressUpdate } from "./bridge/session.js";
import { codeModeService } from "./codemode/service.js";
import { config, log } from "./config.js";
import { RequestLimits } from "./limits.js";
import { capDirectResult, classicTools, enhancedService, helperHint, listsQuery, queryMode, type ToolService } from "./mcp.js";
import { StdinMessages } from "./stdin-messages.js";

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

const CODE_MODE_INSTRUCTIONS =
	"Tart reads, edits, playtests and captures the open Roblox Studio place, all through its one `execute` tool.";

const HYBRID_MODE_INSTRUCTIONS =
	"Tart reads, edits, playtests and captures the open Roblox Studio place. Use `query`, `run_luau` or `playtest` for a single step, and `execute` for anything longer.";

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
