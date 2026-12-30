import type { Session } from "./session.js";

/**
 * Picks the DataModel a call belongs to.
 *
 * One Studio window is several live sessions once a playtest starts: the edit DataModel, the test
 * server, and one per test client. They all run the same plugin and know the same tools, so a tool
 * name doesn't say where it should run — the `context` argument does.
 */

export interface Routed {
	target?: Session;
	problem?: string;
}

const NO_PLAYTEST = 'no playtest is running. Start one with playtest({action:"start"}), or use run_timeline, which starts and stops its own.';

/** On devices it is a player's view that is wanted, and only a client has one. During a playtest there is no other: Studio draws no edit view. */
export function contextOf(name: string, args: Record<string, unknown>, plugin?: Session): unknown {
	if (args.context !== undefined || !name.endsWith("capture_view")) return args.context;
	const test = plugin?.tests.about(undefined);
	return args.devices || (test?.live && test.clients.length > 0) ? "client" : undefined;
}

/** `about` is the playtest it is for, when that isn't whichever is current. Finds nothing, and no problem either, when the window's connection drops meanwhile. */
export async function routeFor(plugin: Session, name: string, args: Record<string, unknown>, signal?: AbortSignal, about?: string): Promise<Routed> {
	const { player } = args;
	const context = contextOf(name, args, plugin);
	if (context === undefined || context === "plugin" || context === "edit") return { target: plugin };
	if (context !== "server" && context !== "client") return { problem: `context must be plugin, server or client — got "${String(context)}"` };
	const test = plugin.tests.about(about);
	const isNamed = context === "client" && typeof player === "string" && !/^\d+$/.test(player);
	const number = typeof player === "string" ? Number(player) : (player ?? undefined);
	if (context === "client" && !isNamed && number !== undefined && !Number.isInteger(number)) {
		return { problem: `player is a test client's number, 1 for the first, or its player's name, not ${JSON.stringify(player)}` };
	}
	const found = test?.live ? await (isNamed ? test.called(player, signal) : test.peer(context, number as number | undefined, signal)) : undefined;
	if (!plugin.isOpen) return {};
	if (!test?.live || found === undefined) return { problem: about === undefined ? NO_PLAYTEST : "the playtest this call was about has ended" };
	return typeof found === "string" ? { problem: found } : { target: found };
}
