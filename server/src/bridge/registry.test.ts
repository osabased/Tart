import assert from "node:assert/strict";
import { it, mock } from "node:test";
import type { WebSocket } from "ws";
import { peerFrame, say } from "./peer-frames.js";
import type { LinkedSocket } from "./links.js";
import { config } from "../config.js";
import { localService } from "../mcp.js";
import { Playtest } from "./playtest.js";
import { startBridge } from "./server.js";
import type { Session } from "./session.js";
import { fakeSocket, openAnswering, openRegistry, openSession, relayFor } from "./stand-ins.testing.js";

it("a DataModel's session moves from its link to its own socket, and back when that drops, with every message in order", () => {
	for (const socketFirst of [true, false]) {
		const [relay, own] = [fakeSocket(), fakeSocket()];
		const { hear, links } = relayFor(openSession("studio", relay), relay);
		hear(1, say.opened);
		const link = links.get(1)!;
		const relayed = (...bodies: string[]) => assert.deepEqual(relay.sent.splice(0), bodies.map((body) => peerFrame(1, body)));
		relay.sent.splice(0);
		const heard: string[] = [];
		link.on("message", (frame) => heard.push(String(frame)));
		for (const event of ["dropped", "again"]) link.on(event, () => heard.push(event));
		const over = (text: string) => own.emit("message", Buffer.from(text));

		if (socketFirst) {
			link.carry(own);
			over("m2");
		}
		hear(1, "m1");
		link.send("a");
		hear(1, say.moved);
		if (!socketFirst) {
			link.send("b");
			link.carry(own);
			over("m2");
		}
		link.send("c");
		over("m3");
		assert.deepEqual(heard.splice(0), ["m1", "m2", "m3"]);
		relayed(...(socketFirst ? ["a", say.moved] : ["a", "b", say.moved]));
		assert.deepEqual(own.sent, ["c"]);

		own.readyState = 3;
		own.emit("close");
		assert.equal(link.readyState, link.CLOSED, "a call would have been sent to nobody");
		hear(1, "hello");
		link.send("d");
		assert.deepEqual(heard, ["dropped", "again", "hello"]);
		relayed("d");
	}
});

it("isBusy while a call is in flight or a playtest is attached, so the bridge won't restart then", async () => {
	const before = openSession("studio");
	const registry = openRegistry(before);
	assert.equal(registry.isBusy(), false);

	const call = before.call("run_luau", {});
	assert.equal(registry.isBusy(), true);
	before.dispose("test over");
	await assert.rejects(call);
	assert.equal(registry.isBusy(), false);

	const studio = openSession("studio");
	registry.add(studio);
	const peer = Object.assign(openSession("peer"), { role: "server" as const });
	const { hear, links } = relayFor(studio);
	hear(1, say.opened);
	const link = links.get(1)!;
	const { test } = link;
	studio.tests.join(link, peer);
	assert.equal(registry.isBusy(), true);
	hear(1, say.gone);
	assert.equal(registry.isBusy(), false);

	studio.tests.start();
	assert.equal(registry.isBusy(), true, "nothing has attached yet, but Studio is launching it");
});

/** A playtest whose DataModels come and go over their window's links. */
function linkedTest() {
	const studio = openSession("studio");
	const test = studio.tests.start();
	const { hear, links } = relayFor(studio);
	const link = (number: number, player?: number) => {
		hear(number, say.opened);
		hear(number, say.ready(test.id!, player));
		return links.get(number)!;
	};
	const join = (over: LinkedSocket, role: "server" | "client") => {
		const session = Object.assign(openSession(`${role} ${over.player}`), { role, player: over.player });
		studio.tests.join(over, session);
		return session;
	};
	return { test, link, hear, join };
}

it("everyone waiting on a playtest shares its deadline, which one that is linked again extends", async (t) => {
	t.after(() => mock.timers.reset());
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const { test, link, hear, join } = linkedTest();
	test.expect(2);
	join(link(1), "server");
	join(link(2, 1), "client");

	assert.deepEqual(await test.connected(3), { connected: false, reason: "it was started with 2 client(s)" });
	mock.timers.tick(89_000);
	const last = test.connected(2);
	mock.timers.tick(1_000);
	assert.deepEqual(await last, { connected: false, reason: "1 of 2 client(s) hasn't connected" });
	assert.equal((await test.connected(2)).connected, false);

	const again = link(2, 1);
	const back = test.connected(1);
	mock.timers.tick(5_000);
	join(again, "client");
	assert.deepEqual(await back, { connected: true, player: 1 });
});

it("a launch is over once each of its DataModels was here, or it ended, or it had its time, however its connections come and go", async (t) => {
	t.after(() => mock.timers.reset());
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const launch = () => {
		const linked = linkedTest();
		linked.test.expect(2);
		const seen = { isOver: false };
		void linked.test.launched().then(() => (seen.isOver = true));
		const isOver = async () => (await Promise.resolve(), seen.isOver);
		return { ...linked, isOver };
	};
	const up = launch();
	up.join(up.link(1), "server");
	up.join(up.link(2, 1), "client");
	up.hear(2, say.gone);
	assert.equal(await up.isOver(), false);
	up.join(up.link(3, 2), "client");
	assert.equal(await up.isOver(), true);

	const refused = launch();
	refused.test.finish("Studio couldn't start it");
	assert.equal(await refused.isOver(), true);

	const flapping = launch();
	for (let second = 0; second < 90; second += 5) {
		assert.equal(await flapping.isOver(), false);
		flapping.link(1);
		mock.timers.tick(5_000);
	}
	assert.equal(await flapping.isOver(), true);
});

const client = (sessionId: string, player: number) =>
	Object.assign(openSession(sessionId), { role: "client", player });

it("a number belongs to the client that has it: one that left takes it along, and names who is open", async () => {
	const { test, link, hear, join } = linkedTest();
	join(link(10), "server");
	const [, , three] = [1, 2, 3].map((player) => join(link(player, player), "client"));
	hear(2, say.gone);
	assert.equal(await test.peer("client", 2), "client 2 left this playtest; open: client 1, 3");
	assert.equal(await test.peer("client", 3), three);
	assert.equal(await test.peer("client", 9), "this playtest has no client 9; open: client 1, 3");
	assert.match(test.describe(), /2 clients \(1, 3\)/);
	hear(1, say.gone);
	assert.equal(await test.peer("client"), three);
	const reloaded = join(link(3, 3), "client");
	assert.equal(await test.peer("client", 3), reloaded);
});

it("a player's name reaches the client that player is on, whatever its number, and one nobody has says who is where", async () => {
	const test = new Playtest(true);
	test.expect(2);
	const named = (session: Session, name: string) => Object.assign(session, { call: async () => ({ content: [], structuredContent: { ok: true, value: name, logs: [] } }) });
	const [one, two] = [named(client("one", 1), "Player2"), named(client("two", 2), "Player1")];
	test.join(Object.assign(client("server", 0), { role: "server" as const }), 0);
	test.join(one, 0);
	const late = test.called("Player1");
	test.join(two, 0);
	assert.equal(await late, two);
	assert.equal(await test.called("Player2"), one);
	assert.equal(await test.called("Bob"), 'no player here is called "Bob"; client 1 is Player2, client 2 is Player1');
});

it("a call for a client on its way back waits as long as the test does, or until its caller goes", async (t) => {
	t.after(() => mock.timers.reset());
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const test = new Playtest(false);
	test.resume([1, 2]);
	const [asked, unnamed] = [test.peer("client", 2), test.peer("client")];
	const two = client("two", 2);
	test.join(two, 0);
	assert.equal(await asked, two);
	const caller = new AbortController();
	const given = test.peer("client", 1, caller.signal);
	caller.abort();
	assert.match(String(await given), /^client 1 /);
	const late = test.peer("client", 1);
	mock.timers.tick(20_000);
	assert.match(String(await late), /^client 1 .*; open: client 2$/);
	assert.equal(await unnamed, two);
});

it("a stop asked for twice says what is still open, and what is left when the test ends is cut off", async () => {
	const { test, link, join } = linkedTest();
	const last = link(1);
	join(last, "server");
	test.finish("the person stopped it");
	assert.equal(await test.stop(), "it is already closing, but 1 of its DataModels are still open");
	test.end("the window left");
	assert.equal(last.readyState, last.CLOSED);
});

it("a call made while its window reconnects waits for it", async () => {
	const answering = () => openAnswering("studio", ["get_tree"], () => ({ content: [{ type: "text", text: "the tree" }] }));
	const before = answering();
	const registry = openRegistry(before);
	registry.remove(before);
	const called = localService(registry).call("get_tree", {});
	registry.add(answering());
	assert.match(JSON.stringify(await called), /the tree/);
});

/** Every order these can come in. Those in one list keep theirs. */
function* orders(lists: string[][]): Generator<string[]> {
	const left = lists.filter((list) => list.length > 0);
	if (left.length === 0) yield [];
	for (const list of left) {
		const rest = left.map((other) => (other === list ? list.slice(1) : other));
		for (const order of orders(rest)) yield [list[0]!, ...order];
	}
}

/** What a playtest's DataModels call it. */
const idOf = (name: string) => name.at(-1)!.repeat(36);

/** A window whose first playtest was just stopped: `old` says which of its DataModels had said hello by then. */
class StoppedWindow {
	private readonly registry = openRegistry();
	private window!: Session;
	private relay!: ReturnType<typeof relayFor>;
	/** In the order Studio linked them. */
	private readonly linked = new Map<string, { number: number; greeted: boolean }>();
	private count = 0;
	readonly first: Playtest;

	constructor(old: Record<string, boolean>, byTart: boolean, isStopped = byTart) {
		this.connect();
		if (byTart) this.window.tests.start(idOf("1"));
		for (const name of Object.keys(old)) this.do(`${name} links`);
		for (const name of Object.keys(old)) if (old[name]) this.do(`${name} greets`);
		this.first = this.window.test!;
		if (isStopped) this.first.finish("the person stopped it");
	}

	private connect(): void {
		this.window = openSession("studio");
		this.registry.add(this.window);
		this.relay = relayFor(this.window);
	}

	private frame(name: string, text: string): void {
		this.relay.hear(this.linked.get(name)!.number, text);
	}

	do(step: string): void {
		const [name, does] = step.split(" ") as [string, string];
		if (does === "links") {
			this.linked.set(name, { number: ++this.count, greeted: false });
			this.frame(name, say.opened);
		} else if (does === "greets") {
			const it = this.linked.get(name)!;
			it.greeted = true;
			const isServer = name.startsWith("server");
			this.frame(name, say.ready(idOf(name), isServer ? undefined : 1));
			const link = this.relay.links.get(it.number)!;
			if (link.readyState !== link.OPEN) return;
			const peer = openSession(name, link as unknown as WebSocket);
			Object.assign(peer, isServer ? { role: "server" } : { role: "client", player: 1 });
			this.window.tests.join(link, peer);
		} else if (does === "goes") {
			this.frame(name, say.gone);
			this.linked.delete(name);
		} else {
			this.connect();
			const before = [...this.linked];
			this.linked.clear();
			for (const [name, { number }] of before) {
				this.linked.set(name, { number, greeted: false });
				this.frame(name, say.opened);
			}
			// A stopped one never answers again.
			for (const [name, { greeted }] of before.reverse()) if (greeted && name.endsWith("2")) this.do(`${name} greets`);
		}
	}

	get described(): string | undefined {
		return this.window.tests.describe(this.window.test);
	}

	/** Who is in the window's playtest, as those who ask it see. */
	get state() {
		const { test } = this.window;
		return { live: test?.live, server: test?.server?.sessionId, clients: test?.clients.map(({ sessionId }) => sessionId), closing: test?.closing, others: test?.describe().includes("not answering") };
	}
}

it("a playtest started while the last one is closing keeps its own server and clients, in whatever order they come and go", () => {
	const old: Record<string, boolean>[] = [{ server1: true, client1: true }, { server1: true, client1: false }, { server1: false }, { client1: true, server1: true }];
	const wrong: string[] = [];
	let tried = 0;
	for (const [setting, byTart] of old.flatMap((names) => [[names, false], [names, true]] as const)) {
		const going = Object.keys(setting).map((name) => [`${name} goes`]);
		for (const more of [[], [["window reconnects"]]]) {
			for (const order of orders([["server2 links", "client2 links", "client2 greets"], ["server2 greets"], ...going, ...more])) {
				if (order.indexOf("server2 greets") < order.indexOf("server2 links")) continue;
				tried++;
				const window = new StoppedWindow(setting, byTart);
				for (const step of order) window.do(step);
				try {
					assert.deepEqual(window.state, { live: true, server: "server2", clients: ["client2"], closing: false, others: false });
					if (setting.server1) assert.equal(window.first.live, false);
				} catch {
					wrong.push(`${JSON.stringify({ ...setting, byTart })}: ${order.join(", ")} -> ${JSON.stringify(window.state)}`);
				}
			}
		}
	}
	assert.equal(wrong.length, 0, `${wrong.length} of ${tried} orders, such as\n${wrong.slice(0, 5).join("\n")}`);
});

it("a person's playtest beside Tart's keeps its own server and clients, however the two mix, and Tart's is the one asked", () => {
	for (const order of orders([["server2 links", "client2 links"], ["client1 links", "client1 greets"], ["server2 greets"], ["client2 greets"]])) {
		if (order.indexOf("server2 greets") < order.indexOf("server2 links") || order.indexOf("client2 greets") < order.indexOf("client2 links")) continue;
		const window = new StoppedWindow({ server1: true }, true, false);
		for (const step of order) window.do(step);
		const { first } = window;
		assert.deepEqual(window.state, { live: true, server: "server1", clients: ["client1"], closing: false, others: false }, String(order));
		assert.match(window.described!, /1 client; 1 other playtest still open$/);
		first.finish("it ended");
		for (const step of ["server1 goes", "client1 goes"]) window.do(step);
		assert.equal(first.live, false);
		assert.deepEqual(window.state, { live: true, server: "server2", clients: ["client2"], closing: false, others: false }, String(order));
		assert.match(window.described!, /1 client, started outside Tart$/);
	}
});

it("a request that names a playtest never gets another one, and a guess that came to nothing isn't the last one", () => {
	const window = openSession("studio");
	const { tests } = window;
	const { hear, links } = relayFor(window);
	const link = (id?: string) => {
		const number = links.size + 1;
		hear(number, say.opened);
		if (id) hear(number, say.ready(id));
		return links.get(number)!;
	};
	const ours = tests.start(idOf("1"));
	const [first, theirs] = [link(idOf("1")), link(idOf("2"))];
	assert.equal(tests.about(idOf("2")), theirs.test);
	ours.finish("it ended");
	const late = link(idOf("1"));
	assert.equal(late.test, ours);
	for (const one of [first, late]) one.drop(true);
	assert.equal(tests.about(idOf("1")), ours, "over, and still not the other one");
	assert.equal(tests.current, theirs.test);
	assert.equal(tests.about("unheard of"), undefined);
	assert.equal(tests.describe(tests.about("unheard of")), undefined);
	theirs.drop(true);
	link().drop(true);
	assert.equal(tests.current, theirs.test);
});

it("a process that takes the bridge over long after it started still waits for the windows to come back", async (t) => {
	const { port } = config;
	t.after(() => (config.port = port));
	config.port = 0;
	t.mock.timers.enable({ apis: ["Date"] });
	const registry = openRegistry();
	t.mock.timers.tick(60_000);
	const bridge = await startBridge(registry, localService(registry));
	t.after(() => bridge.close());
	assert.ok(registry.expectedBy("run_luau") > Date.now());
});
