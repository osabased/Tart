// The Open Cloud key: asked for in a window of its own, so that it never passes through a chat, and kept as only this Windows account can read it.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { replaceFile } from "./own-files.js";
import { powershell, quoted } from "./studio/processes.js";

export const KEY_PATH = join(config.stateDir, "roblox-api-key");
const CREDENTIALS = "https://create.roblox.com/dashboard/credentials";
const LOCKED = "windows:";
const canLock = process.platform === "win32";

/** What a key for everything Tart does with it may do, as Roblox names it. */
const WANTED: Record<string, string[]> = { asset: ["read", "write"], universe: ["publish"] };

const dpapi = (work: string) => `Add-Type -AssemblyName System.Security
$given = [Console]::In.ReadToEnd()
${work}`;
const lock = (key: string) => powershell(dpapi("[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($given), $null, 'CurrentUser'))"), { input: key });
const unlock = (locked: string) => powershell(dpapi("[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($given), $null, 'CurrentUser')))"), { input: locked });

const STEPS = `Tart needs a Roblox Open Cloud key, once for all your projects.

1. Open Roblox's page and create a key under your own account, not a group.
2. Add: assets (read, write), universe (publish) and universe-places (write).
3. Turn "Restrict by Experience" off, so it works for all your games.
4. Paste the key here. It is encrypted on this computer, and your agent doesn't see it.`;

const WINDOW = `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Tart -Name Window -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);'
[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form -Property @{ Text = 'Tart: Roblox API key'; ClientSize = '500,225'; StartPosition = 'CenterScreen'; FormBorderStyle = 'FixedDialog'; MaximizeBox = $false; MinimizeBox = $false; TopMost = $true; Font = New-Object Drawing.Font('Segoe UI', 9) }
$steps = New-Object Windows.Forms.Label -Property @{ Text = ${quoted(STEPS)}; Location = '15,12'; Size = '470,125' }
$box = New-Object Windows.Forms.TextBox -Property @{ Location = '15,145'; Width = 470; UseSystemPasswordChar = $true; MaxLength = 0 }
$page = New-Object Windows.Forms.Button -Property @{ Text = "Open Roblox's page"; Location = '15,183'; Size = '150,28' }
$page.Add_Click({ Start-Process ${quoted(CREDENTIALS)} })
$save = New-Object Windows.Forms.Button -Property @{ Text = 'Save'; Location = '315,183'; Size = '80,28'; DialogResult = 'OK' }
$cancel = New-Object Windows.Forms.Button -Property @{ Text = 'Cancel'; Location = '405,183'; Size = '80,28'; DialogResult = 'Cancel' }
$form.Controls.AddRange(@($steps, $box, $page, $save, $cancel))
$form.AcceptButton = $save
$form.CancelButton = $cancel
# Windows hides the first window of a process whose console it was told to hide.
$form.Add_Shown({ [void][Tart.Window]::ShowWindow($form.Handle, 5); $form.Activate(); $box.Focus() })
if ($form.ShowDialog() -eq 'OK') { [Console]::Out.Write($box.Text.Trim()) }`;

/** Tests stand in for it. Gives nothing when the person closed the window. */
export const person = {
	canBeAsked: canLock,
	giveKey: (signal?: AbortSignal): Promise<string> => powershell(WINDOW, { signal }),
};

function checked(key: string): string {
	// fetch puts a header it can't send, so the whole key, in its error.
	if (!/^[\x21-\x7e]*$/.test(key)) throw new Error("the Open Cloud key has a space, a line break or another character that no key has: copy it again");
	return key;
}

/** Opened once for all who ask, as each time takes Windows a third of a second. */
let known: { saved: string; key: Promise<string> } | undefined;

export async function apiKey(): Promise<string | undefined> {
	const given = process.env.ROBLOX_API_KEY?.trim();
	if (given) return checked(given);
	const saved = existsSync(KEY_PATH) ? readFileSync(KEY_PATH, "utf8").trim() : "";
	if (!saved) return undefined;
	if (!saved.startsWith(LOCKED)) {
		// Somebody put it there by hand, or a Tart that didn't lock it yet.
		await storeApiKey(checked(saved));
		return saved;
	}
	if (known?.saved !== saved) {
		const key = unlock(saved.slice(LOCKED.length)).then(checked, () => {
			known = undefined;
			throw new Error(`the saved Open Cloud key can't be read: another Windows account or computer encrypted ${KEY_PATH}. ${howToSave()}`);
		});
		known = { saved, key };
	}
	return known.key;
}

/** Remembers a key for every later upload. */
export async function storeApiKey(key: string): Promise<string> {
	const plain = checked(key.trim());
	const saved = canLock ? LOCKED + (await lock(plain)).trim() : plain;
	replaceFile(KEY_PATH, saved, 0o600);
	known = { saved, key: Promise.resolve(plain) };
	return KEY_PATH;
}

export const howToSave = () =>
	`${person.canBeAsked ? "Call tart.key(), or run Tart's index.js with `key`: a window asks the user for it" : `Ask the user to make one at ${CREDENTIALS} and save it in ${KEY_PATH}`}, or set ROBLOX_API_KEY. Never ask for a key in the chat`;

export const ASKING = "waiting for the user to give a Roblox key in the window that opened";

/** The saved key, or a new one from the person, with what there is to say of it. */
export async function keyOrAsk(say: (what: string) => void, signal?: AbortSignal): Promise<{ key: string; news?: string }> {
	const key = await apiKey();
	if (key) return { key };
	say(ASKING);
	const news = await askForKey(signal);
	return { key: (await apiKey())!, news };
}

/** Has the person give a key, and says what Roblox makes of it. */
export async function askForKey(signal?: AbortSignal): Promise<string> {
	if (process.env.ROBLOX_API_KEY?.trim()) throw new Error("ROBLOX_API_KEY is set, and goes before any saved key. The user has to change it there, or take it away");
	if (!person.canBeAsked) throw new Error(howToSave());
	const key = checked((await person.giveKey(signal)).trim());
	if (!key) throw new Error("The user closed the window without giving a key, so nothing was saved. Don't ask again unless they want to");
	const about = await inspect(key);
	await storeApiKey(key);
	return `saved the Open Cloud key, encrypted, for every project on this computer${about}`;
}

/** https://create.roblox.com/docs/cloud/auth/api-keys */
async function inspect(key: string): Promise<string> {
	let answer: Response;
	try {
		answer = await fetch("https://apis.roblox.com/api-keys/v1/introspect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey: key }) });
	} catch {
		return ". Roblox couldn't be reached, so nobody knows yet whether it works";
	}
	if (answer.status === 429 || answer.status >= 500) return `. Roblox couldn't check it (${answer.status}), so nobody knows yet whether it works`;
	const { enabled, expired, scopes = [] } = (answer.ok ? await answer.json() : {}) as { enabled?: boolean; expired?: boolean; scopes?: { name: string; operations: string[] }[] };
	if (!enabled || expired) throw new Error(`Roblox says that key ${expired ? "has expired" : "isn't valid or is turned off"}, so it wasn't saved. ${howToSave()}`);
	const has = (name: string, operation: string) => scopes.some((scope) => scope.name === name && scope.operations.includes(operation));
	const lacks = Object.entries(WANTED).flatMap(([name, operations]) => operations.filter((operation) => !has(name, operation)).map((operation) => `${name}:${operation}`));
	return lacks.length > 0 ? `. It lacks ${lacks.join(", ")}: tell the user to add that to the key at ${CREDENTIALS}` : "";
}
