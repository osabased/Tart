import { copyFileSync, existsSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { SessionRegistry } from "../bridge/registry.js";
import type { Connection, Session } from "../bridge/session.js";
import { log } from "../config.js";
import { changesInFiles, type FilesNow } from "../bridge/ready.js";
import { untilAborted, type CallLimits } from "../limits.js";
import { textOf } from "../results.js";
import { StateFile } from "../own-files.js";
import { findTartPlugins, pluginsFolder } from "../plugin-update.js";
import { borrowed } from "../studio-settings.js";
import { NotConnectedError, arrive, machine } from "./arrival.js";
import { build, clearBuild, copiesOf, hashOf, keepOpened, putInPlace, type PlaceFile } from "./place-files.js";
import { changesIn } from "./place-changes.js";
import { endAll, isSame, isStudio, isTestOf, isTitleOf, isWindowOf, lockedBy, processOf, processesConnectedTo, removeLock, type Started, type StudioProcess } from "./processes.js";
import { oneStart } from "./starts.js";

/** A window that Tart opened. */
interface OpenedWindow extends Started {
	file: string;
	/** Of the file as it was opened. */
	hash: string;
	/** What the file was built from. Only such a file is Tart's to remove. */
	project?: string;
	tools?: string;
	/** The processes of the chats that asked for it. */
	chats?: number[];
}

/** How a chat asks for a window. */
interface Asked {
	/** Closes an outdated one even if somebody changed it by hand. */
	discard?: boolean;
	/** The chat's process. */
	by?: number;
}

export interface OpenedPlace {
	handle: string;
	/** What an agent wouldn't guess of how it got there. */
	note?: string;
}

/** What closing does to the machine and asks of it, for tests to stand in for. */
export const studio = {
	...machine,
	endAll,
	connectedTo: processesConnectedTo,
	oneStart,
	connectWithinMs: 90_000,
	/** For a window that shows its place, when there is no plugin of Tart's to be found. */
	noPluginMs: 10_000,
	settledWithinMs: 5_000,
	unlockWaitMs: 50,
};
export type StudioMachine = typeof studio;

/** In the state folder: which windows Tart opened. */
export const OPENED = "opened-windows.json";
const STILL_THERE = "it was open already, and whatever was changed in it is still there";
const CLOSE_IT = "close() it when you are done, unless the user is to look at it. Edit your files with it open: each playtest runs the scripts as they are by then";
// Tart can't tell a chat that ended from one that comes back, nor whether the user wants to see what was made there.
const LEFT = "; the chat that asked for it is gone, so ask the user whether to close() it";
const NOT_OURS = "somebody else had it open already, so Tart won't close it";

/** Whether what is to be opened has changed since Tart opened its window. Only a new build says so of a project: a build that differs from what it was is somebody's save. */
function isOutdated({ file, built, project }: PlaceFile, mine: OpenedWindow | undefined): boolean {
	// The files may be what they were again, but the window was brought up to others since.
	if (mine && (built || !project) && existsSync(copiesOf(file).played)) return true;
	if (built) return hashOf(built) !== mine?.hash;
	return !project && mine !== undefined && hashOf(file) !== mine.hash;
}

/** Opens places in Studio windows of their own, and closes those windows and no others. */
export class OpenedWindows {
	private readonly windows = new StateFile<OpenedWindow[]>(OPENED, []);
	/** By file: the end of what was last asked for its window. */
	private readonly turns = new Map<string, Promise<void>>();

	constructor(private readonly registry: SessionRegistry, private readonly on: StudioMachine = studio) {
		registry.refresh = (session) => this.refresh(session);
	}

	/** Replaces what is remembered of the window of `next.file`. */
	private remember(next: OpenedWindow): void {
		this.windows.write([...this.windows.read().filter(({ file }) => file !== next.file), next]);
	}

	/** One after another for each file, or one would remove what another just put there. An open takes its turn among the starts first. */
	private inTurn<T>(file: string, work: () => Promise<T>): Promise<T> {
		const result = (this.turns.get(file) ?? Promise.resolve()).then(work);
		const done = () => {
			if (this.turns.get(file) === over) this.turns.delete(file);
		};
		const over = result.then(done, done);
		this.turns.set(file, over);
		return result;
	}

	/** Whether a Studio other than `gone` has the file open, as when the person opened it themselves. */
	private async isOpenElsewhere(file: string, gone: Started | undefined, listed: readonly StudioProcess[]): Promise<boolean> {
		const holder = lockedBy(file);
		if (holder === undefined || !this.on.isAlive(holder)) return false;
		// Something that is no Studio may have the number by now.
		const isIn = (all: readonly StudioProcess[]) => all.some((each) => each.id === holder && isStudio(each) && !(gone && isSame(each, gone)));
		return isIn(listed) || isIn(await this.on.list());
	}

	private isKnown(window: OpenedWindow): boolean {
		return this.windows.read().some((each) => isSame(each, window));
	}

	/** Cleans up after a window that has ended, in its file's turn. Gives where it kept what somebody had saved over a build. */
	private async forget(gone: OpenedWindow, listed: readonly StudioProcess[]): Promise<string | undefined> {
		const { file, project, hash } = gone;
		let kept: string | undefined;
		try {
			if (!this.isKnown(gone) || (await this.isOpenElsewhere(file, gone, listed))) return undefined;
			for (const copy of Object.values(copiesOf(file))) rmSync(copy, { force: true });
			await removeLock(file, lockedBy(file), this.on.unlockWaitMs).catch((err: Error) => log(`${file}.lock stays: ${err.message}`));
			if (await this.isOpenElsewhere(file, gone, listed)) return undefined;
			// At once and last, so that the next open finishes what is cut short, and tells of what it kept.
			kept = project === undefined ? undefined : clearBuild(file, hash);
			this.windows.write(this.windows.read().filter((each) => !isSame(each, gone)));
		} catch (err) {
			log(`the next open cleans up after the window of ${file}: ${(err as Error).message}`);
		}
		return kept;
	}

	/** For tart.status(): what each connected window was opened from, and those that aren't connected. */
	async describe(): Promise<{ opened: Map<Session, string>; others: string[] }> {
		const windows = this.windows.read().filter(({ id }) => this.on.isAlive(id));
		const from = ({ file, project, chats }: OpenedWindow) => `${project ?? file}${chats && !chats.some(this.on.isAlive) ? LEFT : ""}`;
		const opened = new Map<Session, string>();
		const others: string[] = [];
		for (const window of windows) {
			const session = await this.sessionOf(window);
			if (session) opened.set(session, from(window));
			else others.push(`opened by Tart, not connected: ${from(window)} (process ${window.id})`);
		}
		return { opened, others };
	}

	async open(place: PlaceFile, asked: Asked, say: (what: string) => void, limits?: CallLimits): Promise<OpenedPlace> {
		if (process.platform !== "win32") throw new Error("Tart can open and close Studio windows on Windows only. Ask the user to open the place");
		// Asked again after the bridge was lost: its build is where Studio opens it already.
		if (place.built && !existsSync(place.built)) place = { ...place, built: undefined };
		try {
			const work = this.registry.whileServing(this.inTurn(place.file, () => this.asOpened(place, asked)).then((found) => found ?? this.openAnew(place, asked, say)).catch((err) => {
				if (place.built) rmSync(place.built, { force: true });
				throw err;
			}));
			// A Studio that has been started goes on starting, and until it's up no other may.
			return await (limits ? untilAborted(work, limits.signal) : work);
		} finally {
			// One that failed to connect is open too.
			if (asked.by !== undefined) this.askedBy(place.file, asked.by);
		}
	}

	private openAnew(place: PlaceFile, { discard = false }: Asked, say: (what: string) => void): Promise<OpenedPlace> {
		// Two agents that ask for the same file get the same window, as the second only looks once the first is done.
		return this.on.oneStart(() => this.inTurn(place.file, () => this.openInTurn(place, discard, say)));
	}

	private askedBy(file: string, chat: number): void {
		const mine = this.windows.read().find((window) => window.file === file);
		if (mine && !mine.chats?.includes(chat)) this.remember({ ...mine, chats: [...(mine.chats ?? []).filter(this.on.isAlive), chat] });
	}

	/** The window Tart opened for just this, if it's connected, which takes no look at all of Studio and no turn among the starts. */
	private async asOpened(place: PlaceFile, { discard }: Asked): Promise<OpenedPlace | undefined> {
		const { file, built } = place;
		const mine = this.windows.read().find((window) => window.file === file);
		if (!mine || lockedBy(file) !== mine.id) return undefined;
		const session = await this.sessionOf(mine);
		if (!session || session.isEnding) return undefined;
		const handle = this.registry.handleOf(session);
		if (!isOutdated(place, mine)) {
			if (built) clearBuild(built, mine.hash);
			return { handle, note: STILL_THERE };
		}
		// A test that is running has the old files, and a window that is to lose what was changed in it has to go.
		if (discard || session.tests.live.length > 0) return undefined;
		const { updated, not, unknown } = await this.bring(session, mine, built ?? file);
		if (not || unknown) return undefined;
		if (built) rmSync(built, { force: true });
		return { handle, note: updated === 0 ? STILL_THERE : `it was open already and got ${changesInFiles(updated)}. Whatever else was changed in it is still there` };
	}

	/** Before a playtest in a window: has it play its files as they are now, or gives what it won't have of them. Nothing for a window that isn't Tart's. */
	async refresh(session: Session): Promise<FilesNow | undefined> {
		const mine = await this.windowOf(session);
		if (!mine) return undefined;
		const { file, project, tools } = mine;
		const from = project ?? file;
		if (!existsSync(from)) return { updated: 0, unknown: `${from} is gone` };
		const now = project ? (await build(project, tools)).built! : file;
		try {
			// After an update the window may still lack what couldn't be brought over, which each test has to say.
			if (hashOf(now) === mine.hash && !existsSync(copiesOf(file).played)) return undefined;
			return await this.bring(session, mine, now);
		} finally {
			if (project) rmSync(now, { force: true });
		}
	}

	/** Has `save` write a window's file, unless that would lose what somebody else wrote there, and goes on from what it holds then. */
	async whileSaving<T>(session: Session, save: () => Promise<T>): Promise<T> {
		const file = (await this.windowOf(session))?.file;
		if (file === undefined) return save();
		return this.inTurn(file, async () => {
			const mine = this.windows.read().find((window) => window.file === file);
			if (!mine) return save();
			if (mine.project) throw new Error(`this window is a build of ${mine.project}, which every open makes anew. Change the project's files instead, or export_rbxm what was made here`);
			const { played } = copiesOf(file);
			const now = hashOf(file);
			if (now !== mine.hash && !(existsSync(played) && hashOf(played) === now)) throw new Error(`${file} was changed since it was opened here, and saving would lose that. Ask the user which one to keep`);
			const saved = await save();
			this.remember({ ...mine, hash: keepOpened(file) });
			return saved;
		});
	}

	/** Has the plugin put into the window what `now` holds and it lacks, as far as that goes without opening it again. */
	private async bring(session: Session, { file, hash }: OpenedWindow, now: string): Promise<FilesNow> {
		const { opened, played } = copiesOf(file);
		let changes;
		try {
			changes = changesIn(opened, existsSync(played) ? played : undefined, now);
		} catch (err) {
			return { updated: 0, unknown: (err as Error).message };
		}
		const { scripts, others } = changes;
		if (scripts.length === 0) return { updated: 0, ...(others.length > 0 && { not: others }) };
		const reply = await this.registry.whileServing(session.call("peer", { action: "update", changes: scripts }));
		if (reply.isError) throw new Error(textOf(reply.content));
		const { updated, kept } = reply.structuredContent as { updated: number; kept: string[] };
		const not = [...kept, ...others];
		// Back at what it was opened with, there is nothing to say of it, unless it lacks some of that.
		if (hashOf(now) !== hash) copyFileSync(now, played);
		else if (not.length === 0) rmSync(played, { force: true });
		return { updated, ...(not.length > 0 && { not }) };
	}

	private async openInTurn(place: PlaceFile, discard: boolean, say: (what: string) => void): Promise<OpenedPlace> {
		const saved: string[] = [];
		const keep = (name: string, kept: string | undefined) => void (kept && saved.push(`what somebody had saved in ${name} is in ${kept} now`));
		try {
			const { handle, note } = await this.openKeeping(place, discard, say, keep);
			return { handle, note: [...saved, note].join("; ") };
		} catch (err) {
			// Nobody would be told later.
			if (saved.length > 0) (err as Error).message += `. And ${saved.join("; ")}`;
			throw err;
		}
	}

	private async openKeeping(place: PlaceFile, discard: boolean, say: (what: string) => void, keep: (name: string, kept: string | undefined) => void): Promise<OpenedPlace> {
		const { file } = place;
		const listed = (await this.on.list()).filter(isStudio);
		const isGone = (window: Started) => !listed.some((each) => isSame(each, window)) || !this.on.isAlive(window.id);
		for (const window of this.windows.read()) {
			if (window.file !== file && isGone(window)) keep(basename(window.file), await this.inTurn(window.file, () => this.forget(window, listed)));
		}

		const known = this.windows.read().find((window) => window.file === file);
		if (known && isGone(known)) keep("the last build", await this.forget(known, listed));
		const mine = known && !isGone(known) ? known : undefined;
		const already = listed.find((each) => isWindowOf(each, file, mine) && !isGone(each));
		const startNew = async (was?: string) => {
			if (place.built && (await this.isOpenElsewhere(file, known, listed))) throw this.stale(place, "somebody else has just opened it, so only the user can");
			keep("the last build", putInPlace(place, was));
			return this.start(place, say);
		};
		if (!already) return startNew(known?.hash);

		if (!isOutdated(place, mine)) {
			if (place.built) clearBuild(place.built, mine!.hash);
			// It stays whose it was.
			return { handle: await this.connected(file, already, say), note: mine ? STILL_THERE : NOT_OURS };
		}
		const session = await this.sessionOf(already);
		if (session?.tests.live.length) throw this.stale(place, "a playtest is running in it. Stop that first");
		try {
			keep("the last build", await this.end(session, mine, listed, discard));
		} catch (err) {
			throw this.stale(place, (err as Error).message);
		}
		const opened = await startNew(mine?.hash);
		return { ...opened, note: `${place.project ? "its files" : "the file"} had changed, so the window it was open in was closed for this new one, without what was changed there; ${opened.note}` };
	}

	private stale({ file, project }: PlaceFile, why: string): Error {
		return new Error(`${basename(file)} is open, but without what ${project ?? "the file"} holds now, and that window couldn't be closed for the new one: ${why}`);
	}

	private async start({ file, project, tools }: PlaceFile, say: (what: string) => void): Promise<OpenedPlace> {
		if (!existsSync(file)) throw new Error(`${file} is gone. Open it again`);
		const hash = keepOpened(file);
		const handle = await this.connected(file, undefined, say, (opened) => this.remember({ ...opened, file, project, tools, hash }));
		return { handle, note: CLOSE_IT };
	}

	/** The window's handle, once its plugin is there. */
	private async connected(file: string, opened: Started | undefined, say: (what: string) => void, onOpened: (opened: Started) => void = () => {}): Promise<string> {
		say("waiting for Studio");
		let current = opened;
		let isOver = false;
		let shownAt: number | undefined;
		const connect = async (): Promise<Session> => {
			for (;;) {
				const session = current && (await this.sessionOf(current));
				if (session || isOver) return session as Session;
				await this.changed(this.on.lookEveryMs);
			}
		};
		const whyNot = async () => {
			const refused = await this.refusalOf(current!);
			if (refused) return `${basename(file)} opened, but ${refused}`;
			if (findTartPlugins().length > 0) return undefined;
			shownAt ??= lockedBy(file) === current!.id ? Date.now() : undefined;
			return shownAt && Date.now() - shownAt > this.on.noPluginMs ? `${basename(file)} opened, but Tart's plugin isn't in ${pluginsFolder()}. Ask the user to install it (Tart's README says how), then repeat this call` : undefined;
		};
		const take = (next: Started) => {
			current = next;
			onOpened({ id: next.id, started: next.started });
		};
		try {
			const session = await arrive({ file, opened, connect, withinMs: this.on.connectWithinMs, onOpened: take, whyNot, say }, this.on);
			return this.registry.handleOf(session);
		} catch (err) {
			if (err instanceof NotConnectedError) err.message += ". The window stays open: ask the user to press Connect in its Tart panel (Plugins tab), then repeat this call";
			throw err;
		} finally {
			isOver = true;
		}
	}

	private changed(withinMs: number): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.registry.off("changed", done);
				resolve();
			};
			const timer = setTimeout(done, withinMs);
			this.registry.once("changed", done);
		});
	}

	private processOf({ from }: { from?: Connection }): Promise<number | undefined> {
		return processOf(from, this.on.connectedTo);
	}

	private async sessionOf({ id }: Started): Promise<Session | undefined> {
		return this.inProcess(id, this.registry.all());
	}

	/** The window Tart opened that this is, if it did. */
	private async windowOf(session: Session): Promise<OpenedWindow | undefined> {
		if (process.platform !== "win32" || this.windows.read().length === 0) return undefined;
		const id = await this.processOf(session);
		return this.windows.read().find((window) => window.id === id);
	}

	/** The project that Tart built and opened this window from, if it did. */
	async projectOf(session: Session): Promise<string | undefined> {
		return (await this.windowOf(session))?.project;
	}

	/** Why the plugin in that process was turned away, if it was. */
	private async refusalOf({ id }: Started): Promise<string | undefined> {
		return (await this.inProcess(id, [...this.registry.refused.values()]))?.why;
	}

	private async inProcess<T extends { from?: Connection }>(id: number, connected: readonly T[]): Promise<T | undefined> {
		// At the same time, so that Windows is asked once for all of them.
		const processes = await Promise.all(connected.map((each) => this.processOf(each)));
		return connected[processes.indexOf(id)];
	}

	/** Ends a window that Tart opened, and says so. */
	async close(session: Session, discard: boolean): Promise<string> {
		const mine = await this.windowOf(session);
		const end = async () => {
			// Somebody else closed it, or opened it anew, while this waited for its turn.
			if (mine && !this.isKnown(mine) && !this.on.isAlive(mine.id)) return undefined;
			return this.end(session, mine, (await this.on.list()).filter(isStudio), discard);
		};
		const kept = await this.registry.whileServing(mine ? this.inTurn(mine.file, end) : end());
		return `closed ${basename(mine!.file)} without saving${kept ? `. What somebody had saved in it before is in ${kept}` : ""}`;
	}

	/**
	 * Every fact has to say that this is the window Tart opened and that it still shows what it was opened with: the
	 * connection's other end, the process's number and start, its title, and Studio's lock on the file.
	 */
	private async end(session: Session | undefined, mine: OpenedWindow | undefined, listed: StudioProcess[], discard: boolean): Promise<string | undefined> {
		const refuse = (why: string) => new Error(`${why}, so Tart won't close it: only the user can`);
		if (!mine) throw refuse("Tart didn't open this window");
		const window = listed.find((each) => isSame(each, mine));
		if (!window) throw refuse("the window Tart opened with that file is gone, and this is another one");
		if (session && (await this.processOf(session)) !== mine.id) throw refuse("this isn't surely the window that Tart opened");
		if (!isTitleOf(window.title, mine.file) || (lockedBy(mine.file) ?? mine.id) !== mine.id) throw refuse(`this window shows ${window.title || "something else"} by now, and not ${mine.file}`);
		if (!discard) {
			const why = await this.whyKeep(session);
			if (why) throw new Error(`${why}. Closing would lose what isn't saved, so ask the user first. close({discard: true}) closes it anyway`);
		}
		if (session) await this.endTests(session);

		// Its tests' server and clients outlive it.
		const isTest = ({ command }: StudioProcess) => isTestOf(command, mine.file) === true && Number(/-editpid (\d+)/i.exec(command)?.[1] ?? mine.id) === mine.id;
		if (session) session.isEnding = true;
		try {
			await this.on.endAll((each) => isTest(each) || (isSame(each, mine) && isTitleOf(each.title, mine.file)), listed);
			if (this.on.isAlive(mine.id) && (await this.on.list()).some((each) => isSame(each, mine))) throw refuse("this window went on to another place just now");
		} catch (err) {
			if (session) session.isEnding = false;
			throw err;
		}
		for (const until = Date.now() + this.on.settledWithinMs; session?.isOpen && Date.now() < until; ) await sleep(20);
		return this.forget(mine, listed);
	}

	/** Why the person may want the window, or undefined when nobody but Tart has touched it. */
	private async whyKeep(session: Session | undefined): Promise<string | undefined> {
		if (!session) return "Its plugin isn't connected, so nobody can tell whether it was changed by hand";
		if (session.tests.live.some(({ byTart }) => !byTart)) return "Somebody is playtesting in it";
		const reply = await session.call("peer", { action: "others did" }).catch(() => undefined);
		const what = reply?.isError ? undefined : (reply?.structuredContent as { what?: unknown } | undefined)?.what;
		if (what === false) return undefined;
		return typeof what === "string" ? `It was changed by someone or something other than Tart: ${what}` : "It didn't answer whether it was changed by hand";
	}

	/** From inside, so that what they borrowed of Studio's settings is put back and saved. */
	private async endTests({ tests }: Session): Promise<void> {
		for (const test of tests.live) {
			const problem = await test.stop();
			if (problem) log(`closing a window with a playtest that didn't end: ${problem}`);
		}
		for (const until = Date.now() + borrowed.savedWithinMs + 1_000; Object.keys(borrowed.read()).length > 0 && Date.now() < until; ) await sleep(50);
	}
}
