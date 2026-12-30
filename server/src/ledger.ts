import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TartError } from "./bridge/calls.js";
import { config } from "./config.js";
import { replaceFile } from "./own-files.js";
import { TartErrorCode } from "./protocol.js";

/**
 * What an optimization pass has found and done, per place, so a later session picks up where
 * this one stopped instead of profiling the same script twice. One JSON file, one object per
 * script path; the plugin merges fields in, the server only stores.
 */

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function ledgerPath(placeId: string): string {
	return join(config.stateDir, "optimization", `${SAFE_ID.test(placeId) ? placeId : "unknown"}.json`);
}

export type Ledger = Record<string, Record<string, unknown>>;

export function readLedger(placeId: string): Ledger {
	try {
		const parsed = JSON.parse(readFileSync(ledgerPath(placeId), "utf8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Ledger) : {};
	} catch {
		return {};
	}
}

/** Merges `entry` into the record for `key`; a null entry deletes it. Returns the whole ledger, and whether `key` was in it. */
export function writeLedger(
	placeId: string,
	key: string,
	entry: Record<string, unknown> | null,
): { entries: Ledger; existed: boolean } {
	const ledger = readLedger(placeId);
	const existed = Object.hasOwn(ledger, key);
	if (entry === null) {
		delete ledger[key];
	} else {
		ledger[key] = { ...(ledger[key] ?? {}), ...entry, updatedAt: new Date().toISOString() };
	}
	replaceFile(ledgerPath(placeId), JSON.stringify(ledger, null, 2));
	return { entries: ledger, existed };
}

/** Answers the plugin's `ledger/write`. */
export function changeLedger(placeId: string, { key, entry }: { key?: unknown; entry?: unknown }): ReturnType<typeof writeLedger> {
	if (typeof key !== "string") throw new TartError(TartErrorCode.InvalidParams, "ledger/write needs a key");
	// Luau can't put a JSON null in a table, so "no entry" is the delete.
	if (entry !== null && entry !== undefined && typeof entry !== "object") {
		throw new TartError(TartErrorCode.InvalidParams, "ledger/write entry must be an object, or absent to clear");
	}
	return writeLedger(placeId, key, (entry as Record<string, unknown> | undefined) ?? null);
}
