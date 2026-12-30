import { stripTypeScriptTypes } from "node:module";
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from "quickjs-emscripten";
import { markCleanup } from "./cleanup.js";
import { printReturn, renderLogged } from "./render.js";
import { snippetWords } from "../results.js";
import { RunState, type FromSandbox, type Outcome, type Reply, type Script } from "./thread.js";
import { PACK_JS, unpack } from "./wire.js";

/** What QuickJS counts of a script's memory, which misses the size of most blocks. The worker's MOST_PAGES holds for all of it. */
const MEMORY_LIMIT = 64 * 1024 * 1024;
/** A quarter of what this thread's own stack has room for, so running out is an error the script can catch. */
const STACK_LIMIT = 256 * 1024;
/** More at once is a loop that forgot to await. */
const MAX_WAITING_CALLS = 5_000;
/** What the console may take of memory. How much of it is shown is for the caller to say. */
const MAX_LOG_CHARS = 1_000_000;
const MAX_LOG_ARG_CHARS = 100_000;
/** What replies the script hasn't looked into may take. Past that they go in with it, where its own memory limit holds. */
const MAX_UNOPENED_CHARS = 32_000_000;
/** What a script gets once its time is over to reach its `finally`: this much computing, and this many calls refused. */
const UNWIND_MS = 250;
const MAX_REFUSALS = 20;

/** Errors that say nothing of where. Any other is the script's own, or a tool's. */
const ENGINE_ERRORS = new Set(["SyntaxError", "TypeError", "ReferenceError", "RangeError"]);

/** A way to run a script. `proof` has to parse for it to be what the script means. */
interface Wrapped {
	source: string;
	proof?: string | undefined;
}

const NOTHING_SAID = String.raw`[\s;]|//.*(?:[\n\r\u2028\u2029]|$)|/\*(?:(?!\*/)[^])*\*/`;
/** What it captures is the bracket before the function, if there is one. */
const STARTS_AS_FUNCTION = new RegExp(String.raw`^(?:${NOTHING_SAID})*(\((?:${NOTHING_SAID}|\()*)?(?:async\b|function\b|[\w$]+\s*=>|\([^()]*\)\s*(?::[^=]*)?=>)`);
const IN_BRACKETS = new RegExp(`^(?:${NOTHING_SAID})*\\(([^]*)\\)(?:${NOTHING_SAID})*$`);
const DECLARES = new RegExp(String.raw`^((?:${NOTHING_SAID})*(?:async\b(?:${NOTHING_SAID})*)?)function\b(\s*\*?\s*(?=\())?`);
/** With what follows it, and without: the same characters at the end of a string are part of the function, and only the first of these then parses. */
const ENDS = [/;\s*$/, new RegExp(`;(?:${NOTHING_SAID})*$`)];

const CALLED = "given(tart)";
const AWAITED = "given instanceof Promise ? given : undefined";

function wrapFunction(code: string, runs: string): string {
	return `(async function (__nothing__, __cleanup__) {\nreturn (async (given) => {const result = await (${runs});return result === undefined ? __nothing__ : result;})((${code}\n));\n})`;
}

/**
 * What only parses when `code` is one function and nothing else, or nothing if it can't be one. In brackets, what follows a declaration could call it:
 * as a method it can't be called there, and an arrow function never can. As a key it can't hold a comma.
 */
function proofOfOne(code: string): string | undefined {
	let one = code;
	while (STARTS_AS_FUNCTION.exec(one)?.[1]) {
		if (!IN_BRACKETS.test(one)) return undefined;
		one = one.replace(IN_BRACKETS, "$1");
	}
	const method = one.replace(DECLARES, (_, before: string, nameless?: string) => before + (nameless === undefined ? "" : `${nameless}main`));
	return `(() => ({[${one}\n]: 0, ${method === one ? "" : `${method}\n`}}))`;
}

/** One whole function would never run as a statement, and nobody would wait for one that is called at once. */
function waysToRun(code: string): Wrapped[] {
	const asScript = { source: `(async function (__nothing__, __cleanup__) {\n${code}\n;return __nothing__;\n})` };
	const start = STARTS_AS_FUNCTION.exec(code);
	if (!start) return [asScript];
	const whole = [...new Set(ENDS.map((end) => code.replace(end, "")))];
	return [
		...whole.map((one) => ({ source: wrapFunction(one, CALLED), proof: proofOfOne(one) })).filter(({ proof }) => proof !== undefined),
		...(start[1] ? whole.map((one) => ({ source: wrapFunction(one, AWAITED) })) : []),
		asScript,
	];
}

/** Fallback TS type-stripper used only when QuickJS rejects a snippet with a SyntaxError. */
function stripTsFallback(wrapped: string): string | undefined {
	try {
		const stripped = stripTypeScriptTypes(wrapped, { mode: "strip" });
		return stripped !== wrapped ? stripped : undefined;
	} catch {
		return undefined;
	}
}

function renderLogArg(arg: unknown): string {
	if (typeof arg === "string") return renderLogged(arg);
	const { text, left, sections } = printReturn(arg, MAX_LOG_ARG_CHARS);
	return text + (left ? `\n…[${left}]` : "") + (sections ? `\n${sections}` : "");
}

/** What `tart` has besides its tools. The names are the keys of `builtins` below. */
export const TART_BUILTINS = ["status", "help", "search", "out", "places", "place", "open", "close", "save", "sync", "publish", "key"] as const;

/** Gives a script `luau`, says when it is first looked at, and gets out of the way of one that sets its own. */
const LEND_JS = `(json, told) => {
	const set = (value) => Object.defineProperty(globalThis, "luau", { value, writable: true, configurable: true });
	Object.defineProperty(globalThis, "luau", { configurable: true, set, get: () => (told(), set(Object.freeze(JSON.parse(json))), luau) });
}`;

/** Gives back what starts a script and what hands it an answer. Everything a script must not reach or imitate stays inside the closure. */
const BOOTSTRAP_JS = `
((callHost, readHost, toolsHost, logHost, sleepHost, cleanupHost, doneHost) => {
"use strict";
const { parse, stringify } = JSON;
${PACK_JS}
const write = (level) => (...args) => logHost(level, stringify(pack(args, [])));
globalThis.console = { log: write("log"), info: write("info"), warn: write("warn"), error: write("error") };

const waiting = { __proto__: null };
const answerTo = (id) => new Promise((resolve) => void (waiting[id] = resolve));
function resume(id, ...answer) {
	const resolve = waiting[id];
	delete waiting[id];
	resolve(answer);
}

const activeTimers = new Set();
let nextTimerId = 1;
globalThis.setTimeout = (callback, delayMs, ...args) => {
	const id = nextTimerId++;
	activeTimers.add(id);
	answerTo(sleepHost(Number(delayMs) || 0))
		.then(() => {
			if (activeTimers.delete(id)) return callback(...args);
		})
		.catch((err) => console.error("setTimeout callback failed: " + err));
	return id;
};
globalThis.clearTimeout = (id) => void activeTimers.delete(id);

const { finally: finallyOf } = Promise.prototype;
Promise.prototype.finally = function (callback) {
	if (typeof callback !== "function") return finallyOf.call(this, callback);
	return finallyOf.call(this, async () => {
		cleanupHost(1);
		try {
			return await callback();
		} finally {
			cleanupHost(-1);
		}
	});
};

/** What a lone string is plainly meant as. */
const MAIN_OPTION = { __proto__: null, run_luau: "code", close: "place", save: "place", sync: "project", publish: "project" };

function encodeOptions(name, options) {
	if (typeof options === "string" && name in MAIN_OPTION) options = { [MAIN_OPTION[name]]: options };
	const given = Array.isArray(options) ? "an array" : options === null ? "null" : typeof options === "object" ? "" : "a " + typeof options;
	if (given) {
		throw new TypeError("tart." + name + "() takes a single options object, not " + given + ". Example: await tart.run_luau({ code: luau }) — or call await tart.help('" + name + "') for its arguments.");
	}
	const refuse = (key, why) => {
		throw new TypeError("tart." + name + "() can't send " + (key ? stringify(key) : "its options") + ": " + why);
	};
	const parents = [];
	return stringify(options, function (key, value) {
		while (parents.length > 0 && parents[parents.length - 1] !== this) parents.pop();
		if (value instanceof Promise) refuse(key, "it is a promise, so await it first");
		if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") refuse(key, "it is a " + typeof value);
		if (typeof value === "number" && !Number.isFinite(value)) refuse(key, "it is " + value);
		if (typeof value === "object" && value !== null) {
			if (parents.includes(value)) refuse(key, "it contains itself");
			parents.push(value);
		}
		return value;
	});
}

${snippetWords.toString()}

/** A reply reads as the object it is, but its text stays outside until the script looks into it: many only pass it on. */
function openLater(id, names, isSnippet, text, words) {
	const reply = {};
	const fields = names.split(",");
	const open = (json) => {
		const opened = parse(json);
		if (isSnippet) envelopes.set(opened.data, "snippet");
		for (const image of opened.images ?? []) image[IMAGE] = image.index;
		return opened;
	};
	let opened = text === undefined ? undefined : open(text);
	const read = () => (opened ??= open(readHost(id)));
	for (const field of fields) {
		Object.defineProperty(reply, field, { enumerable: true, configurable: true, get: () => read()[field], set: (value) => void (read()[field] = value) });
	}
	if (!fields.includes("text")) {
		// Left out of its fields, so that a returned reply doesn't say everything twice.
		const own = (value) => void Object.defineProperty(reply, "text", { value, enumerable: true, configurable: true, writable: true });
		Object.defineProperty(reply, "text", { configurable: true, get: () => (isSnippet ? snippetWords(read().data, stringify) : undefined) ?? words ?? stringify(read().data), set: own });
	}
	envelopes.set(reply, "reply");
	unopened.set(reply, () => (opened === undefined && Object.keys(reply).join() === names ? id : undefined));
	return reply;
}

// Not async: that would keep the interrupt that ends a script which never awaits, as a rejection nobody looks at.
function invoke(name, options = {}, place = "") {
	try {
		return answerOf(callHost(name, encodeOptions(name, options), place));
	} catch (err) {
		return Promise.reject(err);
	}
}

async function answerOf(id) {
	const [kind, names, text, words] = await answerTo(id);
	if (kind === "error") throw new Error(text);
	return kind === "" ? parse(text) : openLater(id, names, kind === "snippet", text, words);
}

/** What is asked of a window and served by Tart itself. */
const ON_WINDOW = ["close", "save", "sync"];
const onWindow = (place) => Object.fromEntries(ON_WINDOW.map((name) => [name, (options) => invoke(name, options, place)]));
const optionsOf = (options) => (options && typeof options === "object" ? options : {});
const builtins = {
	status: () => invoke("tart_status"),
	help: (asked, options) => invoke("tart_help", typeof asked === "object" && asked ? asked : { tool: asked, ...optionsOf(options) }),
	out: (id, options) => {
		const asked = typeof id === "object" && id ? { ...id } : { id: String(id ?? ""), ...optionsOf(options) };
		if (asked.grep instanceof RegExp) asked.grep = asked.grep.source;
		return invoke("tart_out", asked);
	},
	places: () => invoke("tart_places"),
	place: (name) => bind(String(name)),
	open: async (file, options) => {
		const { handle, text } = await invoke("open", typeof file === "object" && file ? file : { file, ...optionsOf(options) });
		// Whatever else the script returns, where its calls go from now on is said.
		console.info("tart.open: " + text);
		return bind(handle, text);
	},
	...onWindow(),
	publish: (options) => invoke("publish", options),
	key: () => invoke("key"),
};
builtins.search = builtins.help;

const camel = (name) => name.replace(/_(\\w)/g, (_, letter) => letter.toUpperCase());
/** Every spelling of a tool, to its name. */
const tools = { __proto__: null };
/** What the script looked for in vain. */
const missed = [];

function bind(place, text) {
	const named = () => place || "tart";
	const own = place ? { ...builtins, name: place, text, ...onWindow(place), publish: (options) => invoke("publish", options, place) } : builtins;
	const names = () => [...(place ? ON_WINDOW : Object.keys(builtins)), ...new Set(Object.values(tools))];
	const handle = new Proxy({}, {
		ownKeys: names,
		has: (_target, prop) => names().includes(prop),
		getOwnPropertyDescriptor: (_target, prop) => (names().includes(prop) ? { value: handle[prop], enumerable: true, configurable: true } : undefined),
		get(target, prop) {
			if (prop === Symbol.toPrimitive || prop === "toString" || prop === "toJSON") return named;
			if (Object.hasOwn(own, prop)) return own[prop];
			if (prop in tools) return (options) => invoke(tools[prop], options, place);
			if (typeof prop === "string" && prop !== "then" && !(prop in target)) missed.push(prop);
			return target[prop];
		},
	});
	handles.set(handle, place ? "tart.place(" + stringify(place) + ")" : "tart");
	return handle;
}
const tart = (globalThis.tart = bind(""));

/** The engine says only "not a function", and not of what. */
function explained(error, main) {
	if (!(error instanceof TypeError) || error.message !== "not a function") return error;
	const source = String(main);
	const name = missed.find((one) => source.includes("." + one + "("));
	return name === undefined ? error : Object.assign(new TypeError("tart has no " + name + "(). It has: " + Object.keys(tart).join(", ")), { stack: error.stack });
}

const NOTHING = Symbol("nothing");
async function produce(main) {
	const result = await main(NOTHING, cleanupHost);
	if (result === NOTHING) return "";
	for (;;) {
		const unawaited = [];
		const packed = pack(result, unawaited);
		if (unawaited.length === 0) return stringify(packed);
		// A call the script forgot to await is still one whose answer it returned.
		await Promise.all(unawaited.map(async (promise) => settled.set(promise, await promise)));
	}
}
function start(main) {
	for (const name of toolsHost().split(",")) tools[name] = tools[camel(name)] = name;
	for (const name of [...Object.keys(builtins), ...Object.keys(tools)]) globalThis[name] ??= tart[name];
	void produce(main).then((packed) => doneHost(true, packed), (error) => doneHost(false, explained(error, main)));
}
return [start, resume];
})`;

/**
 * One isolate in a WebAssembly instance of its own, set up before it is needed and thrown away after one script, so
 * nothing a script breaks or fills outlives it. Setting it up costs more than everything else Tart does for a call,
 * so it happens between calls instead of during one.
 */
export class Sandbox {
	private readonly runtime: QuickJSRuntime;
	private readonly vm: QuickJSContext;
	/** What the script waits for. */
	private readonly calls = new Set<number>();
	private readonly sleeps = new Map<NodeJS.Timeout, () => void>();
	/** Replies the script hasn't looked into. */
	private readonly unopened = new Map<number, Reply>();
	private unopenedChars = 0;
	private logChars = 0;
	private logsFull = false;
	private state = new RunState();
	/** What the script ended with: its packed value and the replies still unopened then, or what it threw. */
	private result: { packed: string; unopened: ReadonlyMap<number, Reply> } | { error: string } | undefined;
	/** What broke the instance itself. Nothing in it may run after that. */
	private broken: string | undefined;
	private interrupted = false;
	private tools = "";
	/** How many the script has. */
	private lines = 1;
	private lastId = 0;
	private refusals = 0;
	/** How many `finally` blocks the script is in. */
	private cleaning = 0;
	private unwindingMs = 0;
	private wake: () => void = () => {};
	private readonly start: QuickJSHandle;
	private readonly resume: QuickJSHandle;
	private over = false;

	constructor(private readonly quickJs: QuickJSWASMModule, private readonly send: (message: FromSandbox) => void) {
		this.runtime = quickJs.newRuntime();
		this.runtime.setMemoryLimit(MEMORY_LIMIT);
		this.runtime.setMaxStackSize(STACK_LIMIT);
		this.runtime.setInterruptHandler(() => this.shouldInterrupt());
		this.vm = this.runtime.newContext();
		const hosts = [
			this.vm.newFunction("call", (name, args, place) => this.callTool(this.vm.getString(name), this.vm.getString(args), this.vm.getString(place))),
			this.vm.newFunction("read", (id) => this.vm.newString(this.open(this.vm.getNumber(id)))),
			this.vm.newFunction("tools", () => this.vm.newString(this.tools)),
			this.vm.newFunction("log", (level, args) => this.log(this.vm.getString(level), unpack(this.vm.getString(args), this.unopened).value as unknown[])),
			this.vm.newFunction("sleep", (delay) => this.sleep(this.vm.getNumber(delay))),
			this.vm.newFunction("cleanup", (change) => void (this.cleaning += this.vm.getNumber(change))),
			this.vm.newFunction("done", (ok, value) => {
				this.result = this.vm.dump(ok) ? { packed: this.vm.getString(value), unopened: new Map(this.unopened) } : { error: this.describe(value) };
			}),
		];
		const bootstrap = this.vm.unwrapResult(this.vm.evalCode(BOOTSTRAP_JS, "tart-bootstrap.js"));
		const entries = this.vm.unwrapResult(this.vm.callFunction(bootstrap, this.vm.undefined, ...hosts));
		this.start = this.vm.getProp(entries, 0);
		this.resume = this.vm.getProp(entries, 1);
	}

	async run({ code, luau, lent, limit, tools, state }: Script): Promise<Outcome> {
		const { vm } = this;
		this.state = new RunState(state);
		this.tools = tools;
		this.lines = code.split("\n").length;
		const fail = (error: string): Outcome => ({ error, cut: this.interrupted || this.broken !== undefined || this.result === undefined, images: [] });
		try {
			this.state.enter();
			if (luau !== undefined) this.setGlobal("luau", `Object.freeze(${JSON.stringify(luau)})`);
			else if (lent !== undefined) this.lend(lent);

			const main = this.compile(code);
			if (typeof main === "string") return fail(main);
			this.enter(() => vm.unwrapResult(vm.callFunction(this.start, vm.undefined, main)));
			await this.settled();
			this.state.enter();
			if (this.broken !== undefined || this.result === undefined) return fail(this.broken ?? this.state.reason);
			if ("error" in this.result) return fail(this.result.error);
			const { packed, unopened } = this.result;
			if (packed === "") return { cut: false, images: [] };
			const { value, images, replies } = unpack(packed, unopened);
			return { cut: false, returned: { packed, replies, printed: printReturn(value, limit) }, images };
		} catch (err) {
			return fail(err instanceof Error ? err.message : String(err));
		} finally {
			// Nothing in it is freed one by one: the whole instance goes when the last reference to it does.
			this.over = true;
			for (const timer of this.sleeps.keys()) clearTimeout(timer);
			this.state.rest();
		}
	}

	answer(id: number, { kind, json, names, text }: Reply): void {
		this.calls.delete(id);
		const passesOn = (kind === "reply" || kind === "snippet") && this.unopenedChars + json.length <= MAX_UNOPENED_CHARS;
		if (passesOn) {
			this.unopened.set(id, { kind, json, names });
			this.unopenedChars += json.length;
		}
		this.wakeScript(id, kind, names, passesOn ? undefined : json, text);
	}

	/** Its time is over: whatever it does next tells it so. */
	end(): void {
		for (const wakeUp of [...this.sleeps.values()]) wakeUp();
		this.wake();
	}

	/**
	 * Waits for the script and every call it made, awaited or not, so nothing of it is left running once its result is
	 * out. Once time is over it only waits for what the script still does to clean up.
	 */
	private async settled(): Promise<void> {
		for (;;) {
			const scriptDone = this.broken !== undefined || this.result !== undefined || (this.state.ended && this.calls.size + this.sleeps.size === 0);
			if (scriptDone && this.calls.size === 0) return;
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
		}
	}

	/** The script as a function, or what is wrong with it. */
	private compile(code: string): QuickJSHandle | string {
		const ways = waysToRun(code);
		let problem = "";
		// Raw JS first; Node's type stripper only runs when QuickJS rejects the syntax.
		for (const strip of [(raw: string) => raw, stripTsFallback]) {
			for (const { source, proof } of ways) {
				if (proof !== undefined && this.faultOf(strip(proof) ?? proof) !== undefined) continue;
				const js = strip(source);
				if (js === undefined) continue;
				const main = this.parse(js);
				if (typeof main !== "string") return this.withMarks(js, main);
				// An error in the stripped script would be about text the agent didn't write.
				if (js === source) problem = main;
			}
		}
		return problem;
	}

	private withMarks(source: string, main: QuickJSHandle): QuickJSHandle | string {
		const marked = markCleanup(source, (changed) => this.faultOf(changed));
		return marked === source ? main : this.parse(marked);
	}

	private faultOf(source: string): string | undefined {
		const parsed = this.parse(source);
		if (typeof parsed === "string") return parsed;
		parsed.dispose();
		return undefined;
	}

	/** `source` as a function, or what the parser has against it. It is a lone function expression, so evaluating it runs nothing. */
	private parse(source: string): QuickJSHandle | string {
		const evaluated = this.vm.evalCode(source, "tart-script.js");
		return evaluated.error ? this.describe(evaluated.error) : evaluated.value;
	}

	/** Over time, code gets a moment to reach its `finally`. How long it may stay there is for the other thread to say. */
	private shouldInterrupt(): boolean {
		this.state.beat();
		const { overrunMs } = this.state;
		if (overrunMs <= 0 || this.cleaning > 0) return false;
		if (this.unwindingMs + Math.min(overrunMs, this.state.stretchMs) <= UNWIND_MS) return false;
		return (this.interrupted = true);
	}

	private setGlobal(name: string, source: string): void {
		this.vm.unwrapResult(this.vm.evalCode(source)).consume((handle) => this.vm.setProp(this.vm.global, name, handle));
	}

	private lend(luau: NonNullable<Script["lent"]>): void {
		const told = this.vm.newFunction("told", () => void this.send({ usesLent: true }));
		const define = this.vm.unwrapResult(this.vm.evalCode(LEND_JS));
		this.vm.unwrapResult(this.vm.callFunction(define, this.vm.undefined, this.vm.newString(JSON.stringify(luau)), told));
	}

	/** Sent at once, so what a script said before it got stuck is not lost with it. */
	private log(level: string, args: unknown[]): void {
		const line = (level === "log" || level === "info" ? "" : `[${level}] `) + args.map(renderLogArg).join(" ");
		this.logsFull ||= this.logChars + line.length > MAX_LOG_CHARS;
		if (this.logsFull) return this.state.dropLog(line.length);
		this.logChars += line.length;
		this.send({ log: line });
	}

	/** The id its answer will come under. */
	private callTool(name: string, argsJson: string, place: string): QuickJSHandle {
		const id = ++this.lastId;
		const cleaning = this.cleaning > 0;
		if (!cleaning && this.state.ended && ++this.refusals > MAX_REFUSALS) {
			// It keeps asking, so it isn't on its way out. Without an answer it stops here.
			this.interrupted = true;
			return this.vm.newNumber(id);
		}
		if (this.calls.size >= MAX_WAITING_CALLS) throw new Error(`${MAX_WAITING_CALLS} tart calls are still waiting for their answers. Await them as you go`);
		this.calls.add(id);
		this.send({ call: { id, name, argsJson, place, cleaning } });
		return this.vm.newNumber(id);
	}

	private open(id: number): string {
		const { json } = this.unopened.get(id)!;
		this.unopened.delete(id);
		this.unopenedChars -= json.length;
		return json;
	}

	private sleep(delayMs: number): QuickJSHandle {
		const id = ++this.lastId;
		const cleaning = this.cleaning > 0;
		// Thrown where the script went to sleep, so it unwinds from there.
		if (!cleaning && this.state.ended) throw new Error(this.state.reason);
		const wakeUp = () => {
			clearTimeout(timer);
			this.sleeps.delete(timer);
			this.wakeScript(id);
		};
		const timer = setTimeout(wakeUp, delayMs);
		// Cleanup sleeps on.
		this.sleeps.set(timer, cleaning ? () => {} : wakeUp);
		return this.vm.newNumber(id);
	}

	/** Hands the script what it waits for. */
	private wakeScript(id: number, ...answer: (string | undefined)[]): void {
		const { vm } = this;
		if (!this.over && this.broken === undefined) {
			this.enter(() => {
				const given = answer.map((part) => (part === undefined ? vm.undefined : vm.newString(part)));
				vm.unwrapResult(vm.callFunction(this.resume, vm.undefined, vm.newNumber(id), ...given)).dispose();
				for (const handle of given) handle.dispose();
			});
		}
		this.wake();
	}

	/** Runs code of the script's and all that follows from it, which can leave the instance broken. */
	private enter(work: () => void): void {
		this.state.enter();
		try {
			work();
			const jobs = this.runtime.executePendingJobs();
			if (jobs.error) throw new Error(this.describe(jobs.error));
		} catch (err) {
			this.broken ??= `The sandbox broke: ${(err as Error).message}`;
		} finally {
			if (this.cleaning === 0) this.unwindingMs += Math.min(this.state.overrunMs, this.state.stretchMs);
			this.state.rest();
		}
	}

	/** What was thrown, in words. The line comes last, since hints go by how an error begins. */
	private describe(thrown: QuickJSHandle): string {
		const dumped = this.vm.dump(thrown);
		// With no room left even for its error, QuickJS throws null.
		if (dumped === null && this.quickJs.getWasmMemory().buffer.byteLength > MEMORY_LIMIT) return "InternalError: out of memory";
		if (typeof dumped !== "object" || dumped === null) return String(dumped);
		const record = dumped as { name?: unknown; message?: unknown; stack?: unknown };
		const name = typeof record.name === "string" ? record.name : "Error";
		const message = typeof record.message === "string" ? record.message : JSON.stringify(dumped);
		const [, wrapped] = (this.lines > 1 && ENGINE_ERRORS.has(name) && /tart-script\.js:(\d+)/.exec(String(record.stack))) || [];
		// The wrapper has a line before the script's first, and what the script leaves open is missed after its last.
		return `${name}: ${message}${wrapped ? ` (line ${Math.min(Number(wrapped) - 1, this.lines)})` : ""}`;
	}
}
