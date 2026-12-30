import { setTimeout as sleep } from "node:timers/promises";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { nextCallId, type AskedCall } from "./bridge/calls.js";
import type { ProgressUpdate } from "./bridge/session.js";
import { log } from "./config.js";
import type { CallLimits } from "./limits.js";
import { luauFiles } from "./luau-files.js";
import type { ToolService } from "./mcp.js";
import { findProject } from "./rojo.js";

const RETRY_MS = 1_000;
const READY_TIMEOUT_MS = 15_000;
const GONE = new Error("it isn't running");

/** A call that never left this process, so sending it again can't run it twice. */
export class NotSentError extends Error {}

class NoBridgeError extends Error {}

/** A bridge is there and won't have this process, so starting another can't help. */
export class RefusedError extends Error {}

/** A call whose bridge went away before it answered. Studio still knows what became of it, so the next bridge can ask. */
export class LostError extends Error {}

export interface Attempt {
	/** True when an earlier attachment was lost, so a bridge may be on its way back by itself. */
	again: boolean;
	onLost: () => void;
}

export interface LinkOptions {
	retryMs?: number;
	readyTimeoutMs?: number;
}

/**
 * This process's one attachment to the bridge. While it is being made again, calls wait for it
 * instead of going to the one that was lost.
 */
export class BridgeLink implements ToolService {
	private readonly listeners = new Set<() => void>();
	private readonly retryMs: number;
	private readonly readyTimeoutMs: number;
	private current: Promise<ToolService>;
	/** Why the last attempt to attach failed. */
	private problem = GONE;
	private readonly project = findProject();
	private readonly waiting = new Set<() => void>();

	constructor(
		private readonly attach: (attempt: Attempt) => Promise<ToolService>,
		options: LinkOptions = {},
	) {
		this.retryMs = options.retryMs ?? RETRY_MS;
		this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
		this.current = this.connect(false);
	}

	async ready(): Promise<ToolService> {
		const asked = Date.now();
		let timer: NodeJS.Timeout | undefined;
		let wait!: () => void;
		const timeout = new Promise<never>((_resolve, reject) => {
			wait = () => {
				clearTimeout(timer);
				// One that refused is asked again every time, but it isn't on its way back.
				const waitMs = this.problem instanceof RefusedError ? 2 * this.retryMs : this.readyTimeoutMs;
				timer = setTimeout(() => {
					reject(new NoBridgeError(`Tart couldn't reach its bridge for ${waitMs / 1000}s: ${this.problem.message}. Nothing was sent to Studio.`));
				}, asked + waitMs - Date.now());
			};
			wait();
		});
		this.waiting.add(wait);
		try {
			return await Promise.race([this.current, timeout]);
		} finally {
			this.waiting.delete(wait);
			clearTimeout(timer);
		}
	}

	async list() {
		const list = () => this.whenAttached((backend) => backend.list());
		try {
			return await list();
		} catch (err) {
			// Listing changes nothing, so a bridge lost halfway through is no reason to fail.
			if (err instanceof LostError) return list();
			throw err;
		}
	}

	async call(name: string, args: Record<string, unknown>, onProgress?: (update: ProgressUpdate) => void, limits?: CallLimits): Promise<CallToolResult> {
		const asked: AskedCall = { id: nextCallId(), again: false, process: process.pid, project: this.project, ready: luauFiles.readyChecks() };
		let lost: LostError | undefined;
		for (;;) {
			try {
				return await this.whenAttached((backend) => {
					// One that was sent already goes on even so, for Studio to hear that it's over.
					if (!lost) limits?.signal.throwIfAborted();
					return backend.call(name, args, onProgress, limits, { ...asked, again: lost !== undefined });
				});
			} catch (err) {
				if (err instanceof LostError) lost = err;
				else throw err instanceof NoBridgeError && lost ? lost : err;
			}
		}
	}

	onChanged(listener: () => void): void {
		this.listeners.add(listener);
	}

	offChanged(listener: () => void): void {
		this.listeners.delete(listener);
	}

	private async whenAttached<T>(use: (backend: ToolService) => T | Promise<T>): Promise<T> {
		for (;;) {
			const backend = await this.ready();
			try {
				return await use(backend);
			} catch (err) {
				if (!(err instanceof NotSentError)) throw err;
			}
		}
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}

	private async connect(again: boolean): Promise<ToolService> {
		for (;;) {
			let lost = false;
			let inUse = false;
			const onLost = () => {
				if (lost) return;
				lost = true;
				if (inUse) this.current = this.connect(true);
			};
			try {
				const backend = await this.attach({ again, onLost });
				if (!lost) {
					inUse = true;
					this.problem = GONE;
					backend.onChanged(() => this.notify());
					if (again) this.notify();
					return backend;
				}
			} catch (err) {
				this.problem = err as Error;
				// The refusal may come only once a call is already waiting.
				for (const wait of this.waiting) wait();
				log("couldn't attach to a bridge:", this.problem.message);
			}
			again = true;
			await sleep(this.retryMs);
		}
	}
}
