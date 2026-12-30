import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * Served by this process, not by a plugin, so it's there even when no place is connected. It's
 * the first thing to call when tools are listed but every call says the place isn't connected.
 */
export const STATUS_TOOL: Tool = {
	name: "tart_status",
	description:
		"Lists the Studio windows connected to Tart, with their playtests and the file Tart opened each from, or what to do when there is none.",
	inputSchema: { type: "object", properties: {} },
	annotations: { title: "Tart status", readOnlyHint: true },
};

export const DEFINE_TOOL: Tool = {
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

export const LIBS_TOOL: Tool = {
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

export const OPEN_TOOL: Tool = {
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

export const CLOSE_TOOL: Tool = {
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

export const SAVE_TOOL: Tool = {
	name: "save",
	description:
		"Saves the open place to the local .rbxl or .rbxlx file it was opened from, as Ctrl+S does. Not during a playtest, and not for a place on Roblox, a project's build or a place that has no file yet. " +
		"It writes the user's file, so do it only when they want it saved. In `execute`: `tart.save()`, or `tart.place(handle).save()` to pick the window.",
	inputSchema: { type: "object", properties: { place: { type: "string", description: "The window's handle." } }, required: ["place"] },
	annotations: { title: "Save the place to its file", idempotentHint: true },
};

export const SYNC_TOOL: Tool = {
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

export const PUBLISH_TOOL: Tool = {
	name: "publish",
	description:
		"Publishes a Rojo project to a place on Roblox with `rojo upload`, live for its players. It sends what the project's files build, not what is open in Studio, and replaces the whole place with it. " +
		"Do it only when the user asked for it. Needs an Open Cloud key that may publish the game, and asks the user for one in a window when none is saved. In `execute`: `tart.publish({placeId: 123, live: true})`.",
	inputSchema: {
		type: "object",
		properties: {
			project: { type: "string", description: "A .project.json or its folder. Left out, the project of the folder the agent was started in." },
			placeId: { type: "number", description: "The place to replace. Left out, the project file's own placeId." },
			universeId: { type: "number", description: "Its game's id, game.GameId, which Rojo before 7.8 needs. Left out, the project file's gameId." },
			live: { type: "boolean", description: "Has to be true. Without it nothing is sent, and the answer says what would be replaced." },
		},
	},
	annotations: { title: "Publish a Rojo project to Roblox", destructiveHint: true, openWorldHint: true },
};

export const KEY_TOOL: Tool = {
	name: "key",
	description:
		"Opens a window on the user's screen that asks for their Roblox Open Cloud key, and waits for them. Uploads and `publish` need it. One key, saved encrypted, serves every project. The key never comes back to you, so don't ask for it in the chat. " +
		"`publish` opens the window by itself when there is no key. Call this for a first upload, or to replace a key that Roblox refuses. In `execute`: `tart.key()`.",
	inputSchema: { type: "object", properties: {} },
	annotations: { title: "Ask the user for a Roblox key", openWorldHint: true },
};

/** In the order they are listed. */
export const serverTools: readonly Tool[] = [STATUS_TOOL, DEFINE_TOOL, LIBS_TOOL, OPEN_TOOL, CLOSE_TOOL, SAVE_TOOL, SYNC_TOOL, PUBLISH_TOOL, KEY_TOOL];
/** Served by the Tart server itself, so they are listed even while no Studio is connected. */
export const SERVER_TOOLS: ReadonlySet<string> = new Set(serverTools.map(({ name }) => name));
