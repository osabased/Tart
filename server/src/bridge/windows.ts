import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { config } from "../config.js";

/** A connected Studio window as callers name it. */
export interface OpenWindow {
	/** Belongs to the session: other windows opening or closing never change it, and it works everywhere a place is asked for. */
	handle: string;
	name: string;
	placeId: string;
	/** What this window's tools start with in the listing, which does depend on how many are open. */
	prefix: string;
}

/** A window whose connection just dropped, and when its plugin will have retried by. */
export interface ReturningWindow extends OpenWindow {
	until: number;
}

export interface Windows {
	open: OpenWindow[];
	returning: ReturningWindow[];
	/** Until then a bridge that has just started may not have heard from every window yet. */
	settlesAt: number;
}

const CONNECTS = "press Connect in the Tart panel (Plugins tab)";
/** What to do when no place is connected, wherever that shows. */
export const NO_PLACE =
	process.platform === "win32" && !config.disabledTools.has("open")
		? `No Roblox Studio place is connected. Open one yourself with tart.open(file), a .rbxl or a Rojo project. Only for a window the user has open already, ask them to ${CONNECTS}.`
		: `No Roblox Studio place is connected. Ask the user to open the place in Studio and ${CONNECTS}.`;

const MAX_NAME = 24;
const TAG = 4;
const WINDOWS_KEY = "tart/windows";

export function sanitizeName(placeName: string): string {
	const cleaned = placeName.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_/, "").slice(0, MAX_NAME).replace(/_$/, "");
	return cleaned || "place";
}

/** The end of the session id is what the panel shows; it grows only if another window already has the same handle. */
export function handleFor(placeName: string, sessionId: string, isTaken: (handle: string) => boolean): string {
	const id = sessionId.replace(/[^A-Za-z0-9]/g, "");
	for (let length = TAG; ; length += TAG) {
		const handle = `${sanitizeName(placeName)}_${id.slice(-length)}`;
		if (length >= id.length || !isTaken(handle)) return handle;
	}
}

/** A tool of one window: `<handle>__<tool>`, or `<prefix>__<tool>` in a listing of several windows. */
export const joinToolName = (prefix: string, base: string): string => (prefix ? `${prefix}__${base}` : base);

export function splitToolName(name: string): { prefix: string; base: string } {
	const at = name.indexOf("__");
	return at > 0 ? { prefix: name.slice(0, at), base: name.slice(at + 2) } : { prefix: "", base: name };
}

/** Every window `asked` could mean. A handle means one; a place's name or id means each window showing it. */
export function findWindows<T extends OpenWindow>(windows: readonly T[], asked: string): T[] {
	const exact = windows.filter((window) => window.handle === asked);
	if (exact.length > 0) return exact;
	return windows.filter((window) => [window.name, sanitizeName(window.name), window.placeId].includes(asked) || (window.prefix !== "" && window.prefix === asked));
}

/** The windows travel with the tool list, so a caller always has both from the same moment and never asks twice. */
export function withWindows(tool: Tool, windows: Windows): Tool {
	return { ...tool, _meta: { ...tool._meta, [WINDOWS_KEY]: windows } };
}

export function windowsIn(tools: readonly Tool[]): Windows | undefined {
	const carrier = tools.find((tool) => tool._meta?.[WINDOWS_KEY] !== undefined);
	return carrier?._meta?.[WINDOWS_KEY] as Windows | undefined;
}

/** For a client that lists tools itself: its copy of the list has to keep the same bytes. */
export function withoutWindows(tools: readonly Tool[]): Tool[] {
	return tools.map((tool) => {
		if (tool._meta?.[WINDOWS_KEY] === undefined) return tool;
		const { [WINDOWS_KEY]: _windows, ...meta } = tool._meta;
		const { _meta, ...rest } = tool;
		return Object.keys(meta).length > 0 ? { ...rest, _meta: meta } : rest;
	});
}
