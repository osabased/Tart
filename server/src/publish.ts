// tart.publish: `rojo upload` of the chat's project, run by the chat's own process, which has its folder, its tools and its key.

import { execFile } from "node:child_process";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
import { HOW_TO_SAVE, keyOrAsk } from "./key.js";
import { readJsonc } from "./rojo.js";
import { findServable } from "./studio/serving.js";

/** Tests stand in for it. */
export const rojo = { command: "rojo", args: [] as string[] };
const UPLOADED_WITHIN_MS = 15 * 60_000;
/** The first whose upload goes where Roblox documents it, and doesn't need the game's id, is 7.8.0. */
const OLDEST_ROJO = "7.8.1";
const run = promisify(execFile);

function placeOf(id: unknown): string {
	if (!/^[1-9]\d*$/.test(String(id)) || (typeof id === "number" && !Number.isSafeInteger(id))) throw new Error(`placeId has to be a number from Roblox, not ${JSON.stringify(id)}`);
	return String(id);
}

async function requireRojo(cwd: string): Promise<void> {
	const { stdout } = await run(rojo.command, [...rojo.args, "--version"], { cwd, windowsHide: true }).catch((err: NodeJS.ErrnoException & { stderr?: string }) => {
		throw new Error(err.code === "ENOENT" ? "There's no `rojo` on PATH to publish that project with" : `rojo doesn't run in ${cwd}:\n${(err.stderr || err.message).trim()}`);
	});
	const version = /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? "0";
	if (version.localeCompare(OLDEST_ROJO, "en", { numeric: true }) < 0) throw new Error(`tart.publish needs Rojo ${OLDEST_ROJO} or later, and ${cwd} has ${stdout.trim()}. Nothing was sent. With Rokit: rokit add --force rojo-rbx/rojo@${OLDEST_ROJO}`);
}

export async function publish({ project: asked, placeId, live }: Record<string, unknown>, say: (what: string) => void, signal?: AbortSignal): Promise<string> {
	const project = findServable(typeof asked === "string" ? asked : undefined)?.config;
	if (!project) throw new Error('There is no Rojo project in the folder this chat was started in, or above it. Name one: tart.publish({project: "C:/my/game", ...})');
	if (/\.rogen\.json$/i.test(project)) throw new Error(`${project} is a Rogen project, whose .project.json may be out of date. Have Rogen write it anew, then name that file as \`project\``);

	const { tree, placeId: ownPlace } = readJsonc(project) as { tree?: { $className?: unknown }; placeId?: unknown };
	// Rojo would send a model or a plugin just the same.
	if (tree?.$className !== "DataModel") throw new Error(`${project} doesn't build a whole place: its tree's $className isn't DataModel. Nothing was sent`);
	const asId = placeId ?? ownPlace;
	if (asId === undefined) throw new Error(`Which place? Pass placeId, or put "placeId" in ${basename(project)}`);
	const place = placeOf(asId);
	if (live !== true) {
		throw new Error(`Nothing was sent. This would replace all of place ${place}, live for its players, with what ${project} builds. What only Studio has, such as a map that isn't in the files, would be gone from it. Ask the user, then pass live: true`);
	}
	const cwd = dirname(project);
	await requireRojo(cwd);
	// Without one, Rojo would sign in as whoever uses Studio here.
	const { key, news } = await keyOrAsk(say, signal);
	say("publishing");

	try {
		await run(rojo.command, [...rojo.args, "upload", project, "--asset-id", place, "--api-key", key], { cwd, timeout: UPLOADED_WITHIN_MS, windowsHide: true });
	} catch (err) {
		const { stdout, stderr, killed } = err as { stdout?: string; stderr?: string; killed?: boolean };
		// Node's own message holds the whole command, so the key too.
		const said = (stderr || stdout || "it said nothing").replaceAll(key, "<key>").trim();
		if (killed) throw new Error(`rojo upload was stopped after ${UPLOADED_WITHIN_MS / 60_000} minutes, and place ${place} may have been published all the same. Look at its version history before trying again:\n${said}`);
		const refused = /invalid api key|unauthorized|forbidden|permission|scope|\b40[13]\b/i.test(said) ? `\nThe key needs universe:publish for this game, which the user can add to the key they have. For another key: ${HOW_TO_SAVE}` : "";
		throw new Error(`rojo couldn't publish to place ${place}:\n${said}${refused}`);
	}
	return `${news ? `${news}\n` : ""}published ${project} to https://www.roblox.com/games/${place}`;
}
