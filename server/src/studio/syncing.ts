// tart.sync: a project served and an open window connected to it through the door in Rojo's plugin (src/rojo/Door.luau).

import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { SessionRegistry } from "../bridge/registry.js";
import type { Session } from "../bridge/session.js";
import { log } from "../config.js";
import type { CallLimits } from "../limits.js";
import { StateFile } from "../own-files.js";
import { textOf } from "../results.js";
import type { OpenedWindows } from "./opened.js";
import { nameOf } from "./place-files.js";
import { isAlive, pathKey, samePath } from "./processes.js";
import { findRojoPlugin, doorHash, restoreDoor } from "./rojo-plugin.js";
import { Servers, isWorktree, type Project, type Serving } from "./serving.js";

/** In the state folder: which project each place last synced with. */
const RECORD = "synced.json";
const CONNECTS_WITHIN_S = 20;
const LOOK_EVERY_MS = 50;

interface Synced {
	config: string;
	port: number;
}

interface Changes {
	/** Each list names only the first of so many. */
	deletes: string[];
	deleted: number;
	edits: string[];
	edited: number;
	added: number;
}

/** What the door in Rojo's plugin says. */
interface Look {
	status: "NotConnected" | "Connecting" | "Connected" | "Disconnected" | "Asking" | "Broken";
	project?: string;
	/** Of the server it is connected or connecting to. */
	address?: string;
	/** The project that this place synced with last, by Rojo's own memory. */
	before?: string;
	failure?: string;
	changes?: Changes;
}

interface Asked extends Project {
	/** The window, by its handle. */
	place?: string;
	/** Goes on even when that loses what only Studio has. */
	overwrite?: boolean;
	/** Nobody waits for it, so it gives up where it would have to ask. */
	unasked?: boolean;
}

export const syncing = {
	isAlive,
	/** How long a window has to load Rojo's plugin, as it opens or once the file has changed. */
	loadsWithinMs: 8_000,
	/** After a window closed, as one whose plugin reloads comes back. */
	unusedAfterMs: 30_000,
};

/** Not the id that all unsaved places share, nor that of a file with the name Studio gives to any new one: src/plugin/Bridge/PlaceIdentity.luau. */
const IS_ONE_PLACE = /^(\d+|file-(?!Place\d*-).+)$/;
const OWN_CONNECT = "press Connect in Rojo's panel";
const portOf = (address = "") => Number(/^https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)$/.exec(address)?.[1]);
const list = (names: string[], all: number) => names.join(", ") + (all > names.length ? ` and ${all - names.length} more` : "");

export function sayChanges({ deletes, deleted, edits, edited, added }: Changes): string {
	const parts = [added > 0 && `${added} added`, edited > 0 && `${edited} changed (${list(edits, edited)})`, deleted > 0 && `${deleted} deleted (${list(deletes, deleted)})`].filter(Boolean);
	return parts.join("; ") || "nothing had to change";
}

export class Syncing {
	private readonly synced = new StateFile<Record<string, Synced>>(RECORD, {});
	/** The projects of the chats that are open, for windows that come later. */
	private readonly wanted = new Map<string, { project: Project; chats: Set<number> }>();
	private readonly seen = new WeakSet<Session>();
	private unused?: NodeJS.Timeout;

	constructor(
		private readonly registry: SessionRegistry,
		private readonly opened: OpenedWindows,
		private readonly servers = new Servers(),
		private readonly on = syncing,
	) {
		registry.on("changed", () => this.onWindows());
	}

	private lastOf({ placeId }: Session): Synced | undefined {
		return this.synced.read()[placeId];
	}

	private remember(session: Session, project: Project, { port }: Serving): void {
		const last = this.lastOf(session);
		const isNews = last?.port !== port || !samePath(last.config, project.config);
		if (isNews && IS_ONE_PLACE.test(session.placeId)) this.synced.write({ ...this.synced.read(), [session.placeId]: { config: project.config, port } });
		this.servers.usedBy(project.config, session.sessionId);
	}

	/** Nothing when Rojo's plugin there has no door. */
	private async look(session: Session, { to, waitMs, limits }: { to?: object; waitMs?: number; limits?: CallLimits } = {}): Promise<Look | undefined> {
		// An older one takes any word it doesn't know for "stop".
		if (!/"rojo"/.test(JSON.stringify(session.tools.find(({ name }) => name === "peer")))) throw new Error("the Tart plugin in that window is too old for this. Ask the user to press Update beside Plugin in its Tart panel");
		const reply = await session.call("peer", { action: "rojo", ...(waitMs && { seconds: waitMs / 1_000 }), ...(to && { to }) }, undefined, limits);
		if (reply.isError) throw new Error(textOf(reply.content));
		// Studio leaves an empty one out.
		return (reply.structuredContent as { rojo?: Look } | undefined)?.rojo;
	}

	/** Whether this very project is what the place had last, so that its files may go in without a question. */
	private async isKnown(session: Session, project: Project, look: Look | undefined, name = nameOf(project.config)): Promise<boolean> {
		const last = this.lastOf(session);
		if (last) return samePath(last.config, project.config);
		const from = await this.opened.projectOf(session);
		if (from) return samePath(dirname(from), dirname(project.config));
		return look?.before === name && !isWorktree(project.config);
	}

	/** Waits for those on their way back, so that a lost connection never makes another window the only one. */
	private async settled(limits?: CallLimits): Promise<readonly Session[]> {
		for (;;) {
			const { open, returning, settlesAt } = this.registry.windows();
			const until = Math.max(open.length === 0 ? settlesAt : 0, ...returning.map((window) => window.until));
			if (Date.now() >= until || limits?.signal.aborted) return this.registry.all();
			await sleep(LOOK_EVERY_MS);
		}
	}

	private async pick(asked: Asked, limits?: CallLimits): Promise<Session> {
		if (asked.place !== undefined) {
			const session = this.registry.windowNamed(asked.place);
			if (!session) throw new Error(`No open window is called ${JSON.stringify(asked.place)}`);
			return session;
		}
		const all = await this.settled(limits);
		if (all.length === 0) throw new Error("No Studio window is connected to Tart");
		if (all.length === 1) return all[0]!;
		const known = await Promise.all(all.map(async (session) => this.isKnown(session, asked, await this.look(session).catch(() => undefined))));
		const [only, ...others] = all.filter((_, index) => known[index]);
		if (only && others.length === 0) return only;
		const handles = (only ? [only, ...others] : all).map((session) => this.registry.handleOf(session));
		throw new Error(`${only ? "Several open places sync with this project" : "None of the open places has synced with this project before"}, so say which: tart.place("${handles[0]}").sync(). Open: ${handles.join(", ")}`);
	}

	async sync(asked: Asked, limits?: CallLimits): Promise<string> {
		const session = await this.pick(asked, limits);
		const handle = this.registry.handleOf(session);
		let look = await this.look(session, { limits });
		if (look?.status === "Connected") {
			const last = this.lastOf(session);
			if (last && last.port === portOf(look.address) && samePath(last.config, asked.config)) return `${handle} is in sync with ${look.project} already, and gets each change to its files by itself`;
		}

		const serving = await this.servers.serve(asked);
		const served = `${serving.name} is served on port ${serving.port}`;
		look ??= await this.doorIn(session, served, limits);
		if (look.status === "Broken") throw new Error(`${served}, but Tart can't connect this version of Rojo's plugin (${look.failure}). Ask the user to ${OWN_CONNECT} in ${handle}`);
		if (look.address !== undefined && portOf(look.address) !== serving.port) {
			throw new Error(`${handle} is syncing with ${look.project ?? "a project"} at ${look.address}, and not with ${asked.config}. Ask the user whether to ${look.status === "Asking" ? "press Abort" : "press Disconnect"} in Rojo's panel there, then repeat this call`);
		}
		if (look.status === "Connected") {
			this.remember(session, asked, serving);
			return `${handle} is in sync with ${serving.name} (port ${serving.port}) already, and gets each change to its files by itself`;
		}
		return this.connect(session, asked, serving, look, limits);
	}

	private async connect(session: Session, asked: Asked, serving: Serving, before: Look, limits?: CallLimits): Promise<string> {
		const handle = this.registry.handleOf(session);
		const isKnown = await this.isKnown(session, asked, before, serving.name);
		const to = { host: "localhost", port: String(serving.port), isKnown, isSure: asked.overwrite === true, isUnasked: asked.unasked === true, withinSeconds: CONNECTS_WITHIN_S };
		const look = await this.look(session, { to, limits });
		if (look?.status === "Connected") {
			this.remember(session, asked, serving);
			return `${handle} is in sync with ${serving.name} (port ${serving.port}) now, and gets each change to its files by itself. Coming in: ${look.changes ? sayChanges(look.changes) : "nothing had to change"}`;
		}
		if (look?.status === "Asking") {
			const why = look.changes?.deleted ? "it would delete what the files don't have" : "this place hasn't synced with this project before";
			throw new Error(`${handle} isn't in sync yet, as ${why}: ${sayChanges(look.changes!)}. Rojo asks about it in Studio now. Show the user this list and ask. On their yes, repeat the call with {overwrite: true}, or they press Accept there`);
		}
		if (look?.status === "Connecting") throw new Error(`${handle} is still connecting to ${serving.name} after ${CONNECTS_WITHIN_S} s. Repeat the call to see how it went`);
		throw new Error(`Rojo couldn't sync ${handle} with ${serving.name} on port ${serving.port}: ${look?.failure ?? "somebody disconnected it"}`);
	}

	/** The door of a window that has none yet: put back if an update of Rojo's took it, or how the user gets it. */
	private async doorIn(session: Session, served: string, limits?: CallLimits): Promise<Look> {
		const rojo = findRojoPlugin();
		if (!rojo) throw new Error(`${served}, but Rojo's plugin isn't in Studio's plugins folder, so Tart can't connect the window. If the user has it from the Creator Store, ask them to ${OWN_CONNECT}. Otherwise \`rojo plugin install\` puts it there`);
		if (rojo.door !== doorHash() && !restoreDoor()) {
			throw new Error(`${served}, but Tart can't press Connect in Rojo's plugin yet. Ask the user to press Add beside Rojo in the Tart panel (Plugins tab), which lets it, then repeat this call. Or they ${OWN_CONNECT} themselves`);
		}
		const look = await this.look(session, { waitMs: this.on.loadsWithinMs, limits });
		if (look) return look;
		throw new Error(`${served}, but this window still has Rojo's plugin as it was before Tart could connect it. Ask the user to ${OWN_CONNECT}, or to restart Studio, after which Tart does it`);
	}

	/** A chat has begun in this project's folder: from now on, its places are connected without being asked to. */
	want(project: Project, chat: number): void {
		const own = pathKey(project.config);
		const chats = this.wanted.get(own)?.chats ?? new Set();
		this.wanted.set(own, { project, chats: chats.add(chat) });
		for (const session of this.registry.all()) void this.unasked(session, [project]);
	}

	private onWindows(): void {
		const come = this.registry.all().filter((session) => !this.seen.has(session));
		for (const [own, { chats }] of come.length > 0 ? this.wanted : []) {
			for (const chat of chats) if (!this.on.isAlive(chat)) chats.delete(chat);
			if (chats.size === 0) this.wanted.delete(own);
		}
		for (const session of come) {
			this.seen.add(session);
			void this.unasked(session, [...this.wanted.values()].map(({ project }) => project));
		}
		clearTimeout(this.unused);
		this.unused = setTimeout(() => {
			const open = new Set(this.registry.all().map(({ sessionId }) => sessionId));
			this.servers.endUnused((window) => open.has(window)).catch((err: Error) => log("couldn't stop a server nobody uses:", err.message));
		}, this.on.unusedAfterMs).unref();
	}

	/** Only a place that had this very project last, and never against what somebody did by hand: a sync they ended stays so. */
	private async unasked(session: Session, projects: Project[]): Promise<void> {
		const last = this.lastOf(session);
		const possible = last ? projects.filter((project) => samePath(project.config, last.config)) : projects;
		if (possible.length === 0) return;
		try {
			const look = await this.look(session, { waitMs: findRojoPlugin()?.door === undefined ? undefined : this.on.loadsWithinMs });
			const isIdle = look?.status === "NotConnected" || (look?.status === "Disconnected" && look.failure !== undefined);
			// Rojo reconnects by itself too, and would leave its question about it to somebody who may not be there.
			const isStarting = look?.status === "Connecting" || look?.status === "Asking";
			if (!look || !(isIdle || isStarting)) return;
			for (const project of possible) {
				if (!(await this.isKnown(session, project, look))) continue;
				const serving = await this.servers.serve(project);
				if (look.address !== undefined && portOf(look.address) !== serving.port) return;
				log(await this.connect(session, { ...project, unasked: true }, serving, look));
				return;
			}
		} catch (err) {
			log(`didn't sync ${session.placeName} by itself: ${(err as Error).message}`);
		}
	}
}
