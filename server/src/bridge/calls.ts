import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import type { ProgressUpdate, Session } from "./session.js";
import type { CallLimits } from "../limits.js";
import type { ReadyChecks } from "../luau-files.js";
import type { FilesNow } from "./ready.js";
import { TartErrorCode, type ToolResult } from "../protocol.js";

export class TartError extends Error {
	constructor(readonly code: TartErrorCode, message: string) {
		super(message);
	}
}

// A plugin answers on whichever connection is open when it finishes, which may be a later one, or another bridge's.
// So an id names one call for good: no two connections or processes ever hand out the same one.
const PROCESS = randomBytes(4).toString("hex");
let callsMade = 0;

export function nextCallId(): string {
	callsMade += 1;
	return `${PROCESS}-${callsMade}`;
}

/** What a call brings along from its agent's side, for whatever is asked for while it runs. */
export interface Origin {
	/** The agent's own Tart, which ends with its chat. */
	process?: number;
	/** The Rojo project of the chat it comes from. */
	project?: string;
	/** What the agent's folder says about when its game can be played. */
	ready?: ReadyChecks;
	/** What became of the window's files, for the test that it starts. */
	files?: FilesNow;
	/** Set when it times frames, with why Studio's limit on them couldn't be lifted. See studio/full-rate.ts. */
	frames?: { problem?: string };
	/** The agent's own call, when it is one that a tool made. */
	outer?: string;
}

/** The name a call was given where it was made, so whichever bridge ends up with it can ask Studio what became of it. */
export interface AskedCall extends Origin {
	id: string;
	/** It was sent before, through a bridge that is gone. */
	again: boolean;
	/** The DataModel it is going to is surely the one it was sent to before. */
	here?: boolean;
}

/** The open calls of one connection, and how to tell its other end that one is over. */
export class OpenCalls extends Map<string, OpenCall> {
	constructor(readonly cancel: (id: string, origin: Origin) => void) {
		super();
	}
}

/** One call, from when it's made until it ends, over however many connections that takes. */
export class OpenCall {
	/** False until a connection took it, so nothing can have come of it. */
	sent = false;
	private timer?: NodeJS.Timeout;

	constructor(
		readonly id: string,
		readonly name: string,
		readonly args: unknown,
		private readonly timeoutMs: number,
		private readonly limits: CallLimits,
		/** The calls it is waiting among, which change with the connection. */
		private among: OpenCalls,
		private readonly resolve: (result: ToolResult) => void,
		private readonly reject: (err: Error) => void,
		readonly onProgress?: (update: ProgressUpdate) => void,
		readonly origin: Origin = {},
	) {
		among.set(id, this);
		limits.signal.addEventListener("abort", this.callerEnded, { once: true });
		this.alive();
	}

	get deadline(): number {
		return this.limits.deadline;
	}

	/** Its time starts over. Its deadline stays. */
	alive(): void {
		clearTimeout(this.timer);
		const leftMs = this.deadline - Date.now();
		this.timer = setTimeout(() => {
			const problem = leftMs < this.timeoutMs ? "did not finish before its deadline" : `did not respond within ${this.timeoutMs}ms`;
			this.abandon(new TartError(TartErrorCode.Timeout, `${this.name} ${problem}`));
		}, Math.max(0, Math.min(this.timeoutMs, leftMs)));
	}

	move(among: OpenCalls): void {
		this.among.delete(this.id);
		this.among = among;
		among.set(this.id, this);
	}

	succeed(result: ToolResult): void {
		this.end();
		this.resolve(result);
	}

	fail(code: TartErrorCode, reason: string): void {
		const error = new TartError(code, reason);
		this.end();
		this.reject(error);
	}

	/** Studio hears it first, so nothing of the call starts once its caller has been told it is over. */
	private abandon(reason: Error): void {
		if (this.sent) this.among.cancel(this.id, this.origin);
		this.end();
		this.reject(reason);
	}

	private readonly callerEnded = (): void => this.abandon(this.limits.signal.reason as Error);

	private end(): void {
		clearTimeout(this.timer);
		this.limits.signal.removeEventListener("abort", this.callerEnded);
		this.among.delete(this.id);
	}
}

/**
 * What becomes of a call whose connection dropped, whoever held it since. Only the plugin knows whether a call ran, so
 * it is asked: it gives the answer it had, waits for the one to come, or runs what never got to it. "May or may not have
 * run" is left for when it has forgotten. `here` as in AskedCall.
 */
export function settleCall(session: Session, call: OpenCall, here: boolean): void {
	session.resume(call, call.sent ? (here ? "here" : true) : undefined);
}

interface Away {
	calls: OpenCalls;
	/** Calls it may still be running that nobody waits for. A cancel can be lost with the connection, so each is sent again. */
	cancelled: ReadonlyMap<string, Origin>;
	giveUp: NodeJS.Timeout;
}

/** The calls of DataModels whose connection dropped, until they are back and settle them. */
export class DroppedCalls {
	private readonly away = new Map<string, Away>();

	hold(session: Session, reason: string): void {
		// A replaced connection is held then, and closes later. Its calls are already here.
		if (!session.isOpen) return;
		const calls = session.release();
		const { cancelled } = session;
		if (calls.size === 0 && cancelled.size === 0) return;
		const giveUp = setTimeout(() => {
			for (const call of [...calls.values()]) {
				if (call.sent) cancelled.set(call.id, call.origin);
				call.fail(TartErrorCode.SessionClosed, call.sent ? unsure(call.name, reason) : `${reason} before ${call.name} was sent, so it didn't run`);
			}
		}, config.returnMs);
		giveUp.unref();
		this.away.set(session.sessionId, { calls, cancelled, giveUp });
	}

	giveBack(session: Session): void {
		const back = this.away.get(session.sessionId);
		if (!back) return;
		this.away.delete(session.sessionId);
		clearTimeout(back.giveUp);

		for (const [id, origin] of back.cancelled) session.cancel(id, origin);
		for (const call of [...back.calls.values()]) settleCall(session, call, true);
	}
}

export function unsure(name: string, reason: string): string {
	return `${reason} before ${name} answered, so it may or may not have run. Check before repeating it`;
}
