import type { Printed } from "./render.js";

/** One script for the sandbox's thread. */
export interface Script {
	code: string;
	/** Raw Luau source (string or map of name -> source) exposed as frozen `globalThis.luau`. */
	luau?: string | Record<string, string>;
	/** What `luau` is to a script that was sent without one, which is told once it is looked at. */
	lent?: string | Record<string, string>;
	/** How many characters its value may print as. */
	limit: number;
	/** What a place can do, joined with commas. */
	tools: string;
	state: SharedArrayBuffer;
}

export interface ToolCall {
	id: number;
	name: string;
	argsJson: string;
	/** What `tart.place()` was given. */
	place: string;
	/** Made in a `finally`, which outlives the end of the script's time. */
	cleaning: boolean;
}

/** What a call gave, as text. Only the script that asked parses it, since cloning objects between threads costs far more than copying text. */
export interface Reply {
	/** Plain data, a reply as an object, one whose `data` is run_luau's own {ok, value, logs}, or an error's message. */
	kind: "" | "reply" | "snippet" | "error";
	json: string;
	/** The reply's fields, joined with commas. */
	names?: string;
	/** What was said along with the data, unless that only repeats it. */
	text?: string;
}

export interface Outcome {
	error?: string;
	/** The script was stopped where it was, so a `finally` may not have run. */
	cut: boolean;
	/** Absent when the script failed, or ended without a `return`. */
	returned?: { packed: string; replies: Map<number, Reply>; printed: Printed };
	/** Indices of the images the returned value holds. */
	images: number[];
}

export type ToSandbox = { run: Script } | { answer: Reply; to: number } | { ended: true };
export type FromSandbox = { loaded: true } | { call: ToolCall } | { log: string } | { usesLent: true } | { done: Outcome };

const REASON_BYTES = 512;

/**
 * What both threads must know while the script computes, when neither a message nor a timer gets through to it:
 * whether its time is over, whether it still moves, and what it logged that wasn't kept.
 */
export class RunState {
	private readonly times: Float64Array;
	private readonly flags: Int32Array;
	private readonly text: Uint8Array;
	private beats = 0;

	constructor(readonly buffer = new SharedArrayBuffer(40 + REASON_BYTES)) {
		this.times = new Float64Array(buffer, 0, 4);
		this.flags = new Int32Array(buffer, 32, 2);
		this.text = new Uint8Array(buffer, 40);
	}

	end(reason: string): void {
		const bytes = Buffer.from(reason).subarray(0, REASON_BYTES);
		this.text.set(bytes);
		this.times[0] = Date.now();
		Atomics.store(this.flags, 0, bytes.length);
	}

	get ended(): boolean {
		return Atomics.load(this.flags, 0) > 0;
	}

	get reason(): string {
		return Buffer.from(this.text.slice(0, Atomics.load(this.flags, 0))).toString();
	}

	/** How long its time has been over. Zero while it isn't. */
	get overrunMs(): number {
		return this.ended ? Date.now() - this.times[0]! : 0;
	}

	/** The script starts to compute. */
	enter(): void {
		this.times[1] = Date.now();
		this.beat();
	}

	/** It got somewhere since the last beat. */
	beat(): void {
		Atomics.store(this.flags, 1, (this.beats = (this.beats % 0x7fff_ffff) + 1));
	}

	/** The script waits for something. */
	rest(): void {
		Atomics.store(this.flags, 1, 0);
	}

	/** Differs from one look to the next while the script moves. Zero while it waits. */
	get pulse(): number {
		return Atomics.load(this.flags, 1);
	}

	/** How long it has computed without waiting for anything. */
	get stretchMs(): number {
		return this.pulse === 0 ? 0 : Date.now() - this.times[1]!;
	}

	dropLog(chars: number): void {
		this.times[2]! += 1;
		this.times[3]! += chars;
	}

	get droppedLogs(): { calls: number; chars: number } {
		return { calls: this.times[2]!, chars: this.times[3]! };
	}
}
