import { randomBytes } from "node:crypto";
import { runInNewContext } from "node:vm";

/** Not in what an agent is told: asked beforehand how much it wants, one asks for the most, and pays for that on every later turn. */
export const DEFAULT_MAX_RETURN_CHARS = 12_000;
/** Claude Code moves a result over 50,000 characters into a file. The rest is room for console lines, markers and notices. */
export const MAX_ALLOWED_RETURN_CHARS = 44_000;
/** What is shown of a reply over its cap. Shown much more, agents still asked again for less, and never read on. */
const OVERVIEW_CHARS = 2_500;
const DEFAULT_MAX_SPILLS = 20;
const MAX_HELD_CHARS = 32_000_000;
/** Below the default cap, so a page that is returned isn't clipped again. */
export const DEFAULT_SLICE_LIMIT = 11_800;
const LONG_LINE = 400;
const MATCH_MARGIN = 120;
const GREP_MS = 1_000;

export interface Clipped {
	text: string;
	/** What `text` holds of the whole, in the whole's own units. Absent when nothing was cut. */
	left?: string;
	/** Something inside was cut too, so `text` isn't how the whole begins. */
	hasGaps?: boolean;
}

export interface ReadSpillOptions {
	offset?: number;
	limit?: number;
	grep?: string;
}

function finite(value: number | undefined): number | undefined {
	return Number.isFinite(value) ? Math.floor(value!) : undefined;
}

function countLines(text: string): number {
	let lines = 1;
	for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lines += 1;
	return lines;
}

/** Where to cut `text` at `at`: one further where that would leave half a character, which not every client can read. */
export const wholeAt = (text: string, at: number): number => (text.codePointAt(at - 1)! > 0xffff ? at + 1 : at);

/** Where to end a cut of `text`: after the last whole line, unless that would waste most of the room. */
function lineEnd(text: string, from: number, to: number): number {
	const newline = text.lastIndexOf("\n", to);
	return newline > from + (to - from) / 2 ? newline : wholeAt(text, to);
}

export const overviewOf = (limit: number): number => Math.min(limit, OVERVIEW_CHARS);

export function clipText(text: string, limit: number): Clipped {
	if (text.length <= limit) return { text };
	const end = lineEnd(text, 0, Math.floor(limit));
	const kept = text.slice(0, end);
	return { text: kept, left: text[end] === "\n" ? `lines 1-${countLines(kept)} of ${countLines(text)}` : `characters 1-${end} of ${text.length}` };
}

/** The lines (or, in a line too long to repeat, the stretches) of `text` that match, each with where it is. */
function grepText(text: string, pattern: string): string[] {
	let matcher: RegExp;
	try {
		matcher = new RegExp(pattern, "gi");
	} catch {
		matcher = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
	}
	const found: string[] = [];
	let lineStart = 0;
	for (const [index, line] of text.split("\n").entries()) {
		let shownTo = -1;
		for (const match of line.matchAll(matcher)) {
			if (line.length <= LONG_LINE) {
				found.push(`${index + 1}: ${line.trimEnd()}`);
				break;
			}
			if (match.index < shownTo) continue;
			const from = wholeAt(line, Math.max(0, match.index - MATCH_MARGIN));
			shownTo = wholeAt(line, match.index + match[0].length + MATCH_MARGIN);
			found.push(`@${lineStart + from}: ${line.slice(from, shownTo)}`);
		}
		lineStart += line.length + 1;
	}
	return found;
}

type Whole = string | (() => string);

/**
 * Holds the last few oversized replies in memory, so a runaway dump never reaches the model whole. One
 * that is still a value is only printed in full if it's asked for. Ids carry a tag of their own store:
 * every Tart process counts from 1, and an old id must miss rather than open somebody else's reply.
 */
export class SpillStore {
	private readonly entries = new Map<string, { whole: Whole; chars: number }>();
	private readonly tag = randomBytes(2).toString("hex");
	private heldChars = 0;
	private counter = 0;

	constructor(private readonly maxEntries: number = DEFAULT_MAX_SPILLS) {}

	/** `chars` is about how much memory it takes, when it isn't text yet. */
	hold(whole: Whole, chars = whole.length): string {
		this.counter += 1;
		const id = `r${this.counter}-${this.tag}`;
		this.entries.set(id, { whole, chars });
		this.heldChars += chars;
		this.evict();
		return id;
	}

	/** What follows a clipped reply. Narrowing comes first because it's what gets an answer; the next page rarely does. */
	marker({ text, left, hasGaps }: Clipped, whole: Whole, chars?: number): string {
		const id = this.hold(whole, chars);
		return `\n…[${left}. Return less, or tart.out("${id}",{grep})${hasGaps ? "" : `; next page {offset:${text.length}}`}]`;
	}

	cap(text: string, maxChars: number = DEFAULT_MAX_RETURN_CHARS): string {
		const limit = Math.max(256, Math.min(maxChars, MAX_ALLOWED_RETURN_CHARS));
		if (text.length <= limit) return text;
		const clipped = clipText(text, overviewOf(limit));
		return clipped.text + this.marker(clipped, text);
	}

	read(id: string, options: ReadSpillOptions = {}): { ok: boolean; text: string } {
		const entry = this.entries.get(id);
		if (entry === undefined) {
			return { ok: false, text: `Reply "${id}" has expired: only the last ${this.maxEntries} are kept, and none outlive their Tart process. Repeat the call that made it, and return less.` };
		}
		if (typeof entry.whole !== "string") entry.whole = entry.whole();
		const full = entry.whole;

		const limit = Math.max(1, Math.min(finite(options.limit) ?? DEFAULT_SLICE_LIMIT, MAX_ALLOWED_RETURN_CHARS));
		// All the rest is given as asked, since a script may work on it. A part is for reading, so it's no more than a reply shows.
		const page = Math.min(limit, DEFAULT_SLICE_LIMIT);
		if (options.grep) {
			const pattern = options.grep;
			let found: string[];
			try {
				// Some patterns take for ever on some text, and nothing but this can stop one.
				found = runInNewContext("grep()", { grep: () => grepText(full, pattern) }, { timeout: GREP_MS }) as string[];
			} catch {
				return { ok: false, text: `grep "${pattern}" was still matching after ${GREP_MS / 1000}s. Use a simpler pattern` };
			}
			if (found.length === 0) return { ok: true, text: `(nothing matched "${options.grep}")` };
			const matching = found.join("\n");
			const { text, left } = clipText(matching, matching.length > limit ? page : limit);
			return { ok: true, text: left === undefined ? text : `${text}\n…[${left} matching. Use a narrower grep]` };
		}

		const offset = wholeAt(full, Math.max(0, Math.min(Math.floor(finite(options.offset) ?? 0), full.length)));
		if (offset + limit >= full.length) return { ok: true, text: full.slice(offset) };
		const end = lineEnd(full, offset, offset + page);
		return { ok: true, text: `${full.slice(offset, end)}\n…[characters ${offset + 1}-${end} of ${full.length}. Try {grep}; next page {offset:${end}}]` };
	}

	private evict(): void {
		for (const [id, { chars }] of this.entries) {
			const overBudget = this.entries.size > this.maxEntries || (this.heldChars > MAX_HELD_CHARS && this.entries.size > 1);
			if (!overBudget) return;
			this.entries.delete(id);
			this.heldChars -= chars;
		}
	}
}

export const defaultSpillStore = new SpillStore();
