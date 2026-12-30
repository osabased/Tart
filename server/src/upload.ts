import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, log } from "./config.js";

/**
 * Publishes files as Roblox assets through Open Cloud: a PNG for a plugin that couldn't do it itself
 * (AssetService:CreateAssetAsync is not enabled everywhere yet), and whatever `assets` syncs.
 *
 * Needs an Open Cloud API key with the assets read/write scope, from ROBLOX_API_KEY or the file
 * ~/.tart/roblox-api-key. An image is owned by the Studio user the plugin named, unless
 * ROBLOX_GROUP_ID says a group should own it instead.
 */

const ASSETS = "https://apis.roblox.com/assets/v1";
const POLL_MS = 1000;

export interface UploadRequest {
	name: string;
	description?: string;
	userId?: number;
	/** Owns the asset instead of the user when set; ROBLOX_GROUP_ID is the standing default. */
	groupId?: number;
}

const KEY_PATH = join(config.stateDir, "roblox-api-key");

export function apiKey(): string | undefined {
	const key = process.env.ROBLOX_API_KEY?.trim() || (existsSync(KEY_PATH) ? readFileSync(KEY_PATH, "utf8").trim() : "");
	// fetch puts a header it can't send, so the whole key, in its error.
	if (!/^[\x21-\x7e]*$/.test(key)) throw new Error("the Open Cloud key has a space, a line break or another character that no key has: copy it again");
	return key || undefined;
}

/** Remembers a key for every later upload. */
export function storeApiKey(key: string): string {
	mkdirSync(config.stateDir, { recursive: true });
	writeFileSync(KEY_PATH, key.trim(), { mode: 0o600 });
	return KEY_PATH;
}

export type Owner = { userId: string } | { groupId: string };

export interface Upload {
	assetType: "Animation" | "Audio" | "Image" | "Model" | "Video";
	displayName: string;
	description: string;
	owner: Owner;
	fileName: string;
	content: Blob;
	/** The most Robux it may cost. Roblox refuses the upload when the price is higher. */
	expectedPrice?: number;
}

export interface Operation {
	path?: string;
	done?: boolean;
	response?: { assetId?: string | number; moderationResult?: { moderationState?: string } };
	error?: { message?: string };
}

export interface Patience {
	polls: number;
	/** Polls start a second apart, and further apart up to this. */
	maxPollMs: number;
	/** How often a refusal for too many requests is waited out, and how many polls in a row may fail. */
	retries: number;
	sleep: (ms: number) => Promise<unknown>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const FOR_A_TOOL: Patience = { polls: 30, maxPollMs: POLL_MS, retries: 0, sleep };
export const FOR_A_SYNC: Patience = { polls: 60, maxPollMs: 10_000, retries: 5, sleep };

/** Roblox may have made the asset, so sending it again could make it twice. */
export class UnknownOutcome extends Error {}

/** Roblox answered no. */
export class Refused extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

/** Roblox has the file and hasn't said yet what became of it. */
export class Unfinished extends Error {}

const LONGEST_WAIT_MS = 5 * 60_000;
const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
const isTransient = (status: number) => status === 408 || status === 429 || status >= 500;

/** What Roblox asked for, or a guess when it named nothing: https://create.roblox.com/docs/cloud/reference/rate-limits */
function waitAfter({ headers }: Response, attempt: number): number {
	const asked = headers.get("retry-after") ?? headers.get("x-ratelimit-reset");
	const ms = asked === null ? NaN : /^\s*\d+(\.\d+)?\s*$/.test(asked) ? Number(asked) * 1000 : Date.parse(asked) - Date.now();
	return Number.isNaN(ms) ? POLL_MS * 2 ** attempt : Math.max(0, ms);
}

/** Sends the file once. Only an answer that says it wasn't taken, a 429, is followed by another try. */
export async function createAsset(key: string, upload: Upload, { retries, sleep }: Patience): Promise<Operation> {
	const { assetType, displayName, description, owner, expectedPrice } = upload;
	const form = new FormData();
	form.append("request", JSON.stringify({ assetType, displayName, description, creationContext: { creator: owner, expectedPrice } }));
	form.append("fileContent", upload.content, upload.fileName);

	for (let attempt = 0; ; attempt++) {
		let answer: Response;
		try {
			answer = await fetch(`${ASSETS}/assets`, { method: "POST", headers: { "x-api-key": key }, body: form });
		} catch (err) {
			const { message, cause } = err as Error & { cause?: { code?: string } };
			if (NEVER_SENT.has(cause?.code ?? "")) throw new Error(`couldn't reach Roblox: ${cause!.code}`);
			throw new UnknownOutcome(message);
		}
		if (answer.status === 429 && attempt < retries) {
			const wait = waitAfter(answer, attempt);
			if (wait <= LONGEST_WAIT_MS) {
				await sleep(wait);
				continue;
			}
		}
		if (!answer.ok) {
			const message = `upload rejected: ${answer.status} ${await answer.text().catch(() => "")}`;
			throw answer.status !== 429 && isTransient(answer.status) ? new UnknownOutcome(message) : new Refused(message, answer.status);
		}
		try {
			return ((await answer.json()) as Operation | null) ?? {};
		} catch (err) {
			throw new UnknownOutcome((err as Error).message);
		}
	}
}

/** Waits until Roblox has made the asset of an upload that it took. */
export async function awaitAsset(key: string, started: Operation, { polls, maxPollMs, retries, sleep }: Patience): Promise<{ id: number; moderation?: string }> {
	let operation = started;
	let failures = 0;
	let wait = POLL_MS;
	for (let attempt = 0; attempt < polls && !operation.done; attempt++) {
		await sleep(wait);
		wait = Math.min(maxPollMs, POLL_MS * 1.25 ** (attempt + 1));
		if (!operation.path) throw new UnknownOutcome("upload started but returned no operation to poll");
		let answer: Response;
		let text: string;
		try {
			answer = await fetch(`${ASSETS}/${operation.path}`, { headers: { "x-api-key": key } });
			text = await answer.text();
			if (answer.ok) {
				operation = { path: operation.path, ...(JSON.parse(text) as Operation) };
				failures = 0;
				continue;
			}
		} catch (err) {
			if (++failures > retries) throw new Unfinished((err as Error).message);
			continue;
		}
		const message = `poll failed: ${answer.status} ${text}`;
		if (answer.status === 404) throw new UnknownOutcome(message);
		if (!isTransient(answer.status) || ++failures > retries) throw new Unfinished(message);
		if (answer.status === 429) wait = Math.min(LONGEST_WAIT_MS, waitAfter(answer, failures));
	}
	if (operation.error) throw new Refused(`upload failed: ${operation.error.message ?? "unknown"}`);
	const id = Number(operation.response?.assetId);
	if (!operation.done || !Number.isSafeInteger(id) || id <= 0) throw new Unfinished("upload did not finish in time; check Creator Hub");
	return { id, moderation: operation.response?.moderationResult?.moderationState };
}

/** Returns the new asset id, or throws with the reason. */
export async function uploadImage(png: Buffer, request: UploadRequest): Promise<number> {
	const key = apiKey();
	if (!key) throw new Error("no Open Cloud key: call upload_image with apiKey once, or set ROBLOX_API_KEY");

	const groupId = request.groupId ?? (process.env.ROBLOX_GROUP_ID ? Number(process.env.ROBLOX_GROUP_ID) : undefined);
	const owner = groupId ? { groupId: String(groupId) } : request.userId ? { userId: String(request.userId) } : undefined;
	if (!owner) throw new Error("no owner: the plugin sent no userId and no group id");

	const started = await createAsset(
		key,
		{
			assetType: "Image",
			displayName: request.name,
			description: request.description ?? "Generated with Tart",
			owner,
			fileName: `${request.name}.png`,
			content: new Blob([new Uint8Array(png)], { type: "image/png" }),
		},
		FOR_A_TOOL,
	);
	const { id } = await awaitAsset(key, started, FOR_A_TOOL);
	log(`uploaded ${request.name} as rbxassetid://${id}`);
	return id;
}

const ASSETS_PATH = join(config.stateDir, "images", "assets.json");

/** Which PNG under ~/.tart/images became which asset id, so screenshot_ui can draw the real picture. */
export function readAssets(): Record<string, string> {
	try {
		return JSON.parse(readFileSync(ASSETS_PATH, "utf8")) as Record<string, string>;
	} catch {
		return {};
	}
}

export function rememberAsset(id: number, file: string): void {
	const assets = readAssets();
	assets[String(id)] = file;
	mkdirSync(join(config.stateDir, "images"), { recursive: true });
	writeFileSync(ASSETS_PATH, JSON.stringify(assets, null, "\t"));
}
