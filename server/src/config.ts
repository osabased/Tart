import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_PORT = 8792;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_CODE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CALL_MS = 15 * 60_000;
const DEFAULT_MAX_MESSAGE_MB = 64;

const stateDir = process.env.TART_HOME ?? join(homedir(), ".tart");

function parseNames(raw: string | undefined): ReadonlySet<string> {
	if (!raw) return new Set();
	return new Set(
		raw
			.split(",")
			.map((name) => name.trim())
			.filter(Boolean),
	);
}

export type TartMode = "code" | "hybrid" | "classic";

function parseMode(raw: string | undefined): TartMode {
	if (raw === "classic" || raw === "hybrid") return raw;
	return "code";
}

export const config = {
	host: "127.0.0.1",
	port: Number(process.env.TART_PORT) || DEFAULT_PORT,
	stateDir,
	tokenPath: join(stateDir, "token"),
	manifestPath: join(stateDir, "tools.json"),
	autoDaemon: process.env.TART_NO_DAEMON !== "1",
	callTimeoutMs: Number(process.env.TART_TIMEOUT_MS) || DEFAULT_CALL_TIMEOUT_MS,
	codeTimeoutMs: Number(process.env.TART_CODE_TIMEOUT_MS) || DEFAULT_CODE_TIMEOUT_MS,
	/** No call outlives this, however often it reports progress. */
	maxCallMs: Number(process.env.TART_MAX_CALL_MS) || DEFAULT_MAX_CALL_MS,
	/** "code": 1-tool QuickJS sandbox; "hybrid": execute + direct core tools; "classic": all individual tools. */
	mode: parseMode(process.env.TART_MODE),
	/** Whether a chat that begins in a game's folder has its places synced without asking. */
	autoSync: process.env.TART_AUTO_SYNC !== "0",
	disabledTools: parseNames(process.env.TART_DISABLED_TOOLS),
	/** Tools of Roblox's own server that stay off unless the user names them here: see roblox-tools.ts. */
	robloxTools: parseNames(process.env.TART_ROBLOX_TOOLS),
	/** How long a window that dropped is waited for. Its plugin dials again after 1s, then after 2s more. */
	returnMs: 3_500,
	/** One runaway GetDescendants dump shouldn't be able to wedge the server. */
	maxMessageBytes: (Number(process.env.TART_MAX_MESSAGE_MB) || DEFAULT_MAX_MESSAGE_MB) * 1024 * 1024,
	/** A frame can arrive before its sender has shown a token. Larger messages come in parts. */
	maxFrameBytes: 8 * 1024 * 1024,
	/**
	 * Off by default: a remembered place counts toward the namespacing rule, so listing
	 * closed places renames every tool as soon as the server has seen a second one.
	 */
	listOfflineTools: process.env.TART_LIST_OFFLINE === "1",
};

/** Where Studio keeps what is the user's, on Windows. */
export const robloxFolder = (...names: string[]): string => join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Roblox", ...names);

/** stdout belongs to the MCP stdio transport, so every log line goes to stderr. */
export function log(...parts: unknown[]): void {
	console.error("[tart]", ...parts);
}
