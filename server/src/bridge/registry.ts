import { EventEmitter } from "node:events";
import { config, log } from "../config.js";
import type { Manifest } from "../manifest.js";
import type { ToolDefinition } from "../protocol.js";
import { Playtests } from "./playtests.js";
import type { FilesNow } from "./ready.js";
import { Session, type Connection } from "./session.js";
import { handleFor, joinToolName, sanitizeName, splitToolName, type ReturningWindow, type Windows } from "./windows.js";

export interface ExposedTool {
	/** The name the MCP client sees — bare, or place-prefixed when 2+ places are known. */
	exposedName: string;
	placeId: string;
	placeName: string;
	/** Present only while the place is connected. */
	session?: Session;
	tool: ToolDefinition;
	/** Key-sorted JSON of tool, so an unchanged definition compares equal across reconnects. */
	fingerprint: string;
}

interface Contributor {
	placeId: string;
	placeName: string;
	tools: ToolDefinition[];
	/** Distinguishes two Studio windows showing the same place. */
	discriminator: string;
	session?: Session;
}


/**
 * Live sessions keyed by sessionId — one per Studio window, so the same place open
 * twice is two sessions — merged with the disk manifest so tools stay listed while
 * their place is closed. Emits "changed" whenever the exposed list or the set of windows shifts.
 */
export class SessionRegistry extends EventEmitter {
	private readonly sessions = new Map<string, Session>();
	/** Why each open connection of a plugin of another version was refused. */
	readonly refused = new Map<object, { why: string; from: Connection }>();
	private exposed = new Map<string, ExposedTool>();
	/** By sessionId, and kept once given, so a window that reconnects is still called the same. */
	private readonly handles = new Map<string, string>();
	private readonly returning = new Map<string, ReturningWindow>();
	private settlesAt = Date.now() + config.returnMs;
	/** Before a playtest in a window: brings it up to date with the files it was opened from. See studio/opened.ts. */
	refresh: (window: Session) => Promise<FilesNow | undefined> = async () => undefined;
	private announced = "";
	private serving = 0;

	constructor(private readonly manifest: Manifest) {
		super();
		this.rebuild();
	}

	/** Windows can come from now on, which may be long after an agent's own process, that took the bridge over, has made this. */
	opened(): void {
		this.settlesAt = Date.now() + config.returnMs;
	}

	get(sessionId: string): Session | undefined {
		return this.sessions.get(sessionId);
	}

	/** Every connected window. */
	all(): Session[] {
		return [...this.sessions.values()];
	}

	add(session: Session): void {
		// A plugin reload can leave the old socket alive; evict it so it doesn't hold names.
		const previous = this.sessions.get(session.sessionId);
		if (previous) {
			// The playtests and their context are the window's, not the connection's.
			session.tests = previous.tests;
			session.context = previous.context;
			// Its socket closing ends the playtests it has.
			previous.tests = new Playtests();
			previous.dispose(`replaced by a new connection from ${session.placeName}`);
			previous.closeSocket();
		}

		this.sessions.set(session.sessionId, session);
		this.returning.delete(session.sessionId);
		// Only the window knows how a test it started is doing: it says which one it's still inside, if any.
		const { tests, testId } = session;
		for (const test of tests.live) if (test.byTart && test.id !== testId) test.end("the playtest ended");
		if (testId && !tests.get(testId)) tests.start(testId);
		this.manifest.record(session.placeId, session.placeName, session.tools);
		log(`${session.placeName} connected with ${session.tools.length} tool(s)`);
		this.rebuild();
	}

	remove(session: Session): void {
		if (this.sessions.get(session.sessionId) !== session) return;
		const window = this.windows().open.find((open) => open.handle === this.handleOf(session));
		if (window && !session.isEnding) this.returning.set(session.sessionId, { ...window, until: Date.now() + config.returnMs });
		this.sessions.delete(session.sessionId);
		log(`${session.placeName} disconnected`);
		this.rebuild();
	}

	updateTools(session: Session, tools: ToolDefinition[]): void {
		session.tools = tools;
		this.manifest.record(session.placeId, session.placeName, tools);
		log(`${session.placeName} re-registered ${tools.length} tool(s)`);
		this.rebuild();
	}

	list(): ExposedTool[] {
		return [...this.exposed.values()];
	}

	isTesting(): boolean {
		return [...this.sessions.values()].some(({ tests }) => tests.live.length > 0);
	}

	hasSessions(): boolean {
		return this.sessions.size > 0;
	}

	/** Studio's answer isn't the end of a call: an upload or a picture may still be made of it. */
	async whileServing<T>(work: Promise<T>): Promise<T> {
		this.serving += 1;
		try {
			return await work;
		} finally {
			this.serving -= 1;
		}
	}

	/** True while a call is in flight or a playtest is running, when dropping the sockets would lose work. */
	isBusy(): boolean {
		return this.serving > 0 || this.isTesting() || [...this.sessions.values()].some(({ hasPendingCalls }) => hasPendingCalls);
	}

	/** One line per window, by what a call names it. */
	describe(openedByTart: ReadonlyMap<Session, string> = new Map()): string[] {
		return [...this.sessions.values()].map((session) => {
			const peers = [session.peers.server ? "server" : "", ...session.peers.clients.map(({ player }) => `client${player}`)].filter(Boolean);
			const file = openedByTart.get(session);
			return `connected: ${this.handleOf(session)}` + (peers.length ? `, playtest [${peers.join(", ")}]` : "") + (file ? `, opened by Tart from ${file}` : "");
		});
	}

	/** Takes a name from the listing, or `<handle>__<tool>`, which means the same window however many are open. */
	resolve(name: string): ExposedTool | undefined {
		const { prefix: handle, base } = splitToolName(name);
		for (const exposed of this.exposed.values()) {
			if (exposed.session && exposed.tool.name === base && this.handleOf(exposed.session) === handle) return exposed;
		}
		return this.exposed.get(name);
	}

	/** When whichever window `name` means will have come back by. In the past if it isn't on its way. */
	expectedBy(name: string): number {
		const { prefix } = splitToolName(name);
		const back = [...this.returning.values()].filter((window) => (prefix === "" ? window.prefix === "" : window.handle === prefix || window.prefix === prefix));
		return Math.max(this.settlesAt, ...back.map(({ until }) => until));
	}

	windows(): Windows {
		const prefixes = new Map<string, string>();
		for (const { exposedName, session } of this.exposed.values()) {
			if (session) prefixes.set(session.sessionId, splitToolName(exposedName).prefix);
		}
		const open = [...this.sessions.values()]
			.sort((a, b) => a.placeId.localeCompare(b.placeId) || a.sessionId.localeCompare(b.sessionId))
			.map((session) => ({
				handle: this.handleOf(session),
				name: session.placeName,
				placeId: session.placeId,
				prefix: prefixes.get(session.sessionId) ?? "",
			}));
		const now = Date.now();
		return { open, returning: [...this.returning.values()].filter(({ until }) => until > now), settlesAt: this.settlesAt };
	}

	/** The edit session behind any session, which is where tool names and peers both live. */
	ownerOf(session: Session): Session | undefined {
		if (session.role === "plugin") return session;
		return session.linkId ? this.get(session.linkId) : undefined;
	}

	windowNamed(handle: string): Session | undefined {
		return [...this.sessions.values()].find((session) => this.handleOf(session) === handle);
	}

	handleOf({ sessionId, placeName }: Session): string {
		const known = this.handles.get(sessionId);
		if (known) return known;
		const taken = new Set(this.handles.values());
		const handle = handleFor(placeName, sessionId, (candidate) => taken.has(candidate));
		this.handles.set(sessionId, handle);
		return handle;
	}

	private contributors(): Contributor[] {
		const live: Contributor[] = [...this.sessions.values()].map((session) => ({
			placeId: session.placeId,
			placeName: session.placeName,
			tools: session.tools,
			discriminator: session.sessionId,
			session,
		}));

		const connectedPlaces = new Set(live.map((entry) => entry.placeId));
		const offline: Contributor[] = [];
		for (const [placeId, entry] of this.manifest.all()) {
			if (connectedPlaces.has(placeId)) continue;
			offline.push({
				placeId,
				placeName: entry.placeName,
				tools: entry.tools,
				discriminator: placeId,
			});
		}

		// sessions re-enter the Map at the end on reconnect, so order by place to keep the listing stable
		return [...live.sort(byPlace), ...offline.sort(byPlace)];
	}

	private rebuild(): void {
		const contributors = this.contributors();
		const prefixes = this.assignPrefixes(contributors);
		const next = new Map<string, ExposedTool>();

		for (const [index, contributor] of contributors.entries()) {
			const prefix = prefixes[index];
			const toolsByName = [...contributor.tools].sort((a, b) => a.name.localeCompare(b.name));
			for (const tool of toolsByName) {
				// Internal tools are still callable through tool/invoke; they just aren't offered.
				if (tool.tags?.internal) continue;
				const exposedName = joinToolName(prefix ?? "", tool.name);
				const fingerprint = JSON.stringify(tool, sortedKeys);
				const exposed: ExposedTool = {
					exposedName,
					placeId: contributor.placeId,
					placeName: contributor.placeName,
					// key-sorted copy, so the advertised schema bytes don't depend on plugin table order
					tool: JSON.parse(fingerprint) as ToolDefinition,
					fingerprint,
				};
				if (contributor.session) exposed.session = contributor.session;
				next.set(exposedName, exposed);
			}
		}

		const relisted = !sameListing(this.exposed, next);
		this.exposed = next;
		// One window can take another's place without a single tool name changing.
		const windows = JSON.stringify(this.windows());
		if (relisted || windows !== this.announced) this.emit("changed");
		this.announced = windows;
	}

	/** One contributor means bare names. Two or more means everything is namespaced. */
	private assignPrefixes(contributors: Contributor[]): (string | undefined)[] {
		if (contributors.length < 2) return contributors.map(() => undefined);

		const counts = new Map<string, number>();
		for (const contributor of contributors) {
			const base = sanitizeName(contributor.placeName);
			counts.set(base, (counts.get(base) ?? 0) + 1);
		}

		// Two windows on one place, or two places sharing a name, both land here.
		return contributors.map((contributor) => {
			const base = sanitizeName(contributor.placeName);
			return (counts.get(base) ?? 0) > 1 ? `${base}_${contributor.discriminator.slice(-4)}` : base;
		});
	}
}

function byPlace(a: Contributor, b: Contributor): number {
	return a.placeId.localeCompare(b.placeId) || a.discriminator.localeCompare(b.discriminator);
}

function sortedKeys(_key: string, value: unknown): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

// Order counts too: the client caches the listing as a byte prefix, so a reshuffle is a change.
function sameListing(a: Map<string, ExposedTool>, b: Map<string, ExposedTool>): boolean {
	if (a.size !== b.size) return false;
	const nextEntries = [...b.values()];
	let index = 0;
	for (const tool of a.values()) {
		const other = nextEntries[index++];
		if (!other || other.exposedName !== tool.exposedName || other.fingerprint !== tool.fingerprint) return false;
	}
	return true;
}
