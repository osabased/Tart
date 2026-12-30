import { setTimeout as sleep } from "node:timers/promises";
import { watchLog } from "./log.js";
import { NotOpenedError, isAlive, isInstaller, isStudio, isWindowOf, listProcesses, openInStudio, type Started, type StudioProcess } from "./processes.js";

const LOOK_EVERY_MS = 1_000;
const UPDATED_WITHIN_MS = 180_000;
/** Between two processes of the installer there may be none. */
const INSTALLER_GONE_LOOKS = 3;

/** What it takes of the machine to open a place, for tests to stand in for. */
export const machine = { list: listProcesses, open: openInStudio, isAlive, watchLog, lookEveryMs: LOOK_EVERY_MS };
export type Machine = typeof machine;

export class SignedOutError extends NotOpenedError {}
/** Studio is up, and Tart's plugin in it isn't. */
export class NotConnectedError extends NotOpenedError {}

export interface Opening<T> {
	file: string;
	/** The process it is in already, if it is open. */
	opened?: Started;
	/** Asked once there is a process, and stands until its plugin is there, whatever process that ends up in. */
	connect: () => Promise<T>;
	/** Counts from when Studio started, and anew after an update. */
	withinMs: number;
	/** Another process has it from now on. `isUpdating` while the installer is about to open one. */
	onOpened: (opened: Started & { isUpdating?: true }) => void;
	/** Why there's no use in waiting any longer, if whoever asks can tell. Asked at every look. */
	whyNot?: () => Promise<string | undefined>;
	/** Told when it waits for something else than Studio's plugin, and when it's back to that. */
	say?: (what: string) => void;
}

/** The process in which the installer opened the place again, or undefined if it ended without. */
export async function untilUpdated(file: string, { list, lookEveryMs }: Machine = machine): Promise<Started | undefined> {
	const deadline = Date.now() + UPDATED_WITHIN_MS;
	for (let looks = 0; looks < INSTALLER_GONE_LOOKS; await sleep(lookEveryMs)) {
		const listed: StudioProcess[] = await list();
		const again = listed.find((each) => isStudio(each) && isWindowOf(each, file));
		if (again) return { id: again.id, started: again.started };
		looks = listed.some(isInstaller) ? 0 : looks + 1;
		if (Date.now() > deadline) throw new NotOpenedError("Studio is still updating itself. Try again once it's done");
	}
	return undefined;
}

/** Opens a place unless it is, and gives what `connect` does once its plugin is there. Only inside `oneStart`. */
export async function arrive<T>({ file, opened, connect, withinMs, onOpened, whyNot, say = () => {} }: Opening<T>, on: Machine = machine): Promise<T> {
	let current = opened;
	if (!current) onOpened((current = await on.open(file)));
	let trouble = on.watchLog(file, current.started);
	const connected = connect().then((answer) => ({ answer }));
	// It goes on asking when this gives up.
	connected.catch(() => {});
	for (let deadline = Date.now() + withinMs; ; ) {
		const there = await Promise.race([connected, sleep(on.lookEveryMs)]);
		if (there) return there.answer;
		const why = trouble();
		if (why === "signed out") throw new SignedOutError("Studio is signed out: sign in to Studio once, then try this again");
		if (!on.isAlive(current.id)) {
			if (why !== "updating") throw new NotOpenedError(`the Studio window of ${file} closed`);
			say("Studio is updating itself; waiting for its installer");
			onOpened({ ...current, isUpdating: true });
			onOpened((current = (await untilUpdated(file, on)) ?? (await on.open(file))));
			trouble = on.watchLog(file, current.started);
			say("Studio has updated itself; waiting for it to open the place");
			deadline = Date.now() + withinMs;
		}
		const problem = await whyNot?.();
		if (problem) throw new NotOpenedError(problem);
		if (Date.now() > deadline) throw new NotConnectedError(`${file} opened, but Tart's plugin in it didn't connect within ${Math.round(withinMs / 1000)}s, and Studio's log doesn't say why`);
	}
}
