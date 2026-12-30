// tart.publish: `rojo upload` of the chat's project, run by the chat's own process, which has its folder, its tools and its key.

import { execFile } from "node:child_process";
import { basename, dirname } from "node:path";
import { apiKey, askForKey, howToSave } from "./key.js";
import { readJsonc } from "./rojo.js";
import { findServable } from "./studio/serving.js";

/** Tests stand in for it. */
export const rojo = { command: "rojo", args: [] as string[], uploadsWithinMs: 15 * 60_000 };

export const ASKING = "waiting for the user to give a Roblox key in the window that opened";

function idOf(name: string, asked: unknown, fromProject: unknown): string | undefined {
	const id = asked ?? fromProject;
	if (id === undefined) return undefined;
	if (!/^[1-9]\d*$/.test(String(id)) || (typeof id === "number" && !Number.isSafeInteger(id))) throw new Error(`${name} has to be a number from Roblox, not ${JSON.stringify(id)}`);
	return String(id);
}

export async function publish({ project: asked, placeId, universeId, live }: Record<string, unknown>, say: (what: string) => void = () => {}, signal?: AbortSignal): Promise<string> {
	const project = findServable(typeof asked === "string" ? asked : undefined, undefined, "tart.publish")?.config;
	if (!project) throw new Error('There is no Rojo project in the folder this chat was started in, or above it. Name one: tart.publish({project: "C:/my/game", ...})');
	if (/\.rogen\.json$/i.test(project)) throw new Error(`${project} is a Rogen project, whose .project.json may be out of date. Have Rogen write it anew, then name that file as \`project\``);

	const { tree, placeId: ownPlace, gameId } = readJsonc(project) as { tree?: { $className?: unknown }; placeId?: unknown; gameId?: unknown };
	// Rojo would send a model or a plugin just the same.
	if (tree?.$className !== "DataModel") throw new Error(`${project} doesn't build a whole place: its tree's $className isn't DataModel. Nothing was sent`);
	const place = idOf("placeId", placeId, ownPlace);
	if (!place) throw new Error(`Which place? Pass placeId, or put "placeId" in ${basename(project)}`);
	// The project's own game is only known to hold the project's own place.
	const universe = idOf("universeId", universeId, place === String(ownPlace) ? gameId : undefined);
	if (live !== true) {
		throw new Error(`Nothing was sent. This would replace all of place ${place}, live for its players, with what ${project} builds. What only Studio has, such as a map that isn't in the files, would be gone from it. Ask the user, then pass live: true`);
	}
	// Without one, Rojo would sign in as whoever uses Studio here.
	let key = await apiKey();
	let saved = "";
	if (!key) {
		say(ASKING);
		saved = `${await askForKey(signal)}\n`;
		key = (await apiKey())!;
		say("publishing");
	}

	// The underscores are what every version takes.
	const args = [...rojo.args, "upload", project, "--asset_id", place, "--api_key", key, ...(universe ? ["--universe_id", universe] : [])];
	await new Promise<void>((done, fail) => {
		execFile(rojo.command, args, { cwd: dirname(project), timeout: rojo.uploadsWithinMs, windowsHide: true }, (err, stdout, stderr) => {
			if (!err) return done();
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return fail(new Error("There's no `rojo` on PATH to publish that project with"));
			// Node's own message holds the whole command, so the key too.
			const said = (stderr || stdout || "it said nothing").replaceAll(key, "<key>").trim();
			if (err.killed) return fail(new Error(`rojo upload was stopped after ${rojo.uploadsWithinMs / 60_000} minutes, and place ${place} may have been published all the same. Look at its version history before trying again:\n${said}`));
			const hint = /--universe_id must be/.test(said) ? `\nThis Rojo needs the game's id too: pass universeId, which is game.GameId in Studio, or put "gameId" in ${basename(project)}` : "";
			const refused = /invalid api key|unauthorized|forbidden|permission|scope|\b40[13]\b/i.test(said) ? `\nThe key needs universe:publish for this game, or universe-places:write with a Rojo before 7.8. The user can add that to the key they have. For another key: ${howToSave()}` : "";
			fail(new Error(`rojo couldn't publish to place ${place}:\n${said}${hint}${refused}`));
		});
	});
	return `${saved}published ${project} to https://www.roblox.com/games/${place}`;
}
