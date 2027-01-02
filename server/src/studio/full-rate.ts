import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Playtest } from "../bridge/playtest.js";
import type { SessionRegistry } from "../bridge/registry.js";
import type { Session } from "../bridge/session.js";
import { config } from "../config.js";
import { withNotice } from "./recording.js";
import { StudioServer, TURN_IT_ON, isTurnedOff } from "./studio-server.js";

const RETRY_AFTER_MS = 300_000;

/** Playtests that are at the full rate, which they keep to their end. */
const lifted = new WeakSet<Playtest>();
/** Windows that couldn't be asked, which takes seconds to find out. */
const failed = new WeakMap<Session, { why: string; until: number }>();

/** Calls that time frames, by id, each with why the limit of the playtest it uses couldn't be lifted. */
const timing = new Map<string, { problem?: string }>();

const openIn = ({ tests }: Session): Playtest | undefined => (tests.current?.live ? tests.current : undefined);

/** Whether what a call says depends on the frame rate: a timeline's does when its code profiles. */
export const timesFrames = (tool: string, args: Record<string, unknown>): boolean => tool === "profile_scripts" || (tool === "run_timeline" && /\b(Profile|LibMP)\b/.test(JSON.stringify(args)));

/** Gives why it can't be done, when it can't. */
async function lift(registry: SessionRegistry, window: Session, test: Playtest): Promise<string | undefined> {
	if (lifted.has(test)) return undefined;
	if (isTurnedOff()) return `Studio's own server is off. ${TURN_IT_ON}`;
	const before = failed.get(window);
	if (before && Date.now() < before.until) return before.why;
	let studio: StudioServer | undefined;
	try {
		studio = await (test.studios > 0 ? StudioServer.connectTo(test) : StudioServer.connect(window, registry));
		await studio.call("get_studio_state", {});
		lifted.add(test);
		return undefined;
	} catch (err) {
		const why = (err as Error).message;
		if (test.live) failed.set(window, { why, until: Date.now() + RETRY_AFTER_MS });
		return why;
	} finally {
		void studio?.close();
	}
}

/** Before a new playtest counts as connected, so what started it measures at the full rate from the first frame. */
export async function liftAtStart(registry: SessionRegistry, window: Session, test: Playtest): Promise<void> {
	const call = test.by === undefined ? undefined : timing.get(test.by);
	if (call) call.problem = await lift(registry, window, test);
}

/**
 * Runs a call that times frames, in the playtest that is open or in the one it starts. Studio draws a window without the
 * focus at a quarter of its rate, until its own MCP server is called. That lasts to the end of the playtest. Each side of
 * one with several players is a Studio of its own, with a limit of its own.
 */
export async function atFullRate(registry: SessionRegistry, window: Session, id: string, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
	const before = openIn(window);
	if (!config.fullRate || (before && lifted.has(before))) return run();
	const call = { problem: before && (await lift(registry, window, before)) };
	timing.set(id, call);
	const reply = await run().finally(() => timing.delete(id));
	if (call.problem !== undefined) return withNotice(reply, `Studio draws at a quarter of its frame rate while its window isn't in front, and Tart couldn't lift that: ${call.problem}`);
	// A person may be playing in it, so Tart doesn't end it by itself. The reply of a call that started one says that it is open.
	return before?.byTart && before.live ? withNotice(reply, "Studio now stays at its full frame rate, also in the background, until this playtest ends. Stop it when you're done") : reply;
}
