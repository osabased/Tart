import { GameErrors } from "./game-errors.js";
import type { LinkedSocket } from "./links.js";
import type { FilesNow, Ready } from "./ready.js";
import { Session } from "./session.js";
import { textOf } from "../results.js";
import type { Recording } from "../studio/recording.js";

export interface PeerWait {
	connected: boolean;
	/** Why not, when it isn't. */
	reason?: string;
	/** When clients were asked for: the one a call that names none reaches. */
	player?: number;
}

/** A solo test attaches in a second or two; a cold launch of 8 clients runs close to a minute. */
const BOOT_MS = { solo: 20_000, multiplayer: 90_000 };
/** How long a DataModel that dropped out, or that Studio has just linked, may take to say hello. */
const REJOIN_MS = 10_000;
/** Studio unlinks a finished test's last DataModel within a second. */
const CLOSING_MS = 5_000;
const STOP_TIMEOUT_MS = 30_000;

const NAME_CODE = 'local players = game:GetService("Players") while not players.LocalPlayer do task.wait() end return players.LocalPlayer.Name';

/** Empty for one that can't say. */
async function nameOf(client: Session): Promise<string> {
	const reply = await client.call("run_luau", { code: NAME_CODE, format: "json", _quiet: true }).catch(() => undefined);
	const value = reply?.structuredContent?.value;
	return typeof value === "string" && !reply?.isError ? value : "";
}

/**
 * One playtest, from start to end. Everything that asks about it (status, waiting, stopping, routing, a timeline
 * deciding whether to reuse it) asks this.
 *
 * It is over when Studio has unlinked the last of its DataModels, however it was ended. One that Tart
 * started also waits for Studio's own call to return, because until then Studio won't start another.
 */
export class Playtest {
	server?: Session;
	/** Those that are open, by number. */
	readonly clients: Session[] = [];
	/** What its game threw. Still there once it's over, for the reply that ended it. */
	readonly errors = new GameErrors();
	/** Set once it's over, to what ended it. */
	ended?: string;
	/** The call that started it, whose reply says how long it took to be ready. */
	by?: string;
	/** Set once it could be played, if that was waited for. */
	ready?: Ready;
	files?: FilesNow;
	/** Until a reply has given its video. */
	recording?: Recording;
	private readonly links = new Set<LinkedSocket>();
	/** Its server is gone or Studio says it's done, so nothing new joins it and the rest will follow. */
	private closingSince?: number;
	/** What the window said ended it. */
	private reported?: string;
	private startedAt = Date.now();
	/** When whoever is still missing isn't coming. The one deadline for everyone who waits on this test. */
	private upBy = Date.now() + BOOT_MS.solo;
	private launching?: number;
	private showsVariables = false;
	/** Every number a client of it has had, some of them perhaps on an earlier connection of its window. */
	private readonly used = new Set<number>();
	/** Those whose DataModel is gone. */
	private readonly left = new Set<number>();
	/** Its window has come back, and is still naming the DataModels it has linked. */
	private linking = false;
	private hadServer = false;
	private readonly watchers = new Set<() => void>();

	constructor(
		readonly byTart: boolean,
		/** Unknown until a DataModel of one that a person started has said it. */
		public id?: string,
	) {}

	get live(): boolean {
		return this.ended === undefined;
	}

	/** Whether its errors would have come with their variables, had they been asked for. */
	get couldShowVariables(): boolean {
		return this.byTart && this.launching === 1 && !this.showsVariables && process.platform === "win32";
	}

	get closing(): boolean {
		return this.live && this.closingSince !== undefined;
	}

	/** How many Studios it has to itself: none when it is played in its window, else one for its server and each client. */
	get studios(): number {
		const clients = Math.max(this.launching ?? 0, this.clients.length);
		return this.server?.alsoClient || (!this.server && clients < 2) ? 0 : clients + 1;
	}

	/** Whether Studio would refuse to start another beside it. A person's says nothing when it's done, so once it closes Studio is asked. */
	get holdsStudio(): boolean {
		return this.live && (this.byTart ? this.reported === undefined : !this.closing);
	}

	/** Studio has linked one of its DataModels, whose plugin may not be running yet, or one has just said that it is this test's. */
	link(socket: LinkedSocket): void {
		const before = socket.test;
		socket.test = this;
		this.links.add(socket);
		if (before !== this) before.unlink(socket);
		this.upBy = Math.max(this.upBy, Date.now() + REJOIN_MS);
		this.changed();
	}

	unlink(socket: LinkedSocket): void {
		if (!this.links.delete(socket)) return;
		const { peer, lost } = socket;
		if (peer && this.server === peer) this.server = undefined;
		if (lost && peer?.role === "server") this.closingSince ??= Date.now();
		const index = peer ? this.clients.indexOf(peer) : -1;
		if (index >= 0) {
			this.clients.splice(index, 1);
			if (lost) this.left.add(peer!.player!);
		}
		this.settle();
	}

	/** Its window is back, and names what it has linked before it says `linked`. */
	resume(used: readonly number[]): void {
		for (const player of used) this.used.add(player);
		this.linking = true;
		this.upBy = Math.max(this.upBy, Date.now() + REJOIN_MS);
	}

	linked(): void {
		this.linking = false;
		this.settle();
	}

	/** The window says Studio is done with it. */
	finish(reason: string): void {
		this.reported ??= reason;
		this.closingSince ??= Date.now();
		this.settle();
	}

	private settle(): void {
		if (this.live && this.links.size === 0 && !this.linking) {
			if (this.reported !== undefined) return this.end(this.reported);
			if (!this.byTart && !this.server && this.clients.length === 0) return this.end("every DataModel in it closed");
		}
		this.changed();
	}

	/** Says how many clients are being launched, which for a test a person started isn't known. */
	expect(players: number, variables = false): void {
		this.launching = players;
		this.showsVariables = variables;
		this.upBy = Math.max(this.upBy, Date.now() + (players > 1 ? BOOT_MS.multiplayer : BOOT_MS.solo));
	}

	/**
	 * Until every process it opens has been here once, which each is only when it has signed in, or it's over. Never longer
	 * than a launch may take, whatever its connections do meanwhile: nobody else may start a Studio until then.
	 */
	launched(): Promise<void> {
		return this.until(() => !this.live || (this.hadServer && this.used.size >= (this.launching ?? 0)), BOOT_MS.multiplayer);
	}

	join(peer: Session, uptimeSeconds: number): void {
		this.startedAt = Math.min(this.startedAt, Date.now() - uptimeSeconds * 1000);
		if (peer.role === "server") {
			this.server = peer;
			this.hadServer = true;
		}
		if (peer.role === "client" || peer.alsoClient) {
			this.used.add(peer.player!);
			const earlier = this.clients.findIndex((client) => client.player === peer.player);
			this.clients[earlier >= 0 ? earlier : this.clients.length] = peer;
			this.clients.sort((a, b) => a.player! - b.player!);
		}
		this.changed();
	}

	/** Its server, or client `player`, or the lowest open client. Waits while it may still come, then says why it isn't there. */
	async peer(context: "server" | "client", player?: number, signal?: AbortSignal): Promise<Session | string> {
		const find = () => {
			if (context === "server") return this.server;
			if (player !== undefined) return this.clients.find((client) => client.player === player);
			const [lowest] = this.clients;
			return lowest?.player === 1 || !this.mayCome() ? lowest : undefined;
		};
		await this.waitFor(() => signal?.aborted || find() !== undefined || !this.mayCome(player), signal);
		return find() ?? (context === "server" ? "the playtest's server isn't connected" : this.absence(player));
	}

	/** The client whose player has this name. Numbers go by who came first, so only the client itself can say. */
	async called(name: string, signal?: AbortSignal): Promise<Session | string> {
		const names = new Map<Session, string>();
		const unasked = () => this.clients.filter((client) => !names.has(client));
		for (;;) {
			await Promise.all(unasked().map(async (client) => names.set(client, await nameOf(client))));
			const found = this.clients.find((client) => names.get(client) === name);
			if (found) return found;
			await this.waitFor(() => signal?.aborted || unasked().length > 0 || !this.mayCome(), signal);
			if (!signal?.aborted && unasked().length > 0) continue;
			const open = this.clients.map((client) => `client ${client.player} is ${names.get(client) || "still loading"}`);
			return `no player here is called ${JSON.stringify(name)}; ${open.join(", ") || "no client is open"}`;
		}
	}

	/** Whether client `player`, or any DataModel at all, is still on its way. */
	private mayCome(player?: number): boolean {
		if (!this.live || this.closing || Date.now() >= this.upBy) return false;
		if (player !== undefined && this.left.has(player)) return false;
		if (this.linking || !this.hadServer || this.silent > 0) return true;
		return this.launching !== undefined && this.used.size < this.launching && (player ?? 1) <= this.launching;
	}

	/** Linked DataModels whose plugin hasn't said hello. */
	private get silent(): number {
		return [...this.links].filter((socket) => !socket.peer).length;
	}

	private absence(player?: number): string {
		if (player === undefined) return "no client of this playtest is connected";
		const open = this.clients.map((client) => client.player);
		const others = open.length > 0 ? `open: client ${open.join(", ")}` : "no client is open";
		if (!this.used.has(player)) return `this playtest has no client ${player}; ${others}`;
		const isGone = this.left.has(player) || this.silent === 0;
		return `client ${player} ${isGone ? "left this playtest" : "hasn't come back"}; ${others}`;
	}

	end(reason: string): void {
		if (!this.live) return;
		this.ended = reason;
		const peers = new Set(this.clients.splice(0));
		if (this.server) peers.add(this.server);
		this.server = undefined;
		for (const peer of peers) {
			peer.dispose("the playtest ended");
			peer.closeSocket();
		}
		for (const socket of [...this.links]) socket.close();
		this.changed();
	}

	describe(): string {
		const numbers = this.clients.map((client) => client.player);
		const inOrder = numbers.every((player, index) => player === index + 1);
		const clients = `${numbers.length} client${numbers.length === 1 ? "" : "s"}${inOrder ? "" : ` (${numbers.join(", ")})`}`;
		const { silent } = this;
		return [
			`${Math.floor((Date.now() - this.startedAt) / 1000)}s old`,
			clients,
			silent > 0 ? `${silent} DataModel(s) not answering yet` : "",
			this.closing ? "closing" : "",
			this.byTart ? "" : "started outside Tart",
		].filter(Boolean).join(", ");
	}

	/** Waits out the moment between a test ending and the last of it being gone. */
	async settled(): Promise<void> {
		if (this.closingSince === undefined) return;
		await this.until(() => !this.live, this.closingSince + CLOSING_MS - Date.now());
	}

	/** Resolves once the server, `count` clients and every client in `named` are attached, or it ends, or nobody else is coming. */
	async connected(count: number, named: readonly number[] = []): Promise<PeerWait> {
		const missing = () => named.filter((player) => !this.clients.some((client) => client.player === player));
		const up = () => this.server !== undefined && this.clients.length >= count && missing().length === 0;
		const short = this.launching !== undefined && count > this.launching;
		if (short && !up()) return { connected: false, reason: `it was started with ${this.launching} client(s)` };
		await this.waitFor(() => up() || !this.live || missing().some((player) => !this.mayCome(player)));
		if (!this.live) return { connected: false, reason: this.ended };
		if (up()) {
			const first = count > 0 ? await this.peer("client") : undefined;
			return first instanceof Session ? { connected: true, player: first.player } : { connected: true };
		}
		const [lost] = missing();
		if (this.server && lost !== undefined) return { connected: false, reason: this.absence(lost) };
		const absent = count - this.clients.length;
		const waitedFor = [this.server ? "" : "the server", absent > 0 ? `${absent} of ${count} client(s)` : ""];
		return { connected: false, reason: `${waitedFor.filter(Boolean).join(" and ")} hasn't connected` };
	}

	/** Ends it from inside, which is the only place Studio allows that, and returns why if it's still going. */
	async stop(): Promise<string | undefined> {
		if (this.closing) return `it is already closing, but ${this.remains()}`;
		const booted = await this.connected(0);
		const { server } = this;
		if (!this.live) return undefined;
		if (!server) return `Tart can't reach this playtest (${booted.reason}), so press Stop in Studio`;
		await this.recording?.collect();

		const refused = new Promise<string>((resolve) => {
			// A call that fails is what ending the test looks like from here; only an answer can refuse.
			server.call("peer", { action: "stop" }).then(
				(reply) => {
					if (reply.isError) resolve(textOf(reply.content));
				},
				() => {},
			);
		});
		const finished = this.until(() => !this.live, STOP_TIMEOUT_MS).then(() =>
			this.live ? `stop requested, but after ${STOP_TIMEOUT_MS / 1000}s ${this.remains()}` : undefined,
		);
		return Promise.race([refused, finished]);
	}

	private remains(): string {
		if (this.links.size > 0) return `${this.links.size} of its DataModels are still open`;
		return this.closing ? "Studio hasn't returned to Edit mode" : "the playtest is still running";
	}

	private changed(): void {
		for (const watcher of [...this.watchers]) watcher();
	}

	/** Until it's so, or nobody else is coming. Asked again after each wait, because a reconnecting DataModel moves the deadline. */
	private async waitFor(done: () => boolean | undefined, signal?: AbortSignal): Promise<void> {
		while (!done() && Date.now() < this.upBy) await this.until(done, this.upBy - Date.now(), signal);
	}

	private until(done: () => boolean | undefined, timeoutMs: number, signal?: AbortSignal): Promise<void> {
		if (done()) return Promise.resolve();
		return new Promise((resolve) => {
			const finish = () => {
				signal?.removeEventListener("abort", finish);
				clearTimeout(timer);
				this.watchers.delete(watcher);
				resolve();
			};
			const watcher = () => {
				if (done()) finish();
			};
			const timer = setTimeout(finish, timeoutMs);
			signal?.addEventListener("abort", finish);
			this.watchers.add(watcher);
		});
	}
}
