import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** The words of a reply, without its pictures. */
export function textOf(content: readonly { type: string; text?: unknown }[]): string {
	return content.flatMap((block) => (block.type === "text" ? String(block.text) : [])).join("\n");
}

export function textResult(text: string): CallToolResult {
	return { content: [{ type: "text", text }] };
}

export function errorResult(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

export function dataResult(data: Record<string, unknown>): CallToolResult {
	return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

/** What it throws is the reply too. */
export async function orError(work: () => CallToolResult | Promise<CallToolResult>): Promise<CallToolResult> {
	try {
		return await work();
	} catch (err) {
		return errorResult((err as Error).message);
	}
}

/** Ends a long read, for `ifRevision`. */
export const withRevision = (text: string, revision: string): string => `${text}\n[revision ${revision}]`;
export const withoutRevision = (text: string): string => text.replace(/\n\[revision [\w-]+\]$/, "");

/**
 * What run_luau says about its Luau, without what every one that worked has; undefined when it says more. The sandbox
 * runs a copy of its source, so it may use nothing from outside. No label is one of render.ts, which quotes a string that has those.
 */
export function snippetWords(data: Record<string, unknown>, stringify: (value: unknown) => string): string | undefined {
	const { ok, value, logs, note, truncated, ...rest } = data;
	if (ok !== true || !Array.isArray(logs) || Object.keys(rest).length > 0) return undefined;
	const said = [value === undefined ? "nil" : typeof value === "string" ? value : stringify(value)];
	if (note !== undefined) said.push("note: " + String(note));
	if (logs.length > 0) said.push("printed" + (truncated === true ? " (clipped)" : "") + ":", ...logs.map(String));
	return said.join("\n");
}
