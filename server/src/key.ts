// The Open Cloud key: asked for on a page of its own, so that it never passes through a chat, and kept as only this account can read it.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";
import { CREDENTIALS, askInBrowser } from "./key-page.js";
import { replaceFile } from "./own-files.js";
import { powershell } from "./studio/processes.js";

export const KEY_PATH = join(config.stateDir, "roblox-api-key");

/** What a key for everything Tart does with it may do, as Roblox names it. */
const WANTED: Record<string, string[]> = { asset: ["read", "write"], universe: ["publish"] };

interface Safe {
	/** What the file starts with when this locked what follows. */
	mark: string;
	lock(key: string): Promise<string>;
	unlock(locked: string): Promise<string>;
}

const dpapi = (work: string, input: string) => powershell(`Add-Type -AssemblyName System.Security
$given = [Console]::In.ReadToEnd()
${work}`, input);
const windows: Safe = {
	mark: "windows:",
	lock: (key) => dpapi("[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($given), $null, 'CurrentUser'))", key),
	unlock: (locked) => dpapi("[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($given), $null, 'CurrentUser')))", locked),
};

const run = promisify(execFile);
/** Tests stand in for it. */
export const security = { command: "/usr/bin/security", args: [] as string[] };
/** The Keychain has the key, and the file only says under which name. */
export const keychain: Safe = {
	mark: "keychain:",
	async lock(key: string): Promise<string> {
		const name = createHash("sha256").update(KEY_PATH + key).digest("hex").slice(0, 12);
		// Through stdin, as every program can read another's arguments.
		const adding = run(security.command, [...security.args, "-i"]);
		adding.child.stdin!.end(`add-generic-password -U -s tart-open-cloud -a ${name} -w ${Buffer.from(key).toString("base64")}\n`);
		await adding;
		if ((await keychain.unlock(name)) !== key) throw new Error("the Keychain didn't take the Open Cloud key, so it wasn't saved");
		return name;
	},
	async unlock(name: string): Promise<string> {
		const { stdout } = await run(security.command, [...security.args, "find-generic-password", "-s", "tart-open-cloud", "-a", name, "-w"]);
		return Buffer.from(stdout.trim(), "base64").toString();
	},
};

/** Where nothing locks it, only its owner can read the file. Tests put another in its place. */
export const safe: { current?: Safe } = { current: { win32: windows, darwin: keychain }[process.platform as string] };

function checked(key: string): string {
	// fetch puts a header it can't send, so the whole key, in its error.
	if (!/^[\x21-\x7e]*$/.test(key)) throw new Error("the Open Cloud key has a space, a line break or another character that no key has: copy it again");
	return key;
}

/** Opened once for all who ask, as each time takes a third of a second. */
let known: { saved: string; key: Promise<string> } | undefined;

export async function apiKey(): Promise<string | undefined> {
	const given = process.env.ROBLOX_API_KEY?.trim();
	if (given) return checked(given);
	const saved = existsSync(KEY_PATH) ? readFileSync(KEY_PATH, "utf8").trim() : "";
	if (!saved) return undefined;
	const { current } = safe;
	if (!current) return checked(saved);
	if (!saved.startsWith(current.mark)) {
		// Somebody put it there by hand.
		await storeApiKey(checked(saved));
		return saved;
	}
	if (known?.saved !== saved) {
		const key = current.unlock(saved.slice(current.mark.length)).then(checked, () => {
			known = undefined;
			throw new Error(`the saved Open Cloud key can't be read: another account or computer encrypted ${KEY_PATH}. ${HOW_TO_SAVE}`);
		});
		known = { saved, key };
	}
	return known.key;
}

/** Remembers a key for every later upload. */
export async function storeApiKey(key: string): Promise<string> {
	const plain = checked(key.trim());
	const saved = safe.current ? safe.current.mark + (await safe.current.lock(plain)).trim() : plain;
	replaceFile(KEY_PATH, saved, 0o600);
	known = { saved, key: Promise.resolve(plain) };
	return KEY_PATH;
}

export const HOW_TO_SAVE = "Call tart.key(), or run Tart's index.js with `key`: a page in the user's browser asks them for it. Or they set ROBLOX_API_KEY. Never ask for a key in the chat";

/** The saved key, or a new one from the person, with what there is to say of it. */
export async function keyOrAsk(say: (what: string) => void, signal?: AbortSignal): Promise<{ key: string; news?: string }> {
	const key = await apiKey();
	if (key) return { key };
	const news = await askForKey(say, signal);
	return { key: (await apiKey())!, news };
}

/** Has the person give a key, and says what Roblox makes of it. */
export async function askForKey(say: (what: string) => void, signal?: AbortSignal): Promise<string> {
	if (process.env.ROBLOX_API_KEY?.trim()) throw new Error("ROBLOX_API_KEY is set, and goes before any saved key. The user has to change it there, or take it away");
	const take = async (key: string) => {
		const about = await inspect(checked(key));
		await storeApiKey(key);
		return about;
	};
	const about = await askInBrowser(take, say, signal);
	if (about === undefined) throw new Error("The user closed the page without giving a key, so nothing was saved. Don't ask again unless they want to");
	return `saved the Open Cloud key for every project on this computer${about && `. ${about}`}`;
}

/** What to add about a key that Roblox takes: https://create.roblox.com/docs/cloud/auth/api-keys */
async function inspect(key: string): Promise<string> {
	let answer: Response;
	try {
		answer = await fetch("https://apis.roblox.com/api-keys/v1/introspect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey: key }) });
	} catch {
		return "Roblox couldn't be reached, so nobody knows yet whether it works";
	}
	if (answer.status === 429 || answer.status >= 500) return `Roblox couldn't check it (${answer.status}), so nobody knows yet whether it works`;
	const { enabled, expired, scopes = [] } = (answer.ok ? await answer.json() : {}) as { enabled?: boolean; expired?: boolean; scopes?: { name: string; operations: string[] }[] };
	if (!enabled || expired) throw new Error(`Roblox says that key ${expired ? "has expired" : "isn't valid or is turned off"}, so it wasn't saved`);
	const has = (name: string, operation: string) => scopes.some((scope) => scope.name === name && scope.operations.includes(operation));
	const lacks = Object.entries(WANTED).flatMap(([name, operations]) => operations.filter((operation) => !has(name, operation)).map((operation) => `${name}:${operation}`));
	return lacks.length > 0 ? `It lacks ${lacks.join(", ")}: that has to be added to the key at ${CREDENTIALS}` : "";
}
