// The page that asks for the Open Cloud key, served by this process to the person's own browser.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";

export const CREDENTIALS = "https://create.roblox.com/dashboard/credentials";
const OPENERS: Partial<Record<NodeJS.Platform, string[]>> = { win32: ["rundll32", "url.dll,FileProtocolHandler"], darwin: ["open"] };

/** Tests stand in for it. When no browser opens, the address is in what the caller was told. */
export const browser = {
	open: (url: string): void => {
		const [command, ...args] = OPENERS[process.platform] ?? ["xdg-open"];
		execFile(command!, [...args, url], () => {});
	},
};
const WAITS_MS = 15 * 60_000;

const PAGE = new URL("../key-page.html", import.meta.url);
const LOGO = new URL("../../assets/logo.png", import.meta.url);

const escaped = (words: string) => words.replace(/[&<>"]/g, (sign) => `&#${sign.charCodeAt(0)};`);

function pageOf(path: string, state: "waiting" | "refused" | "saved", message = ""): string {
	const values: Record<string, string> = { path, state, message: message && `${message.charAt(0).toUpperCase()}${message.slice(1)}.`, credentials: CREDENTIALS };
	return readFileSync(PAGE, "utf8").replace(/\{\{(\w+)\}\}/g, (_, name: string) => escaped(values[name]!));
}

/** Shows the page until `take` accepts a key, and gives what there is to add about it. Nothing when the person closed the page. */
export async function askInBrowser(take: (key: string) => Promise<string>, say: (what: string) => void, signal?: AbortSignal): Promise<string | undefined> {
	// Other pages and programs can reach the port, but don't know the path.
	const path = `/${randomUUID()}`;
	const server = createServer();
	try {
		return await new Promise<string | undefined>((done, fail) => {
			const give = AbortSignal.any([AbortSignal.timeout(WAITS_MS), ...(signal ? [signal] : [])]);
			give.addEventListener("abort", () => fail(new Error("nobody gave a Roblox key in time, so nothing was saved")));
			server.on("error", fail).on("request", async (request, response) => {
				const show = (status: number, page: string, then?: () => void) =>
					response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" }).end(page, then);
				if (request.url === `${path}/logo`) return response.writeHead(200, { "content-type": "image/png" }).end(readFileSync(LOGO));
				if (request.url !== path) return show(404, "");
				if (request.method !== "POST") return show(200, pageOf(path, "waiting"));
				try {
					const key = new URLSearchParams(await text(request)).get("key")?.trim();
					if (!key) return show(204, "", () => done(undefined));
					const said = await take(key);
					show(200, pageOf(path, "saved", said), () => done(said));
				} catch (err) {
					show(200, pageOf(path, "refused", (err as Error).message));
				}
			});
			server.listen(0, "127.0.0.1", () => {
				const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
				say(`waiting for the user to give a Roblox key on the page that opened in their browser: ${url}`);
				browser.open(url);
			});
		});
	} finally {
		server.close();
		server.closeAllConnections();
	}
}
