import type { IncomingMessage as HttpRequest } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { DroppedCalls, TartError, nextCallId, type AskedCall } from "./calls.js";
import { config, log } from "../config.js";
import { RequestLimits, untilAborted } from "../limits.js";
import { isValidToken } from "../auth.js";
import {
	PROTOCOL_VERSION,
	TartCloseCode,
	TartErrorCode,
	isResponse,
	validateToolDefinitions,
	type HelloParams,
	type IncomingMessage,
	type JsonRpcNotification,
	type JsonRpcRequest,
	type ProgressParams,
	type ToolDefinition,
	type ToolsChangedParams,
} from "../protocol.js";
import { refusal, runPostProcess, settle } from "../postprocess.js";
import { isNames, isSameText, rojoMap, type ScriptHash } from "../rojo.js";
import { readLedger, writeLedger } from "../ledger.js";
import { readFileSync, writeFileSync } from "node:fs";
import { whenReady } from "./ready.js";
import { callWithLibs } from "../lib-ship.js";
import { LinkedPeers, LinkedSocket, mayOpen, openedAt, type LinkedHello } from "./links.js";
import { CARRY } from "./peer-frames.js";
import { PartJoiner, sendInFrames } from "./parts.js";
import { routeFor, ownerOf } from "./routing.js";
import { whileTelling } from "../progress.js";
import { WAITING_FOR_ITS_TURN, oneStart } from "../studio/starts.js";
import { borrowed, studioSettings } from "../studio-settings.js";
import { Session, type Connection, type ProgressUpdate } from "./session.js";
import type { Playtest } from "./playtest.js";
import type { SessionRegistry } from "./registry.js";
import type { ToolService } from "../mcp.js";
import { processOf } from "../studio/processes.js";
import { runsLatestSource } from "../build-stamp.js";
import { applyPluginUpdate, pendingPluginUpdate } from "../plugin-update.js";
import { applyDoor, pendingDoor } from "../studio/rojo-plugin.js";
import { applyServerUpdate, gitProblem, headCommit, pendingServerUpdate, runningCommit } from "../server-update.js";

const HANDSHAKE_TIMEOUT_MS = 5_000;
/** How old a look at the upstream may be when a window connects. The panel's own check always looks again. */
const UPDATE_CHECK_MS = 10 * 60_000;
const ROBLOX_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*roblox\.com$/i;

/** Resolves once listening; rejects with the bind error (EADDRINUSE when another Tart owns the port). */
export function startBridge(registry: SessionRegistry, service: ToolService): Promise<WebSocketServer> {
	return new Promise((resolve, reject) => {
		const dropped = new DroppedCalls();
		const wss = new WebSocketServer({
			host: config.host,
			port: config.port,
			maxPayload: config.maxFrameBytes,
			// A webpage can open a socket to localhost, so browser origins are refused. The token is
			// the real gate; this just keeps a stray tab from even reaching it. Studio has sent no
			// Origin so far, but a roblox.com one is allowed in case a build starts adding it.
			verifyClient: (info: { origin?: string; req: HttpRequest }) => {
				const origin = info.origin;
				if (origin === undefined || ROBLOX_ORIGIN.test(origin)) return mayOpen(info.req.url);
				log(`refused an upgrade from ${info.req.socket.remoteAddress} -- origin ${origin}`);
				return false;
			},
		});

		wss.on("connection", (socket, request) => {
			const link = openedAt(request.url);
			if (link) attachOwn(socket, link, connectionOf(request));
			else attach(socket, request, registry, service, dropped);
		});
		wss.once("error", reject);
		wss.once("listening", () => {
			log(`bridge listening on ws://${config.host}:${config.port}`);
			wss.off("error", reject);
			wss.on("error", (err) => log("bridge error:", err.message));
			resolve(wss);
		});
	});
}

/** A socket that a playtest DataModel opened at its address. The link says who it is, so all this may start with is `carry`. */
function attachOwn(socket: WebSocket, link: LinkedSocket, from: Connection): void {
	const timer = setTimeout(() => reject(socket, `no ${CARRY} within the handshake window`), HANDSHAKE_TIMEOUT_MS);
	socket.once("message", (raw) => {
		clearTimeout(timer);
		if (raw.toString() === CARRY) {
			link.from = from;
			link.carry(socket);
		} else reject(socket, `a playtest's own socket starts with ${CARRY}`);
	});
	socket.on("error", (err) => log(`a playtest's socket errored: ${err.message}`));
	socket.on("close", () => clearTimeout(timer));
}

/** What a hello made of a connection. `updates` is a window whose plugin is of another version, which can still update either side. */
type Greeted = Session | "proxy" | "updates";

/** `origin` is a request to this server, or the link of a playtest DataModel, which is then the socket too. */
function attach(socket: WebSocket, origin: HttpRequest | LinkedSocket, registry: SessionRegistry, service: ToolService, dropped: DroppedCalls): void {
	let who: Greeted | "greeting" = "greeting";
	let joiner = new PartJoiner(config.maxMessageBytes);
	const link = origin instanceof LinkedSocket ? origin : undefined;

	// Studio links a DataModel seconds before the plugin in it runs, so that one isn't timed.
	const handshakeTimer = link ? undefined : setTimeout(() => {
		reject(socket, "no session/hello within the handshake window");
	}, HANDSHAKE_TIMEOUT_MS);

	socket.on("message", (raw) => {
		if (typeof who === "object" && who.links?.take(raw as Buffer)) return;
		const whole = who === "greeting" ? raw : joiner.take(raw as Buffer);
		if (!whole) return;
		let msg: IncomingMessage;
		try {
			msg = JSON.parse(whole.toString());
			if (typeof msg !== "object" || msg === null) throw new Error("not a message");
		} catch {
			reject(socket, "message was not valid JSON");
			return;
		}
		// Every window and session shares this process, so what goes wrong with one message ends with that message.
		receive(msg).catch((err: Error) => {
			log(`a message failed: ${err.stack}`);
			replyError(socket, msg, TartErrorCode.InternalError, err.message);
		});
	});

	/** Handles a message in the turn it arrives in, so messages keep their order. */
	const receive = async (msg: IncomingMessage): Promise<void> => {
		if (who === "greeting") {
			// What a refused connection had already sent still arrives.
			if (socket.readyState !== socket.OPEN) return;
			clearTimeout(handshakeTimer);
			if (isResponse(msg) || msg.method !== "session/hello") {
				reject(socket, "the first message must be session/hello");
				return;
			}
			if (origin instanceof LinkedSocket) {
				handleLinkedHello(socket, origin, msg, dropped, (accepted) => (who = accepted));
				return;
			}
			await handleHello(socket, msg, registry, dropped, origin, (accepted) => {
				who = accepted;
				if (accepted === "proxy") attachProxy(socket, service);
				else if (accepted !== "updates") {
					accepted.links = new LinkedPeers(
						accepted,
						socket,
						origin.socket.localPort ?? config.port,
						(linked) => attach(linked as unknown as WebSocket, linked, registry, service, dropped),
					);
				}
			});
			return;
		}

		if (who === "proxy") {
			if (!isResponse(msg) && msg.method === "bridge/stop") handleStop(socket, msg, registry);
			else await handleProxy(socket, msg, service);
			return;
		}

		if (!isResponse(msg) && (msg.method === "updates/check" || APPLY.has(msg.method))) {
			if (link) replyError(socket, msg, TartErrorCode.InvalidParams, "only the edit session updates Tart");
			else await handleUpdates(socket, msg);
			return;
		}

		if (who === "updates") {
			replyError(socket, msg, TartErrorCode.UnsupportedVersion, "a plugin of another version can only update");
			return;
		}

		const session = who;
		if (isResponse(msg)) {
			session.handleReply(msg);
			return;
		}

		if (msg.method === "tool/progress") {
			session.handleProgress(msg.params as ProgressParams);
			return;
		}

		if (msg.method === "tool/cancel") {
			cancelAsked(socket, (msg.params as { id?: unknown })?.id);
			return;
		}

		if (msg.method === "tool/ended") {
			session.cancelled.delete(String((msg.params as { id?: string })?.id));
			return;
		}

		if (msg.method === "tools/changed") {
			try {
				registry.updateTools(session, validateToolDefinitions((msg.params as ToolsChangedParams)?.tools));
				replyOk(socket, msg);
			} catch (err) {
				replyError(socket, msg, TartErrorCode.InvalidParams, (err as Error).message);
			}
			return;
		}

		if (msg.method.startsWith("ctx/")) {
			handleContext(socket, msg, session, registry);
			return;
		}

		if (msg.method === "test/linked") {
			session.tests.linked();
			return;
		}

		if (msg.method === "test/errors") {
			link?.test.errors.report(session, msg.params);
			return;
		}

		if (msg.method.startsWith("test/")) {
			await handleTest(socket, msg, session, registry);
			return;
		}

		// The plugin only wants a message to arrive. See Log/Settle.luau.
		if (msg.method === "echo") {
			replyOk(socket, msg);
			return;
		}

		if (msg.method === "post/process") {
			const directive = (msg as JsonRpcRequest).params as Record<string, unknown> | undefined;
			if (!directive || typeof directive !== "object") {
				replyError(socket, msg, TartErrorCode.InvalidParams, "post/process needs a directive");
				return;
			}
			const refused = refusal(directive, session.role === "plugin");
			if (refused) replyError(socket, msg, TartErrorCode.InvalidRequest, refused);
			else replyOk(socket, msg, { outcome: await runPostProcess(directive, { call: session.outermost((msg as JsonRpcRequest).call), player: session.player, process: () => processOf(session.own) }) });
			return;
		}

		if (msg.method === "tool/invoke") {
			// A notification would have nowhere to put the answer, and the answer is the point.
			if ("id" in msg) await invokeTool(socket, msg as JsonRpcRequest, session, registry);
			return;
		}

		if (msg.method === "source/drift") {
			const map = rojoMap(session.originOf((msg as JsonRpcRequest).call).project);
			if (typeof map === "string") {
				replyError(socket, msg, TartErrorCode.InvalidRequest, map);
				return;
			}
			const asked = (msg.params ?? {}) as { scripts?: ScriptHash[]; root?: unknown };
			const scripts = (asked.scripts ?? []).filter(
				(entry) => isNames(entry?.path) && typeof entry?.hash === "number",
			);
			replyOk(socket, msg, { projectPath: map.projectPath, ...map.compare(scripts, isNames(asked.root) ? asked.root : []) });
			return;
		}

		if (msg.method === "source/write") {
			// Writes a script's file on disk -- the one Rojo syncs it from -- so an applied fix lands
			// in the repo, not just in Studio. Refuses anything Rojo doesn't manage: that file is
			// someone else's, and Studio is the only copy anyway.
			const map = rojoMap(session.originOf((msg as JsonRpcRequest).call).project);
			if (typeof map === "string") {
				replyError(socket, msg, TartErrorCode.InvalidRequest, map);
				return;
			}
			const params = (msg.params ?? {}) as { path?: unknown; className?: unknown; source?: unknown; base?: unknown; isRestore?: unknown };
			if (!isNames(params.path) || typeof params.className !== "string" || typeof params.source !== "string") {
				replyError(socket, msg, TartErrorCode.InvalidParams, "source/write needs path, className and source");
				return;
			}
			const file = map.fileFor(params.path, params.className);
			if (!file) {
				replyError(socket, msg, TartErrorCode.InvalidRequest, `Rojo has no file for ${params.path.join(".")}; it only exists in Studio`);
				return;
			}
			const previous = readFileSync(file, "utf8");
			if (typeof params.base === "string" && !isSameText(previous, params.base) && !isSameText(previous, params.source)) {
				const why = params.isRestore === true ? "was edited meanwhile, which that would undo" : "isn't what Studio has, so edits to Studio's copy would undo what differs. Sync it with Rojo first";
				replyError(socket, msg, TartErrorCode.InvalidRequest, `${file} ${why}`);
				return;
			}
			writeFileSync(file, params.source);
			log(`wrote ${file}`);
			replyOk(socket, msg, { file, previous });
			return;
		}

		if (msg.method === "ledger/read" || msg.method === "ledger/write") {
			const owner = ownerOf(session, (id) => registry.get(id));
			const placeId = owner?.placeId ?? session.placeId;
			const params = (msg.params ?? {}) as { key?: unknown; entry?: unknown };
			if (msg.method === "ledger/read") {
				replyOk(socket, msg, { placeId, entries: readLedger(placeId) });
				return;
			}
			if (typeof params.key !== "string") {
				replyError(socket, msg, TartErrorCode.InvalidParams, "ledger/write needs a key");
				return;
			}
			// Luau can't put a JSON null in a table, so "no entry" is the delete.
			const entry = params.entry;
			const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
			if (entry !== null && entry !== undefined && record === null) {
				replyError(socket, msg, TartErrorCode.InvalidParams, "ledger/write entry must be an object, or absent to clear");
				return;
			}
			replyOk(socket, msg, { placeId, ...writeLedger(placeId, params.key, record) });
			return;
		}

		if (msg.method === "session/hello") {
			replyError(socket, msg, TartErrorCode.InvalidRequest, "already handshaken");
			return;
		}

		replyError(socket, msg, TartErrorCode.MethodNotFound, `unknown method "${msg.method}"`);
	};

	const teardown = (reason: string) => {
		if (link) {
			if (link.peer) link.part(link.peer, dropped, reason);
			return;
		}
		if (typeof who === "string") return;
		dropped.hold(who, reason);
		// An edit session going away takes its playtest with it -- those DataModels die with the
		// Studio window they belong to.
		who.tests.end("the Studio window closed");
		registry.remove(who);
	};

	socket.on("error", (err) => teardown(`the Studio connection errored: ${err.message}`));
	socket.on("close", () => {
		clearTimeout(handshakeTimer);
		// Its answers went to this connection, so whoever asked has been told it is lost.
		cancelAllAsked(socket);
		teardown("the Studio connection closed");
	});
	// A DataModel whose own socket drops says hello again over its link, and until then its calls wait where they are.
	link?.on("dropped", () => cancelAllAsked(socket));
	link?.on("again", () => {
		cancelAllAsked(socket);
		joiner = new PartJoiner(config.maxMessageBytes);
		who = "greeting";
	});
}

const connectionOf = ({ socket }: HttpRequest): Connection => ({ port: socket.remotePort ?? 0, to: socket.localPort ?? config.port });

/** `accept` runs before the reply goes out, so the socket's owner is settled by the time anything follows it. */
async function handleHello(
	socket: WebSocket,
	msg: JsonRpcRequest | JsonRpcNotification,
	registry: SessionRegistry,
	dropped: DroppedCalls,
	request: HttpRequest,
	accept: (as: Greeted) => void,
): Promise<void> {
	const params = (msg.params ?? {}) as HelloParams;
	if (!isValidToken(params.token)) {
		log(`rejected a connection from ${request.socket.remoteAddress} — bad token`);
		replyError(socket, msg, TartErrorCode.Unauthorized, "invalid token");
		reject(socket, "invalid token");
		return;
	}

	const { protocolVersion: version, role } = params;
	if (version !== PROTOCOL_VERSION) {
		const who = role === "proxy" ? "this session" : "the plugin";
		const detail = `${who} is version ${version ?? "unknown"} and the server ${PROTOCOL_VERSION}: update both from the same clone`;
		log(`refused a connection: ${detail}`);
		replyError(socket, msg, TartErrorCode.UnsupportedVersion, detail);
		if (role === "proxy") {
			reject(socket, "version mismatch");
			return;
		}
		accept("updates");
		registry.refused.set(socket, { why: detail, from: connectionOf(request) });
		socket.once("close", () => registry.refused.delete(socket));
		await tellUpdates(socket);
		return;
	}

	// Another Tart process that lost the race for the port. It forwards its MCP client's
	// requests here rather than owning any Studio session.
	if (role === "proxy") {
		accept("proxy");
		replyOk(socket, msg, welcome());
		return;
	}

	let tools;
	try {
		for (const field of ["sessionId", "placeId"] as const) {
			if (typeof params[field] !== "string" || params[field].length === 0) {
				throw new Error(`${field} must be a non-empty string`);
			}
		}
		tools = validateToolDefinitions(params.tools ?? []);
	} catch (err) {
		replyError(socket, msg, TartErrorCode.InvalidParams, (err as Error).message);
		reject(socket, "malformed session/hello");
		return;
	}

	const session = new Session(
		socket,
		params.sessionId,
		params.placeId,
		params.placeName || params.placeId,
		tools,
	);
	session.from = connectionOf(request);
	if (typeof params.testId === "string") session.testId = params.testId;

	accept(session);
	// Its last connection can still look alive here, and then those calls are this one's to settle.
	const last = registry.get(session.sessionId);
	if (last) dropped.hold(last, "the Studio connection was replaced");
	registry.add(session);
	if (params.players) session.tests.resume(params.players);
	replyOk(socket, msg, welcome());
	catchUp(session, session);
	dropped.giveBack(session);
	void putBack(session, registry);

	await tellUpdates(socket);
}

/** Report, never install: the panel shows what's available and the person decides. The same state answers `updates/check` whenever the panel asks again. */
async function tellUpdates(socket: WebSocket): Promise<void> {
	const state = await updatesState(UPDATE_CHECK_MS);
	if (socket.readyState !== socket.OPEN) return;
	if (state.server) log(`upstream is ${state.server.commits} commit(s) ahead; reported to Studio`);
	if (state.plugin) log(`a different plugin build is bundled (${state.plugin.sha256.slice(0, 12)}); reported to Studio`);
	socket.send(JSON.stringify({ jsonrpc: "2.0", method: "updates/state", params: state }));
}

/** By method, what the panel names of what it was shown, and what puts that in. */
const APPLY = new Map<string, ["commit" | "sha256", (offered: string) => Record<string, unknown> | Promise<Record<string, unknown>>]>([
	["server/update-apply", ["commit", async (commit) => ({ note: await applyServerUpdate(commit) })]],
	["plugin/update-apply", ["sha256", (sha) => ({ destination: applyPluginUpdate(sha) })]],
	["rojo/update-apply", ["sha256", (sha) => ({ destination: applyDoor(sha) })]],
]);

/** From an edit window with a valid token, and only with what it was shown. */
async function handleUpdates(socket: WebSocket, msg: IncomingMessage): Promise<void> {
	const { method, params } = msg as JsonRpcRequest<{ commit?: unknown; sha256?: unknown } | undefined>;
	if (method === "updates/check") {
		replyOk(socket, msg, await updatesState());
		return;
	}
	const [name, apply] = APPLY.get(method)!;
	const offered = params?.[name];
	if (typeof offered !== "string") {
		replyError(socket, msg, TartErrorCode.InvalidParams, `${method} needs the offered ${name}`);
		return;
	}
	try {
		replyOk(socket, msg, await apply(offered));
	} catch (err) {
		replyError(socket, msg, TartErrorCode.InvalidParams, (err as Error).message);
	}
}

/** A Studio that died in a test left what the test borrowed saved as the person's own. */
async function putBack(window: Session, registry: SessionRegistry): Promise<void> {
	const noted = borrowed.read();
	const names = Object.keys(noted);
	if (names.length === 0) return;
	const reply = await window.call("peer", { action: "put back", noted }).catch(() => undefined);
	// Another window's test may still have them, and die later.
	if (reply && !reply.isError && !registry.isTesting()) names.forEach(borrowed.giveBack);
}

// Whoever connects can't see this process's settings, so it is told how much one message may hold.
const welcome = () => ({ protocolVersion: PROTOCOL_VERSION, maxMessageBytes: config.maxMessageBytes });

/** A DataModel its window vouches for: the token, the place and the tools are the window's, and so is the playtest. */
function handleLinkedHello(
	socket: WebSocket,
	link: LinkedSocket,
	msg: JsonRpcRequest | JsonRpcNotification,
	dropped: DroppedCalls,
	accept: (as: Session) => void,
): void {
	const { window } = link;
	const params = (msg.params ?? {}) as LinkedHello;
	if (typeof params.sessionId !== "string" || (params.role !== "server" && params.role !== "client")) {
		replyError(socket, msg, TartErrorCode.InvalidParams, "a playtest DataModel's hello needs sessionId and role");
		reject(socket, "malformed session/hello");
		return;
	}
	const isClient = params.role === "client" || params.alsoClient === true;
	if (!link.isIntroduced || (isClient && link.player === undefined)) {
		replyError(socket, msg, TartErrorCode.InvalidRequest, "this DataModel's window hasn't said which one of which playtest it is");
		reject(socket, "a session/hello before ready");
		return;
	}
	const session = new Session(socket, params.sessionId, window.placeId, window.placeName, window.tools);
	session.role = params.role;
	session.alsoClient = params.alsoClient === true;
	session.linkId = window.sessionId;
	if (isClient) session.player = link.player;
	link.greet(session, dropped, () => {
		log(`playtest ${session.role === "server" ? "server" : `client ${session.player}`} attached to ${window.placeName}`);
		accept(session);
		replyOk(socket, msg, { ...welcome(), player: session.player });
		catchUp(session, window);
	}, typeof params.uptime === "number" ? params.uptime : 0);
}

/**
 * Everything the panel's Updates section shows. The panel says "restart your session" when `running`
 * and `head` differ. A commit alone doesn't make this process old, so `running` is reported as
 * `head` while the build it runs still matches the source.
 */
async function updatesState(maxAgeMs?: number) {
	const [server, running, head, problem] = await Promise.all([pendingServerUpdate(maxAgeMs), runningCommit, headCommit(), gitProblem()]);
	const bundled = pendingPluginUpdate();
	return {
		server: server ?? null,
		plugin: bundled
			? { sha256: bundled.sha256, destination: bundled.destination, fresh: bundled.fresh, bytes: bundled.bytes.length }
			: null,
		rojo: pendingDoor() ?? null,
		running: (runsLatestSource() ? head : running) ?? null,
		head: head ?? null,
		git: problem === undefined,
		gitProblem: problem ?? null,
	};
}

/** What a caller with little time left needs to say how it went. */
const ANSWER_MS = 1_000;

/**
 * Notes a playtest that Studio is about to start. Play Solo runs in the window's own process, but each side of a test
 * with more players is a Studio of its own, so that one waits for its turn and keeps it until they have all signed in.
 */
async function startTest(socket: WebSocket, window: Session, asked: unknown, { players, variables, remainingMs, call }: { players?: unknown; variables?: unknown; remainingMs?: unknown; call?: unknown }): Promise<Playtest> {
	const { tests } = window;
	const count = typeof players === "number" ? players : 1;
	const refuseBeside = () => {
		const other = tests.live.find(({ holdsStudio }) => holdsStudio);
		if (other) throw new TartError(TartErrorCode.InvalidRequest, `a playtest is already running (${other.describe()})`);
	};
	const begin = () => {
		refuseBeside();
		const test = tests.start(undefined, String(call));
		test.expect(count, variables === true);
		test.files = window.originOf(call).files;
		return test;
	};
	if (count < 2) return begin();

	refuseBeside();
	const answerWithin = typeof remainingMs === "number" ? Math.max(0, remainingMs - ANSWER_MS) : undefined;
	return whileAsked(socket, asked, answerWithin, ({ signal }) => whileTelling(toCall(window, call), WAITING_FOR_ITS_TURN, async () => {
		const begun = new Promise<Playtest>((resolve, reject) => {
			oneStart(async () => {
				if (signal.aborted) return;
				const test = begin();
				resolve(test);
				await test.launched();
			}).catch(reject);
		});
		return untilAborted(begun, signal).catch((err: Error) => {
			if (err !== signal.reason) throw err;
			throw new Error("no playtest was started: Studios start one at a time, and another was still starting when this call ended");
		});
	}));
}

/** The edit session starting, asking about, or reporting the end of its window's playtest — see bridge/playtest.ts. */
async function handleTest(socket: WebSocket, msg: IncomingMessage, window: Session, registry: SessionRegistry): Promise<void> {
	const { id: asked, method, params, call } = msg as JsonRpcRequest<{ id?: unknown; test?: string; reason?: unknown; players?: unknown; variables?: unknown; clients?: unknown; named?: unknown; name?: unknown; was?: unknown; remainingMs?: unknown }>;
	if (window.role !== "plugin") {
		replyError(socket, msg, TartErrorCode.InvalidRequest, "only the edit session runs playtests");
		return;
	}
	const { tests } = window;
	const about = () => (method === "test/start" ? tests.current : tests.about(params?.test));
	// Asked in the moment between a test ending and the last of it being gone, the answer is a moment away.
	if (method !== "test/ended") await about()?.settled();
	const test = about();

	switch (method) {
		case "test/refresh":
			try {
				const files = await whileAsked(socket, asked, params?.remainingMs, ({ signal }) =>
					whileTelling(toCall(window, call), "bringing the window up to date with its files", () => untilAborted(registry.refresh(window), signal)));
				window.originOf(call).files = files;
				replyOk(socket, msg);
			} catch (err) {
				replyError(socket, msg, TartErrorCode.InternalError, (err as Error).message);
			}
			return;
		case "test/start":
			try {
				const { id } = await startTest(socket, window, asked, { ...params, call });
				replyOk(socket, msg, { id });
			} catch (err) {
				replyError(socket, msg, err instanceof TartError ? err.code : TartErrorCode.InternalError, (err as Error).message);
			}
			return;
		case "test/ended":
			tests.get(String(params?.id))?.finish(typeof params?.reason === "string" ? params.reason : "the playtest ended");
			replyOk(socket, msg);
			return;
		case "test/status":
			replyOk(socket, msg, { running: tests.describe(test), id: test?.id });
			return;
		case "test/await":
			if (typeof params?.clients !== "number") {
				replyError(socket, msg, TartErrorCode.InvalidParams, "test/await needs clients");
				return;
			}
			if (!test?.live) {
				replyOk(socket, msg, { connected: false, reason: test?.ended ?? (params.test === undefined ? "no playtest is running" : "the playtest ended") });
				return;
			}
			replyOk(socket, msg, { ...await test.connected(params.clients, Array.isArray(params.named) ? params.named : []) });
			return;
		case "test/ready":
			if (!test?.live) {
				replyOk(socket, msg, { problem: test?.ended ?? "no playtest is running" });
				return;
			}
			replyOk(socket, msg, { problem: await whileAsked(socket, asked, params?.remainingMs, (limits) => whileTelling(toCall(window, call), "waiting until the game can be played", () =>
				whenReady(test, window.originOf(call).ready ?? {}, window.placeName, (peer, tool, args) => callWithLibs(window, peer, tool, args, undefined, limits), limits.deadline - ANSWER_MS))) });
			return;
		case "test/breakMode":
			replyOk(socket, msg, { mode: await studioSettings.breakMode() });
			return;
		case "test/borrow":
			borrowed.take(String(params?.name), params?.was);
			replyOk(socket, msg);
			return;
		case "test/return":
			borrowed.giveBack(String(params?.name));
			replyOk(socket, msg);
			return;
		case "test/stop":
			replyOk(socket, msg, { problem: test?.live ? await test.stop() : undefined });
			return;
		default:
			replyError(socket, msg, TartErrorCode.MethodNotFound, `unknown method "${method}"`);
	}
}

/**
 * The timeline's shared context. Every DataModel in a playtest reaches it through here, because
 * the socket is the only thing they have in common — see bridge/context.ts.
 */
function publishContext(owner: Session, method: "ctx/set" | "ctx/clear", params: object, except?: Session): void {
	const message = JSON.stringify({ jsonrpc: "2.0", method, params });
	const peers = new Set([owner, ...owner.tests.live.flatMap(({ server, clients }) => [server, ...clients])]);
	// The writer has the value already, and its reply says where in the order it landed.
	for (const peer of peers) if (peer !== except) peer?.notify(message);
}

/** Whatever a session missed before it connected, so its own copy of the context is always whole. */
function catchUp(session: Session, owner: Session): void {
	for (const { method, params } of owner.context.history()) {
		session.notify(JSON.stringify({ jsonrpc: "2.0", method, params }));
	}
}

function handleContext(
	socket: WebSocket,
	msg: IncomingMessage,
	caller: Session,
	registry: SessionRegistry,
): void {
	const owner = ownerOf(caller, (id) => registry.get(id));
	if (!owner) {
		replyError(socket, msg, TartErrorCode.NoSession, "no edit session holding a context");
		return;
	}

	const params = ((msg as JsonRpcRequest).params ?? {}) as {
		key?: string;
		value?: unknown;
		was?: unknown;
		from?: string;
		text?: string;
		who?: string;
		of?: number;
	};
	const context = owner.context;

	switch ((msg as JsonRpcRequest).method) {
		case "ctx/set":
			if (typeof params.key !== "string") {
				replyError(socket, msg, TartErrorCode.InvalidParams, "ctx/set needs a key");
				return;
			}
			const { key, was, from = caller.role } = params;
			const { seq, value, merged } =
				was === undefined ? { seq: context.set(key, params.value, from), value: params.value, merged: false } : context.change(key, was, params.value, from);
			// A writer whose value was merged takes the broadcast like the others, so its own write gets no place.
			publishContext(owner, "ctx/set", { key, value, seq }, merged ? undefined : caller);
			replyOk(socket, msg, merged ? {} : { seq });
			return;
		case "ctx/note":
			if (typeof params.text === "string") context.note(params.text);
			replyOk(socket, msg);
			return;
		case "ctx/meet":
			if (typeof params.who !== "string" || typeof params.of !== "number") {
				replyError(socket, msg, TartErrorCode.InvalidParams, "ctx/meet needs who and of");
				return;
			}
			context.meet(params.who, params.of, () => replyOk(socket, msg));
			return;
		case "ctx/clear":
			publishContext(owner, "ctx/clear", { seq: context.clear() });
			replyOk(socket, msg);
			return;
		case "ctx/snapshot":
			replyOk(socket, msg, context.snapshot());
			return;
		default:
			replyError(socket, msg, TartErrorCode.MethodNotFound, `unknown context method "${(msg as JsonRpcRequest).method}"`);
	}
}

/** How deep a tool calling a tool calling a tool is allowed to go before it's a loop. */
const MAX_INVOKE_DEPTH = 4;

/**
 * A tool asking the server to run another tool. This is what makes a timeline able to do more than
 * one thing: an event in a client DataModel can call get_tree, or run_luau against the server, and
 * read the answer in the same snippet.
 */
async function invokeTool(
	socket: WebSocket,
	msg: JsonRpcRequest,
	caller: Session,
	registry: SessionRegistry,
): Promise<void> {
	const params = (msg.params ?? {}) as { name?: string; arguments?: unknown; depth?: number; test?: unknown; remainingMs?: number; fromGame?: unknown };
	const depth = typeof params.depth === "number" ? params.depth : 0;
	if (depth >= MAX_INVOKE_DEPTH) {
		replyError(socket, msg, TartErrorCode.InvalidRequest, `tools are ${depth} deep — this is a loop`);
		return;
	}

	const owner = ownerOf(caller, (id) => registry.get(id));
	if (!owner) {
		replyError(socket, msg, TartErrorCode.NoSession, "this session has no edit session to resolve tools against");
		return;
	}
	if (typeof params.name !== "string" || !owner.getTool(params.name)) {
		replyError(socket, msg, TartErrorCode.InvalidParams, `no tool named "${String(params.name)}"`);
		return;
	}

	const { name } = params;
	const asked = (params.arguments ?? {}) as Record<string, unknown>;
	const args = params.fromGame === true ? withoutInternals(asked) : asked;
	if (params.fromGame === true && !gameMayCall(owner.getTool(name)!, args)) {
		replyError(
			socket,
			msg,
			TartErrorCode.InvalidRequest,
			`code in the running game's VM can't call ${name}${name === "run_luau" ? " in Studio's edit session or in a plugin's VM" : ""}, because the game's own scripts run there too. ` +
				"Call it from a plugin context, or return a value and act on it there",
		);
		return;
	}
	if (name === "upload_image" && (args.apiKey !== undefined || caller.role !== "plugin")) {
		replyError(socket, msg, TartErrorCode.InvalidRequest, "Luau can't set the API key, and only the edit session can upload; call upload_image itself");
		return;
	}
	// What runs inside a playtest means that one, and a call of the edit session says which it is about.
	const about = caller.link?.test.id ?? (typeof params.test === "string" ? params.test : undefined);
	const from: AskedCall = { ...caller.originOf(msg.call), id: nextCallId(), again: false, outer: msg.call === undefined ? undefined : caller.outermost(msg.call) };
	try {
		// Through the same finishing pass as a direct MCP call, so a snippet that draws a Canvas
		// gets the PNG written whichever side asked for the tool.
		const reply = await whileAsked(socket, msg.id, params.remainingMs, async (limits) => {
			const { target, problem } = await routeFor(owner, name, args, limits.signal, about);
			if (!target) throw new Error(problem ?? "the Studio window's connection dropped, so it didn't run");
			return callWithLibs(owner, target, name, { ...args, __depth: depth + 1, __test: about }, toCall(caller, msg.call), limits, from);
		});
		replyOk(socket, msg, { result: await settle(name, reply, from.id) });
	} catch (err) {
		// A call that ends without an answer is ordinary, unlike what the connection's own catch is for.
		replyError(socket, msg, TartErrorCode.InternalError, (err as Error).message);
	}
}

/** Any script of the game can end up speaking with that VM's voice, so it gets no further than such a script already is. */
function gameMayCall(tool: ToolDefinition, args: Record<string, unknown>): boolean {
	if (tool.name === "run_luau") return (args.context === "server" || args.context === "client") && args.vm !== "plugin";
	return tool.tags?.readOnly === true;
}

/** Arguments between our own parts, like the `_libs` that every later snippet would run. `_quiet` only skips a wait. */
function withoutInternals(args: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(args).filter(([key]) => !key.startsWith("_") || key === "_quiet"));
}

/** Tells the call that a request is part of how that goes, which keeps the call alive. */
const toCall = (session: Session, call: unknown) => (update: ProgressUpdate): void => session.handleProgress({ id: String(call), ...update });

/** The calls each connection asked for, by request id, to end them when their caller does. */
const askedOver = new WeakMap<WebSocket, Map<unknown, RequestLimits>>();

/** Runs what `request` asks for until it's done, its time is over, it is cancelled or its connection closes. */
async function whileAsked<T>(socket: WebSocket, id: unknown, remainingMs: unknown, run: (limits: RequestLimits) => Promise<T>): Promise<T> {
	const running = askedOver.get(socket) ?? new Map<unknown, RequestLimits>();
	askedOver.set(socket, running);
	const limits = new RequestLimits(undefined, typeof remainingMs === "number" ? remainingMs : undefined);
	running.set(id, limits);
	try {
		return await run(limits);
	} finally {
		running.delete(id);
		limits.close();
	}
}

function cancelAsked(socket: WebSocket, id: unknown): void {
	askedOver.get(socket)?.get(id)?.cancel();
}

function cancelAllAsked(socket: WebSocket): void {
	for (const limits of askedOver.get(socket)?.values() ?? []) limits.cancel();
}

function attachProxy(socket: WebSocket, service: ToolService): void {
	const changed = () => socket.send(JSON.stringify({ jsonrpc: "2.0", method: "proxy/changed" }));
	service.onChanged(changed);
	socket.on("close", () => {
		service.offChanged(changed);
	});
	log("a proxy attached");
}

/** Only the detached bridge can stop on request. One that lives inside a session ends with that session. */
function handleStop(socket: WebSocket, msg: IncomingMessage, registry: SessionRegistry): void {
	if (registry.listenerCount("stop") === 0) {
		replyError(socket, msg, TartErrorCode.InvalidRequest, "the bridge runs inside an agent's session; close that session");
		return;
	}
	registry.emit("stop", socket);
}

/** The MCP surface, over the socket, for a proxy. Progress goes back tagged with the request id. */
async function handleProxy(socket: WebSocket, msg: IncomingMessage, service: ToolService): Promise<void> {
	if (isResponse(msg)) return;
	const request = msg as JsonRpcRequest<{ id?: number; name?: string; arguments?: Record<string, unknown>; remainingMs?: number; asked?: AskedCall }>;

	// A session takes a message of any size whole.
	const answer = (result: object) => socket.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true, ...result } }));

	if (request.method === "proxy/list") {
		answer({ tools: await service.list() });
		return;
	}
	if (request.method === "proxy/cancel") {
		cancelAsked(socket, request.params?.id);
		return;
	}
	if (request.method === "proxy/call" && request.id !== undefined) {
		const { name, arguments: args, remainingMs, asked } = request.params ?? {};
		const onProgress = (update: ProgressUpdate) =>
			socket.send(JSON.stringify({ jsonrpc: "2.0", method: "proxy/progress", params: { id: request.id, ...update } }));
		const result = await whileAsked(socket, request.id, remainingMs, (limits) => service.call(String(name), args ?? {}, onProgress, limits, asked));
		answer({ result });
		return;
	}
	replyError(socket, msg, TartErrorCode.MethodNotFound, `unknown method "${request.method}"`);
}

function replyOk(socket: WebSocket, msg: IncomingMessage, extra: Record<string, unknown> = {}): void {
	const id = (msg as JsonRpcRequest).id;
	if (id === undefined) return;
	sendInFrames(socket, JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true, ...extra } }));
}

function replyError(socket: WebSocket, msg: IncomingMessage, code: TartErrorCode, message: string): void {
	const id = (msg as JsonRpcRequest).id;
	if (id === undefined || isResponse(msg)) return;
	socket.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
}

function reject(socket: WebSocket, reason: string): void {
	log(`closing a connection: ${reason}`);
	socket.close(TartCloseCode.PolicyViolation, reason);
}
