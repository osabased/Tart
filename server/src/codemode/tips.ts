import { snippetsIn } from "../luau-files.js";

/** One call of a chat's, in the order they were made. */
export interface Step {
	tool: string;
	args: Record<string, unknown>;
	startedAt: number;
	/** Absent when it failed. */
	endedAt?: number;
	/** The windows that were open, for a call that `listsWindows`. */
	windows?: readonly string[];
}

interface Tip {
	/** The tool it sends the agent to. */
	tool: string;
	says: string;
	/** A tip that doesn't fit costs more than one that is missed, so each of these leaves out whatever could mean something else. */
	fits: (steps: readonly Step[]) => boolean;
}

const LOAD_WAIT_MS = { least: 1_000, most: 10_000 };

const LUAU_TEXT = /--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*|\[(=*)\[[\s\S]*?\]\2\]|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;

/** The Luau that a call ran, or nothing if none of it says `word`. Its strings and comments are left out: they may hold any code. */
function ran({ tool, args }: Step, word: string): string {
	const said = tool === "define" ? [] : snippetsIn(args).filter((snippet) => snippet.includes(word));
	return said.map((snippet) => snippet.replace(LUAU_TEXT, (text) => (text.startsWith("--") ? " " : '""'))).join("\n");
}

const inEdit = ({ tool, args }: Step) => tool === "run_luau" && (args.context === undefined || args.context === "plugin");
const startsTest = ({ tool, args }: Step) => tool === "run_timeline" || (tool === "playtest" && (args.action === "start" || args.action === "run"));
const writesSource = (step: Step) => inEdit(step) && /\.Source\s*=(?!=)/.test(ran(step, ".Source"));

const LISTS_ALL = /\bgame\s*:\s*GetDescendants\s*\(/;

const TIMED_WAIT = (() => {
	const late = String.raw`os\.clock\(\)\s*-\s*\w+\s*>=?\s*[\d.]+`;
	const condition = String.raw`(?:(?!\b(?:return|local|end|repeat|until|task|os)\b)[^;\n]){1,300}?`;
	return new RegExp(String.raw`^repeat\s+task\.wait\([\d.]*\)\s+until\s+(?:${late}\s+or\b|${condition}\bor\s+${late})`);
})();
const HARMLESS_CALL = /\b(?:require|GetService|FindFirstChild|WaitForChild|GetPlayers|GetAttribute|clock)\s*\(/g;

/** Whether a snippet begins by waiting for something, with a limit. After any other statement, waitUntil would wait too early. */
function beginsWaiting(luau: string): boolean {
	const start = luau.search(/\brepeat\b/);
	if (start < 0 || !TIMED_WAIT.test(luau.slice(start))) return false;
	const [before, ...locals] = luau.slice(0, start).split(/\blocal\b/);
	return before!.trim() === "" && locals.every((one) => /^[^=]+=[^=]+$/.test(one) && !/\w\s*\(/.test(one.replace(HARMLESS_CALL, "")));
}

export const listsWindows = (tool: string): boolean => tool === "tart_places" || tool === "tart_status";

const TIPS: readonly Tip[] = [
	{
		tool: "get_logs",
		says: 'tart.get_logs({context: "server"}) reads that output, with `match`, `severity` and `sinceSeconds` to narrow it, and playtest\'s run takes `logs: true`. LogService isn\'t needed.',
		fits: (steps) => steps.some((step) => /:\s*GetLogHistory\s*\(/.test(ran(step, "GetLogHistory")) || /\.MessageOut\s*:\s*(?:Connect|Once|Wait)\b/.test(ran(step, "MessageOut"))),
	},
	{
		tool: "playtest",
		says: "playtest's `scripts: [{script, edits: [{old, new}]}]` changes a script for one test only, so there is nothing to put back.",
		// Without the second write it may be an edit to keep.
		fits: (steps) => {
			const first = steps.findIndex(writesSource);
			const test = first < 0 ? -1 : steps.findIndex((step, at) => at > first && startsTest(step));
			return test > 0 && steps.slice(test).some(writesSource);
		},
	},
	{
		tool: "run_luau",
		says: 'in Luau, `for _, it in Find() do` goes through the place only, and Find("Part") through its parts. game:GetDescendants() is mostly Studio\'s own UI, plugins and styles.',
		fits: (steps) => steps.some((step) => step.tool === "run_luau" && LISTS_ALL.test(ran(step, "GetDescendants"))),
	},
	{
		tool: "open",
		says: 'tart.open("build/test.rbxl") opens a place file and returns its window once it is connected, so there is nothing to poll.',
		fits: (steps) =>
			steps.some((step, at) => {
				const last = steps[at - 1];
				const before = last?.tool === step.tool ? last.windows : undefined;
				return before !== undefined && (step.windows?.some((window) => !before.includes(window)) ?? false);
			}),
	},
	{
		tool: "playtest",
		says: 'playtest\'s start had already waited until the game could be played. If yours needs longer, let .tart/ready.client.luau say when, and start waits for that: tart.help("ready").',
		fits: (steps) =>
			steps.some(({ tool, args, endedAt }, at) => {
				const next = steps[at + 1];
				if (tool !== "playtest" || args.action !== "start" || args.ready === false || endedAt === undefined || !next) return false;
				const waited = next.startedAt - endedAt;
				return waited >= LOAD_WAIT_MS.least && waited <= LOAD_WAIT_MS.most;
			}),
	},
	{
		tool: "run_luau",
		says: "run_luau's `waitUntil` holds the code until its Luau returns true, and says so if that never comes, where a loop with a limit just goes on.",
		fits: (steps) => steps.some((step) => step.tool === "run_luau" && step.args.waitUntil === undefined && beginsWaiting(ran(step, "repeat"))),
	},
];

/** Names the built-in to an agent whose calls worked but went around it. One of these serves one chat: it says each tip once. */
export class Tips {
	private readonly left: Set<Tip>;
	private askedSetup = false;

	/** `setup` says what the chat's game still lacks. It comes before any other. */
	constructor(disabled: ReadonlySet<string>, private readonly setup: () => string | undefined = () => undefined) {
		this.left = new Set(TIPS.filter(({ tool }) => !disabled.has(tool)));
	}

	/** At most one line, so the others wait until they fit again. */
	next(steps: readonly Step[]): string | undefined {
		if (!this.askedSetup) {
			this.askedSetup = true;
			const says = this.setup();
			if (says) return `tip: ${says}`;
		}
		for (const tip of this.left) {
			if (!tip.fits(steps)) continue;
			this.left.delete(tip);
			return `tip: ${tip.says}`;
		}
		return undefined;
	}
}
