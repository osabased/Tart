import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { guideNames, readGuide } from "../guides.js";
import { pluginTools } from "./plugin-tools.js";

type JsonSchema = Record<string, unknown>;

/** Accepted everywhere but left out of signatures: they matter to retries, not to writing a call. */
const HIDDEN_PARAMS = new Set(["retryKey", "ifRevision"]);
const MAX_ENUM_INLINE = 10;
const MAX_TOOL_SUMMARY = 240;
const MAX_PARAM_SUMMARY = 110;
const SHORT_HELP_MAX_CHARS = 1_850;

export interface Catalog {
	/** Every live tool by the name the server resolves: bare, or `Place__tool` with two or more places open. */
	byName: ReadonlyMap<string, Tool>;
	/** One entry per tool, whatever place it came from, in name order. */
	baseTools: readonly Tool[];
}

export function baseNameOf(toolName: string): string {
	const separator = toolName.indexOf("__");
	return separator > 0 ? toolName.slice(separator + 2) : toolName;
}

/** Splits place-prefixed names (`PlaceA__run_luau`) into deduplicated base tools. */
export function parseCatalog(tools: readonly Tool[]): Catalog {
	const baseByName = new Map<string, Tool>();
	for (const tool of tools) {
		const name = baseNameOf(tool.name);
		if (!baseByName.has(name)) baseByName.set(name, name === tool.name ? tool : { ...tool, name });
	}
	return {
		byName: new Map(tools.map((tool) => [tool.name, tool])),
		baseTools: [...baseByName.values()].sort((a, b) => a.name.localeCompare(b.name)),
	};
}

function propertiesOf(tool: Tool): [string, JsonSchema][] {
	const properties = Object.entries((tool.inputSchema?.properties ?? {}) as Record<string, JsonSchema>);
	const required = requiredOf(tool);
	const visible = properties.filter(([key]) => !HIDDEN_PARAMS.has(key));
	return visible.sort(([a], [b]) => Number(required.has(b)) - Number(required.has(a)));
}

function requiredOf(tool: Tool): ReadonlySet<string> {
	return new Set(Array.isArray(tool.inputSchema?.required) ? (tool.inputSchema.required as string[]) : []);
}

/** The parts of a type its name doesn't give away: choices, lists and objects. */
function typeHint(schema: JsonSchema): string {
	if (Array.isArray(schema.enum) && schema.enum.length <= MAX_ENUM_INLINE) {
		// Every session loads these as JSON, where a double quote takes two characters.
		return schema.enum.map((choice) => (typeof choice === "string" ? `'${choice}'` : JSON.stringify(choice))).join("|");
	}
	if (schema.type === "object" && schema.properties) {
		const required = new Set(schema.required as string[] | undefined);
		const keys = Object.keys(schema.properties);
		return `{${[...keys.filter((key) => required.has(key)), ...keys.filter((key) => !required.has(key)).map((key) => `${key}?`)].join(",")}}`;
	}
	if (schema.type === "array") {
		const item = typeHint((schema.items ?? {}) as JsonSchema) || String((schema.items as JsonSchema)?.type ?? "any");
		return item.includes("|") ? `(${item})[]` : `${item}[]`;
	}
	return schema.type === "object" ? "object" : "";
}

/** `get_tree({root?,roots?:string[],depth?})`: enough to write a correct call, cheap enough to put in an error. */
export function signatureOf(tool: Tool, omit: readonly string[] = []): string {
	const required = requiredOf(tool);
	const params = propertiesOf(tool)
		.filter(([key]) => !omit.includes(key))
		.map(([key, schema]) => {
			const hint = typeHint(schema);
			return `${key}${required.has(key) ? "" : "?"}${hint ? `:${hint}` : ""}`;
		});
	return `${tool.name}(${params.length > 0 ? `{${params.join(",")}}` : ""})`;
}

/** Tools worth a full signature up front, with what a call returns. Everything else is a name and `help`. */
const CORE: { name: string; note: string; omit?: string[] }[] = [
	{
		name: "run_luau",
		omit: ["format"],
		note: 'data:{ok,value,logs}. Its changes are one undo step. On tart in Luau: Find(class) (the place only: game:GetDescendants() adds Studio\'s own) Rows(list,{\'Name\',\'path\'}) input.Click(gui) input.Hold(\'W\',seconds?) input.WalkTo(part|Vector3) input.LookAt(part) input.Use(prompt) (real keys and mouse; more: help(\'input\')) Screen() Make(class,props,parent) Edit(script,{{old,new}}) (stays; returns changed lines) state lib Shot(label?) Film(seconds,count?). Screen() gives what the player sees as text: words, buttons, prompts, changes. Shot and Film give images; Film doesn\'t wait',
	},
	{ name: "query", note: "reads without Luau. data:{total,rows|counts}" },
	{ name: "search_scripts", omit: ["pattern", "root", "contextLines", "maxResults", "drift"], note: "read scripts: whole if few or named, else matching lines and sizes" },
	{ name: "playtest", omit: ["variables", "lag", "device", "format", "ready", "timeoutSeconds"], note: "run: start, server, then client, then check (server) Luau, logs, stop. scripts: for that test only. data:{server:{value,logs},client,check}" },
	{ name: "capture_view", omit: ["devices"], note: "client default: player view" },
];

/** What `help` tells of and the text every session starts with leaves out. */
export const omittedFrom = (tool: string): readonly string[] => CORE.find(({ name }) => name === tool)?.omit ?? [];

/** The API as the agent first sees it. Built from the snapshot, so it is the same text in every session. */
export function buildDeclaration(isHidden: (tool: string) => boolean): string {
	const byName = new Map(pluginTools.map((tool) => [tool.name, tool]));
	const lines = CORE.flatMap(({ name, note, omit }) => {
		const tool = byName.get(name);
		return tool && !isHidden(name) ? [`${signatureOf(tool, omit)} // ${note}`] : [];
	});
	const others = pluginTools
		.map((tool) => tool.name)
		.filter((name) => !isHidden(name) && !CORE.some((core) => core.name === name));

	return [
		"Await every tart.* call: it gives {text,data?,images?} and throws on failure. Return a reply itself to see its text and images.",
		...lines,
		...(isHidden("define") ? [] : ["define({name,source}) // keep a Luau module as tart.lib.<name>; libs() lists them"]),
		"place(name).<tool>() // in another window; places() lists them",
		...(isHidden("open") ? [] : ["open(file) // a .rbxl or Rojo project in a new window, where tart.* goes; close() when done"]),
		...(isHidden("sync") ? [] : ["sync() // serve this Rojo/Rogen project into the open window"]),
		"out(id,{offset?,limit?,grep?}) // rest of a clipped reply",
		"status()",
		`help(name) // a tool's arguments: ${others.join(", ")}${isHidden("roblox") ? "" : ", roblox (Roblox's own: save_place, assets, video)"}`,
	].join("\n");
}

export function summarize(text: unknown, maxChars: number): string {
	if (typeof text !== "string") return "";
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxChars) return clean;
	const lastStop = Math.max(clean.lastIndexOf(". ", maxChars), clean.slice(0, maxChars).endsWith(".") ? maxChars - 1 : -1);
	if (lastStop > 0) return clean.slice(0, lastStop + 1);
	return `${clean.slice(0, clean.lastIndexOf(" ", maxChars - 1))}…`;
}

function describeTool(tool: Tool, isAllAsked: boolean): string {
	const all = toolText(tool, true);
	// Whoever reads the short one tends to ask for the rest too, and a second call costs more than this.
	return isAllAsked || all.length <= SHORT_HELP_MAX_CHARS ? all : toolText(tool, false);
}

function toolText(tool: Tool, full: boolean): string {
	const required = requiredOf(tool);
	const example = (tool as Tool & { example?: string }).example;
	const lines = [`tart.${signatureOf(tool)}`];
	const about = full ? tool.description : summarize(tool.description, MAX_TOOL_SUMMARY);
	if (about) lines.push(about);
	for (const [key, schema] of propertiesOf(tool)) {
		const about = full ? schema.description : summarize(schema.description, MAX_PARAM_SUMMARY);
		const preset = schema.default === undefined ? "" : ` (default ${JSON.stringify(schema.default)})`;
		if (about || preset) lines.push(`- ${key}${required.has(key) ? "" : "?"}: ${about ?? ""}${preset}`);
	}
	if (example) lines.push(`Example: ${example}`);
	const text = lines.join("\n");
	if (full) return text;

	const more = `tart.help("${tool.name}",{full:true})`;
	if (text.length > SHORT_HELP_MAX_CHARS) return `${text.slice(0, SHORT_HELP_MAX_CHARS)}…\n(rest: ${more})`;
	return text.includes("…") || about !== tool.description?.replace(/\s+/g, " ").trim() ? `${text}\n(more: ${more})` : text;
}

/** Rules only a builder needs, so only a builder pays for them. */
export const BUILD_GUIDE = `Building in Studio
- Match what was asked first, then add detail.
- Parts for big structure. Smooth meshes with real outlines for small or natural shapes, never stacked or stepped primitives.
- One part where one works, and no gaps at joints.
- Before a whole scene, list what will be parts and what will be meshes, and ask once whether EditableMesh (uploaded through AssetService) is ok. Use parts if the answer is no or doesn't come. Never install mesh tools.
- Build one model per call with tart.Make(class, props, parent), and keep repeated helpers with tart.define.
- When done, return tart.Scene.Lint(root) and fix what it lists (skipped means unchecked), then look at it with tart.capture_view({target}).`;

/** For whoever has the Luau on disk already, and would otherwise type it out again. */
const FILES_GUIDE = `Luau from a file
- "@path/to/file.luau" works wherever Luau goes: execute's luau (alone or as {name: "@path"}), run_luau's code, playtest's server and client, a timeline event's code, define's source, a source in playtest's scripts.
- Only .luau and .lua files under the folder the agent was started in. The path is relative to that folder, and the file is read anew each time.
- Errors name the file and its own lines. \`edits\` after it changes the copy that was sent, not the file.`;

/** For a game that needs more than having loaded before it can be tested. */
const READY_GUIDE = `When a playtest is ready
- Whatever starts a playtest answers once both sides have loaded and stopped building. ready: false answers as soon as they are connected.
- For more than that, such as a menu that is up or a round that has begun, write .tart/ready.server.luau or .tart/ready.client.luau in the folder the agent was started in. It decides for its side, for every playtest from then on.
- Each is a read-only Luau body, run again and again in that side's DataModel for up to 30 s. It returns true when its side can be played, or false and why not, which the error then says.
- Example, .tart/ready.client.luau:
local menu = game.Players.LocalPlayer.PlayerGui:FindFirstChild("Menu")
return menu ~= nil and menu.Enabled, "the menu isn't up"
- For one call only, run_luau and playtest's action "run" take waitUntil.`;

/** Everything a player can do, for whoever knows only the few methods named up front. */
const INPUT_GUIDE = `A player's keys, mouse and fingers
- tart.input, or plain input, in Luau with context client: run_luau, playtest's client and a timeline's client events. It goes the way a real press does, so keybinds, buttons and the default movement all see it.
- input.Tap("E"), input.Hold("W", 1.5) for that long, input.Hold("W") until input.Release("W"), input.Type("hello")
- input.Click(button, "right"), input.Move(gui), input.Drag(from, to, 0.5), input.Scroll(list, -3)
- input.Touch(button, 1). The number is seconds, 0.2 for a stroke when left out.
- To rub or trace, a path: input.Drag({100, 500, 300, 500, 300, 700}, 1), and the same for Touch. The game gets every corner, in a frame of its own, so many corners take longer in a window that draws slowly.
- Name a GuiObject, or x, y (or a Vector2) from the corner of the full screen. One that is only just coming up is waited for.
- Each returns once the game has seen it, and fails with the reason if it can't be done. What is still held is let go as the code ends.

Playing the game
- input.WalkTo(part): walks there with the movement keys, round what is in the way. Takes a part, model, prompt, player, Vector3, or the words on a prompt; a second argument is how close, in studs. It moves in no other way, so where it gets stuck a player would, and the error says where and on what.
- input.LookAt(part): turns the view with the mouse. input.Turn(x, y) turns it by so many pixels of the mouse.
- input.Use(prompt): goes in range of a ProximityPrompt, faces it, holds its key as long as it takes, and returns once it triggered. input.Use("Open") finds the nearest prompt that says so. It takes a ClickDetector too, or a part or model that has one of either.
- input.Click("Buy") clicks the button on screen that says so. For a TextBox, all of its words or its name: input.Click("Enter code") input.Type("hello")
- Screen(): what the player sees now, as text. [Buy] can be clicked, "hold E 0.5s" is a prompt that is shown, + marks what is new or changed since the last Screen(), gone: what went. Screen(4000) allows more than 1500 characters. It can't read pictures, nor Roblox's own chat and leaderboard: use Shot() for how things look.
- Act, then read, in one call: input.Use("Open") task.wait(0.5) return Screen()
- A long way needs more than run_luau's 10 seconds: pass timeoutSeconds, up to 60.
- By hand, hold a movement key: Humanoid:Move is undone by the default controls each frame.`;

const TOPICS: Readonly<Record<string, string>> = { build: BUILD_GUIDE, building: BUILD_GUIDE, file: FILES_GUIDE, files: FILES_GUIDE, ready: READY_GUIDE, input: INPUT_GUIDE };

/** On-demand documentation behind `tart.help`: a tool's name, a topic, or words to look for. */
export function searchCatalog(tools: readonly Tool[], asked = "", full = false): string {
	const name = asked.trim().replace(/^tart\./, "").replace(/^tart_/, "").replace(/\(.*$/, "");
	const topic = TOPICS[name.toLowerCase()] ?? readGuide(asked.trim());
	if (topic) return topic;

	const exact = tools.find((tool) => tool.name === name);
	if (exact) return describeTool(exact, full);
	if (name.length === 0) {
		return [...tools.map((tool) => `${tool.name}: ${summarize(tool.description, MAX_PARAM_SUMMARY)}`), "build: rules for building scenes and models", "files: running Luau from a file as \"@path\"", "ready: when a playtest answers, and how a project says so itself", `guides for whole jobs: ${guideNames().join(", ")}`].join("\n");
	}

	const terms = asked.toLowerCase().split(/\s+/).filter(Boolean);
	const matches = tools.filter((tool) => {
		const text = `${tool.name} ${tool.description ?? ""} ${JSON.stringify(tool.inputSchema ?? {})}`.toLowerCase();
		return terms.every((term) => text.includes(term));
	});
	if (matches.length === 0) return `No tool matches "${asked}". Tools: ${tools.map((tool) => tool.name).join(", ")}. Guides: ${guideNames().join(", ")}`;
	if (matches.length === 1) return describeTool(matches[0]!, full);
	return matches.map((tool) => `${signatureOf(tool)}\n  ${summarize(tool.description, MAX_PARAM_SUMMARY)}`).join("\n");
}

const MAX_SHOWN_VALUE = 60;
/** How far to go or how much to show, where the reply itself says that there is more. */
const MAY_PASS_ITS_LIMIT = new Set(["timeoutSeconds", "count", "depth", "maxNodes", "maxResults"]);

function isOfType(type: unknown, value: unknown): boolean {
	switch (type) {
		case "integer":
			return Number.isInteger(value);
		case "array":
			return Array.isArray(value);
		case "object":
			return typeof value === "object" && !Array.isArray(value);
		case "string":
		case "number":
		case "boolean":
			return typeof value === type;
		default:
			return true;
	}
}

/** What is wrong with a call, before it reaches Studio. A tool ignores a name or a kind of value it doesn't know, so a slip there reads as a wrong answer. */
export function findArgumentProblem(tool: Tool, args: Record<string, unknown>): string | undefined {
	const properties = tool.inputSchema?.properties as Record<string, JsonSchema> | undefined;
	if (!properties) return undefined;

	for (const [key, value] of Object.entries(args)) {
		const schema = properties[key];
		if (!schema) return `has no "${key}"`;
		if (value === null || value === undefined) continue;
		if (!isOfType(schema.type, value)) return `can't take ${key}: ${JSON.stringify(value).slice(0, MAX_SHOWN_VALUE)}, which isn't ${/^[aio]/.test(schema.type as string) ? "an" : "a"} ${schema.type as string}`;
		const { minimum = -Infinity, maximum = Infinity } = schema as { minimum?: number; maximum?: number };
		if (typeof value === "number" && !(value >= minimum && value <= maximum) && !MAY_PASS_ITS_LIMIT.has(key)) {
			return `can't take ${key}: ${value}, which ${value < minimum ? `is under ${minimum}` : `is over ${maximum}`}`;
		}
		if (key === "context" || !Array.isArray(schema.enum)) continue;
		if (!schema.enum.includes(value)) return `can't take ${key}: ${JSON.stringify(value)}`;
	}
	const missing = [...requiredOf(tool)].filter((key) => args[key] === undefined || args[key] === null);
	return missing.length > 0 ? `needs ${missing.map((key) => `"${key}"`).join(" and ")}` : undefined;
}
