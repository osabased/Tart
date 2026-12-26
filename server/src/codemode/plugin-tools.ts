import { readFileSync } from "node:fs";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { config } from "../config.js";
import { extendPlaytestTool } from "../playtest-run.js";
import type { ToolDefinition } from "../protocol.js";
import { queryTool } from "../query.js";

const SNAPSHOT = new URL("../../plugin-tools.json", import.meta.url);

/** What this server adds to the tools a plugin has. The snapshot and the live list both pass through here, so they can't disagree. */
export function withServerTools(tools: readonly Tool[]): Tool[] {
	return tools.flatMap((tool): Tool[] => {
		if (/(^|__)playtest$/.test(tool.name)) return [extendPlaytestTool(tool)];
		return /(^|__)run_luau$/.test(tool.name) ? [queryTool(tool.name.replace(/run_luau$/, "query")), tool] : [tool];
	});
}

const definitions = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as ToolDefinition[];

/**
 * The tools the plugin in this checkout registers, known before any Studio connects. What an agent
 * loads up front is built from these and never from the live list, so its bytes can't change when a
 * window opens or a playtest starts. Live calls always use the live list.
 */
export const pluginTools: readonly Tool[] = withServerTools(
	definitions
		.filter((definition) => !definition.tags?.internal)
		.map(({ name, description, inputSchema, example }) => ({ name, description, inputSchema, ...(example ? { example } : {}) }) as Tool),
).sort((a, b) => a.name.localeCompare(b.name));

const limits = new Map(definitions.map(({ name, timeoutMs }) => [name, timeoutMs]));
/** These run as run_luau calls. */
const RUNS_LUAU = new Set(["query", "define"]);

/** For a tool of Roblox's own server: some of what it generates takes minutes, without a word in between. */
export const ROBLOX_CALL_MS = 180_000;

/** How long the bridge gives a call to this tool, starting over when it reports progress. */
export function limitOf(tool: string): number {
	if (tool === "roblox") return ROBLOX_CALL_MS;
	return limits.get(RUNS_LUAU.has(tool) ? "run_luau" : tool) ?? config.callTimeoutMs;
}
