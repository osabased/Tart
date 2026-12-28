import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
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
import { build, clearBuild, copiesOf, hashOf, putInPlace, type PlaceFile } from "./place-files.js";
import { changesIn } from "./place-changes.js";
import { endAll, isSame, isStudio, isTestOf, isTitleOf, isWindowOf, lockedBy, processOf, processesConnectedTo, removeLock, sleep, type Started, type StudioProcess } from "./processes.js";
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
	if (built) return hashOf(built) !== mine?.hash;
	return !project && mine !== undefined && hashOf(file) !== mine.hash;
}

/** Opens places in Studio windows of their own, and closes those windows and no others. */
export class OpenedWindows {
	private readonly windows = new StateFile<OpenedWindow[]>(OPENED, []);
	/** By file, for whoever wants it opened again. */
	private readonly closing = new Map<string, Promise<unknown>>();

	constructor(private readonly registry: SessionRegistry, private readonly on: StudioMachine = studio) {
		registry.refresh = (session) => this.refresh(session);
	}

	/** Replaces what is remembered of the window of `next.file`. */
	private remember(next: OpenedWindow): void {
		this.windows.write([...this.windows.read().filter(({ file }) => file !== next.file), next]);
	}

	private async forget(gone: OpenedWindow): Promise<string | undefined> {
		this.windows.write(this.windows.read().filter((each) => !isSame(each, gone)));
		for (const copy of Object.values(copiesOf(gone.file))) rmSync(copy, { force: true });
		await removeLock(gone.file);
		return gone.project === undefined ? undefined : clearBuild(gone.file, gone.hash);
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
			return (await this.asOpened(place, asked)) ?? (await this.openAnew(place, asked, say, limits));
		} finally {
			// One that failed to connect is open too.
			if (asked.by !== undefined) this.askedBy(place.file, asked.by);
		}
	}

	private openAnew(place: PlaceFile, { discard = false }: Asked, say: (what: string) => void, limits?: CallLimits): Promise<OpenedPlace> {
		// Two agents that ask for the same file get the same window, as the second only looks once the first is done.
		const work = this.registry.whileServing(this.on.oneStart(() => this.openInTurn(place, discard, say)));
		// A Studio that has been started goes on starting, and until it's up no other may.
		return limits ? untilAborted(work, limits.signal) : work;
	}

	private askedBy(file: string, chat: number): void {
		const mine = this.windows.read().find((window) => window.file === file);
		if (mine && !mine.chats?.includes(chat)) this.remember({ ...mine, chats: [...(mine.chats ?? []).filter(this.on.isAlive), chat] });
	}

	/** The window Tart opened for just this, if it's connected, which takes no look at all of Studio and no turn. */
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
		if (process.platform !== "win32" || this.windows.read().length === 0) return undefined;
		const id = await this.processOf(session);
		const mine = this.windows.read().find((window) => window.id === id);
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

	/** Has the plugin put into the window what `now` holds and it lacks, as far as that goes without opening it again. */
	private async bring(session: Session, { file }: OpenedWindow, now: string): Promise<FilesNow> {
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
		copyFileSync(now, played);
		const not = [...kept, ...others];
		return { updated, ...(not.length > 0 && { not }) };
	}

	private async openInTurn(place: PlaceFile, discard: boolean, say: (what: string) => void): Promise<OpenedPlace> {
		const { file } = place;
		await this.closing.get(file);
		const listed = (await this.on.list()).filter(isStudio);
		let kept: string | undefined;
		for (const window of this.windows.read().filter((window) => !listed.some((each) => isSame(each, window)))) {
			const saved = await this.forget(window);
			if (window.file === file) kept = saved;
		}

		const mine = this.windows.read().find((window) => window.file === file);
		const already = listed.find((each) => isWindowOf(each, file, mine));
		if (!already) return this.start(place, putInPlace(place, mine?.hash) ?? kept, say);

		if (!isOutdated(place, mine)) {
			if (place.built) clearBuild(place.built, mine!.hash);
			// It stays whose it was.
			return { handle: await this.connected(file, already, say), note: mine ? STILL_THERE : NOT_OURS };
		}
		const session = await this.sessionOf(already);
		if (session?.tests.live.length) throw this.stale(place, "a playtest is running in it. Stop that first");
		try {
			await this.end(session, mine, listed, discard);
		} catch (err) {
			throw this.stale(place, (err as Error).message);
		}
		const opened = await this.start(place, putInPlace(place), say);
		return { ...opened, note: `${place.project ? "its files" : "the file"} had changed, so the window it was open in was closed for this new one, without what was changed there; ${opened.note}` };
	}

	private stale({ file, built, project }: PlaceFile, why: string): Error {
		if (built) rmSync(built, { force: true });
		return new Error(`${basename(file)} is open, but without what ${project ?? "the file"} holds now, and that window couldn't be closed for the new one: ${why}`);
	}

	private async start({ file, project, tools }: PlaceFile, kept: string | undefined, say: (what: string) => void): Promise<OpenedPlace> {
		if (!existsSync(file)) throw new Error(`${file} is gone. Open it again`);
		const hash = hashOf(file);
		const { opened: copy } = copiesOf(file);
		mkdirSync(dirname(copy), { recursive: true });
		copyFileSync(file, copy);
		const handle = await this.connected(file, undefined, say, (opened) => this.remember({ ...opened, file, project, tools, hash }));
		return { handle, note: [kept && `what somebody had saved in the last build is in ${kept} now`, CLOSE_IT].filter(Boolean).join("; ") };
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

	/** The project that Tart built and opened this window from, if it did. */
	async projectOf(session: Session): Promise<string | undefined> {
		const windows = this.windows.read().filter(({ project }) => project);
		if (windows.length === 0) return undefined;
		const id = await this.processOf(session);
		return windows.find((window) => window.id === id)?.project;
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
		const id = await this.processOf(session);
		const mine = this.windows.read().find((window) => window.id === id);
		const work = this.registry.whileServing(this.on.list().then((listed) => this.end(session, mine, listed.filter(isStudio), discard)));
		if (mine) this.closing.set(mine.file, work.catch(() => {}));
		try {
			const kept = await work;
			return `closed ${basename(mine!.file)}; nothing that was changed in it was saved${kept ? `, but for what somebody had saved in it before: ${kept}` : ""}`;
		} finally {
			if (mine) this.closing.delete(mine.file);
		}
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
		await this.on.endAll((each) => isTest(each) || (isSame(each, mine) && isTitleOf(each.title, mine.file)), listed);
		if (this.on.isAlive(mine.id) && (await this.on.list()).some((each) => isSame(each, mine))) {
			if (session) session.isEnding = false;
			throw refuse("this window went on to another place just now");
		}
		for (const until = Date.now() + this.on.settledWithinMs; session?.isOpen && Date.now() < until; ) await sleep(20);
		return this.forget(mine);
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
