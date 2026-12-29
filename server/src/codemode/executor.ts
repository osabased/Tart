import { Worker } from "node:worker_threads";
import { fitsOnDisk } from "../build-stamp.js";
import { untilAborted, type CallLimits } from "../limits.js";
import type { Deadline } from "./deadline.js";
import { pluginTools } from "./plugin-tools.js";
import { renderReturn, type Printed } from "./render.js";
import { RunState, type FromSandbox, type Outcome, type Reply, type Script, type ToolCall, type ToSandbox } from "./thread.js";
import { unpack } from "./wire.js";

/** What a tool call hands the script. The kind is how the printer later knows a reply from data that looks like one. */
export interface InvokeResult {
	value: unknown;
	/** `snippet` is a reply whose `data` is run_luau's own {ok, value, logs}. */
	kind?: "reply" | "snippet";
	/** Its words, if they say something the data doesn't. */
	text?: string;
}

export interface ExecutionOptions extends Pick<Script, "luau" | "lent"> {
	/** The script looked at what `lent` gave it. */
	onLent?: () => void;
	/** How many characters the returned value may print as. */
	limit?: number;
	/** The names of what a place can do. A script has no others. */
	tools?: readonly string[];
	/** The caller owns it, and moves it while tools run. */
	deadline: Deadline;
	/** Invokes an underlying Tart tool and returns JSON-serializable data or throws. `place` is what `tart.place()` was given. */
	invoke: (toolName: string, args: Record<string, unknown>, limits: CallLimits, place?: string) => Promise<InvokeResult>;
}

export interface ExecutionResult {
	/** What the script returned. Read again from its text at each use, since most callers only need how it prints. */
	readonly value: unknown;
	/** Absent when the script failed, or ended without a `return`. */
	returned?: Returned;
	/** Indices of the images the returned value holds. */
	images: number[];
	logs: string[];
	error?: string;
}

export interface Returned {
	printed: Printed;
	/** Prints all of it. */
	whole: () => string;
	/** How long it was on its way out of the sandbox. */
	chars: number;
}

export interface CodeExecutor {
	execute(code: string, options: ExecutionOptions): Promise<ExecutionResult>;
}

const PLUGIN_TOOLS = pluginTools.map(({ name }) => name);
const PATIENCE = {
	/** How long a script may compute in one go. Nothing it asked for can reach it in that time, so by then it's a loop that waits in vain. */
	stretchMs: 10_000,
	/** How long a script whose time is over may stay in one built-in. Nothing but its thread's end can stop it there. */
	stuckMs: 2_000,
};
const WATCH_MS = 100;
/** Threads kept ready: a second one only after two scripts ran at once. */
const MAX_IDLE = 2;
/** How long they are kept for the next script. One takes about 0.3 s to start, and 40 MB for as long as it is there. */
const KEEP_MS = 10 * 60_000;
const workerFits = fitsOnDisk("codemode/sandbox-worker.js");
const OUTDATED = "Tart was updated after this session started, and this session can't run scripts with the new version. Nothing was run. If it says so again, a new session is needed: tell the user";

/** One line on what a stopped script may have left half done, or nothing if it changed nothing. */
function leftBehind(calls: ReadonlyMap<string, number>): string {
	if (calls.size === 0) return "";
	const made = [...calls].map(([call, times]) => (times > 1 ? `${call} x${times}` : call)).join(", ");
	return `. It was stopped where it was, so its \`finally\` may not have run and what it did stays: ${made}`;
}

/** A thread that runs one script at a time. A script can take it down, and only it. */
class SandboxThread {
	private readonly worker = new Worker(new URL("./sandbox-worker.js", import.meta.url));
	private onMessage: (message: Exclude<FromSandbox, { loaded: true }>) => void = () => {};
	private onDeath: (why: string) => void = () => {};
	private died: string | undefined;
	private hasLoaded = false;
	private onLoaded!: () => void;
	private readonly loaded = new Promise<void>((resolve) => (this.onLoaded = resolve));

	constructor(private readonly patience: typeof PATIENCE) {
		this.worker.on("message", (message: FromSandbox) => {
			if (!("loaded" in message)) return this.onMessage(message);
			// Looked at again, as a build may have been written while it read its files.
			if (!workerFits()) return this.stop("outdated");
			this.hasLoaded = true;
			this.onLoaded();
		});
		this.worker.on("error", (err) => this.stop(err.message));
		this.worker.on("exit", () => this.stop("its thread ended"));
		// Last, because listening keeps the process alive too, and waiting for a script is no reason to.
		this.worker.unref();
		if (!workerFits()) this.stop("outdated");
	}

	get alive(): boolean {
		return this.died === undefined;
	}

	stop(why: string): void {
		if (!this.alive) return;
		this.died = this.hasLoaded || workerFits() ? `The sandbox died: ${why}` : OUTDATED;
		void this.worker.terminate();
		this.onDeath(this.died);
	}

	async run(code: string, { deadline, invoke, luau, lent, onLent, limit = Number.POSITIVE_INFINITY, tools = PLUGIN_TOOLS }: ExecutionOptions): Promise<ExecutionResult> {
		const { limits, cleanup } = deadline;
		const state = new RunState();
		const logs: string[] = [];
		const made = new Map<string, number>();
		const running = new Set<Promise<void>>();

		const answer = async ({ id, name, argsJson, place, cleaning }: ToolCall): Promise<void> => {
			let reply: Reply;
			try {
				// This thread may have been too busy for its own timer.
				deadline.check();
				const own = cleaning ? cleanup : limits;
				own.signal.throwIfAborted();
				const args = JSON.parse(argsJson) as Record<string, unknown>;
				const label = typeof args.action === "string" ? `${name} ${args.action}` : name;
				if (!name.startsWith("tart_")) made.set(label, (made.get(label) ?? 0) + 1);
				const { kind = "", value, text } = await invoke(name, args, own, place || undefined);
				reply = { kind, json: JSON.stringify(value ?? null), names: kind && Object.keys(value as object).join(), text };
			} catch (err) {
				reply = { kind: "error", json: err instanceof Error ? err.message : String(err) };
			}
			this.post({ answer: reply, to: id });
		};

		const end = () => {
			state.end((limits.signal.reason as Error).message);
			this.post({ ended: true });
		};
		let seen = 0;
		let movedAt = 0;
		const watch = () => {
			const { pulse } = state;
			if (pulse === 0 || pulse !== seen) movedAt = Date.now();
			seen = pulse;
			if (state.stretchMs > this.patience.stretchMs) deadline.stop(new Error(`The script computed for ${this.patience.stretchMs / 1000}s without awaiting anything`));
			if (limits.signal.aborted && Date.now() - movedAt > this.patience.stuckMs) this.stop("stuck");
		};
		const giveUp = () => this.stop("cleaned up for too long");

		const finished = new Promise<Outcome>((resolve) => {
			this.onMessage = (message) => {
				if ("done" in message) return resolve(message.done);
				if ("log" in message) return void logs.push(message.log);
				if ("usesLent" in message) return onLent?.();
				const work = answer(message.call);
				running.add(work);
				void work.then(() => running.delete(work));
			};
			this.onDeath = (why) => resolve({ error: why, cut: true, images: [] });
			if (!this.alive) this.onDeath(this.died!);
		});

		this.worker.ref();
		const watcher = setInterval(watch, WATCH_MS);
		try {
			deadline.check();
			if (limits.signal.aborted) return { value: undefined, images: [], logs, error: deadline.reason };
			limits.signal.addEventListener("abort", end, { once: true });
			cleanup.signal.addEventListener("abort", giveUp, { once: true });
			void this.loaded.then(() => this.post({ run: { code, luau, lent, limit, tools: tools.join(), state: state.buffer } }));
			const { error, cut, returned, images } = await finished;
			const reason = deadline.reason;
			if (running.size > 0) {
				// Its thread died under them.
				deadline.stop(new Error(error));
				await untilAborted(Promise.all(running), cleanup.signal).catch(() => {});
			}

			const dropped = state.droppedLogs;
			if (dropped.calls > 0) logs.push(`…[${dropped.calls} more console calls with ${dropped.chars} characters were not kept]`);
			const failed = reason ?? error;
			if (failed !== undefined) return { value: undefined, images: [], logs, error: failed + (cut ? leftBehind(made) : "") };
			if (!returned) return { value: undefined, images, logs };
			const { packed, replies, printed } = returned;
			const value = () => unpack(packed, replies).value;
			const chars = [...replies.values()].reduce((sum, { json }) => sum + json.length, packed.length);
			return {
				get value() {
					return value();
				},
				returned: { printed, whole: () => renderReturn(value()), chars },
				images,
				logs,
			};
		} finally {
			clearInterval(watcher);
			limits.signal.removeEventListener("abort", end);
			cleanup.signal.removeEventListener("abort", giveUp);
			deadline.close();
			this.onMessage = () => {};
			this.onDeath = () => {};
			this.worker.unref();
		}
	}

	private post(message: ToSandbox): void {
		if (this.alive) this.worker.postMessage(message);
	}
}

export class QuickJsExecutor implements CodeExecutor {
	private idle: SandboxThread[] = [];
	private readonly patience: typeof PATIENCE;
	private letsGo: NodeJS.Timeout | undefined;

	constructor(patience: Partial<typeof PATIENCE> = {}, private readonly keepMs = KEEP_MS) {
		this.patience = { ...PATIENCE, ...patience };
	}

	/** How many threads wait for a script. None before the first one: most chats never send any. */
	get ready(): number {
		return this.idle.filter(({ alive }) => alive).length;
	}

	private keep(thread: SandboxThread): void {
		// One can die while it waits, and would take the place of a live one.
		this.idle = this.idle.filter(({ alive }) => alive);
		if (!thread.alive) return;
		if (this.idle.length < MAX_IDLE) this.idle.push(thread);
		else thread.stop("not needed");
	}

	/** Readies a thread ahead of the next script, which would otherwise wait for it to start. */
	private keepReady(): void {
		if (this.ready === 0 && workerFits()) this.keep(new SandboxThread(this.patience));
		clearTimeout(this.letsGo);
		this.letsGo = setTimeout(() => {
			// After an update no other could be started, and this session would be cut off.
			if (!workerFits()) return;
			for (const thread of this.idle.splice(0)) thread.stop("not needed");
		}, this.keepMs).unref();
	}

	async execute(code: string, options: ExecutionOptions): Promise<ExecutionResult> {
		let thread = this.idle.pop();
		while (thread && !thread.alive) thread = this.idle.pop();
		thread ??= new SandboxThread(this.patience);
		try {
			return await thread.run(code, options);
		} finally {
			this.keep(thread);
			this.keepReady();
		}
	}
}
