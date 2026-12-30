import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { RequestLimits } from "../limits.js";
import { runPlaytestOnce } from "../playtest-run.js";
import { withErrorHint } from "./error-hints.js";
import { Deadline } from "./deadline.js";
import { QuickJsExecutor } from "./executor.js";
import { TART_BUILTINS } from "./sandbox.js";

const shared = new QuickJsExecutor();
function run(code: string, timeoutMs = 5_000) {
	return shared.execute(code, { deadline: new Deadline(timeoutMs), tools: ["run_luau", "get_tree"], invoke: async () => ({ value: {} }) });
}

it("the list of what tart has besides its tools names only what is there", async () => {
	// A tool is a new function each time it's asked for.
	const { value } = await run(`return ${JSON.stringify([...TART_BUILTINS, "run_luau"])}.filter((name) => tart[name] === tart[name]);`);
	assert.deepEqual(value, TART_BUILTINS);
});

describe("a tool's name", () => {
	const calls = async (code: string) => {
		const made: unknown[] = [];
		const { error } = await shared.execute(code, {
			deadline: new Deadline(5_000),
			tools: ["run_luau", "get_tree"],
			invoke: async (name, args, _limits, place) => (made.push([name, args, place]), { value: name === "open" ? { handle: "Game_ab12", text: "Game_ab12 is open" } : {} }),
		});
		return error ?? made;
	};

	it("is found bare, in camel case and on a place, and a lone string is what it plainly means", async () => {
		const run = ["run_luau", { code: "x" }, undefined];
		assert.deepEqual(await calls('await run_luau({ code: "x" }); await runLuau({ code: "x" }); await tart.runLuau("x"); await place("A").runLuau("x")'), [run, run, run, ["run_luau", { code: "x" }, "A"]]);
		assert.deepEqual(await calls('await tart.close("A"); await tart.close(); await tart.place("A").close(); await place("A").help("query")'), [["close", { place: "A" }, undefined], ["close", {}, undefined], ["close", {}, "A"], ["tart_help", { tool: "query" }, undefined]]);
	});

	it("that nothing has is undefined, and calling it says what there is", async () => {
		assert.deepEqual(await calls('if (tart.screenshot || tart.place("A").data || "data" in tart) throw new Error("there"); await tart.screenshot?.()'), []);
		assert.match(String(await calls("return await tart.screenshot({})")), /^TypeError: tart has no screenshot\(\)\. It has: .*run_luau, get_tree/);
		assert.equal(await calls("tart.screenshot; const x = {}; x.y()"), "TypeError: not a function");
	});

	it("leaves the script's own variables of that name alone", async () => {
		assert.deepEqual(await calls("const place = 1, status = 2; let out = place + status; if (out !== 3) throw new Error('taken')"), []);
	});

	it("open gives a place that says its name and what it is", async () => {
		assert.deepEqual(await calls('const o = await tart.open("a.rbxl"); if (o.name !== "Game_ab12" || !o.text.match(/is open/) || o.data !== undefined) throw new Error("no"); await o.get_tree()'), [["open", { file: "a.rbxl" }, undefined], ["get_tree", {}, "Game_ab12"]]);
	});
});

describe("a script that is one whole function", () => {
	it("is told from one below a line of slashes at once", async () => {
		const line = "/".repeat(5_000);
		const { value } = await shared.execute(`${line}\n${line}\nconst a = 1;\nreturn a;`, { deadline: new Deadline(5_000), tools: [], invoke: async () => ({ value: {} }) });
		assert.equal(value, 1);
	});

	const answered = async (code: string) => {
		let calls = 0;
		const { value, error, returned } = await shared.execute(code, { deadline: new Deadline(5_000), tools: ["run_luau"], invoke: async () => (calls++, { value: { data: 7 } }) });
		assert.equal(error, undefined, code);
		return { calls, value, returned: returned !== undefined };
	};
	const BODY = '{\n\tconst r = await tart.run_luau({ code: "x" });\n\treturn r.data;\n}';

	it("runs, in every way one is written", async () => {
		for (const code of [
			`async () => ${BODY}`,
			`// what it does\n/* and */ /* why */\nasync () => ${BODY};\n`,
			`(async () => ${BODY})`,
			`async function () ${BODY}`,
			`async function main() ${BODY}`,
			`async function main() ${BODY} // done`,
			`async function main(): Promise<number> ${BODY}`,
			`async function main() ${BODY.replace("return r.data", "return r ? r.data : main()")}`,
			`async function main() ${BODY}; /* done */\n// { and out }\n`,
			`async () => ${BODY}; // done`,
			`async (): Promise<number> => ${BODY}`,
			`async (tart) => ${BODY}`,
			`(async () => ${BODY})();`,
			`(async function () ${BODY});`,
			`(async function () ${BODY}());`,
			`((async function main() ${BODY})) // done`,
			`(async () => ${BODY})().catch((err) => console.error(err)); // done`,
			`(async (): Promise<number> => ${BODY}); // done`,
			`((tart) => ${BODY.replace("await ", "").replace("return r.data", "return r.then((all) => all.data)")})`,
			`async function main() ${BODY}\nreturn await main();`,
		]) {
			assert.deepEqual(await answered(code), { calls: 1, value: 7, returned: true }, code);
		}
	});

	it("keeps a string at its end that looks like a comment", async () => {
		for (const code of ['async () => "ready; // ok"', 'function main() { return "ready; // ok" }']) assert.equal((await answered(code)).value, "ready; // ok", code);
	});

	it("may have a line in it that begins with a bracket", async () => {
		assert.equal((await answered("function main() {\n[1, 2].forEach((n) => n);\nif (tart) {}\n(() => {})();\nreturn 7;\n}")).value, 7);
	});

	it("has returned nothing when it doesn't, like any other script", async () => {
		for (const code of ['async () => { await tart.run_luau({ code: "x" }); }', '(async () => { await tart.run_luau({ code: "x" }); })();', 'await tart.run_luau({ code: "x" });']) {
			assert.deepEqual(await answered(code), { calls: 1, value: undefined, returned: false }, code);
		}
	});

	it("isn't a helper with a line below that would call it in brackets", async () => {
		for (const line of ['(() => { console.log(check("a")); })();', '  (() => { console.log(check("a")); })(); // {}', '(() => { console.log(check("a")); })(); // {}', '["a"].forEach((one) => console.log(check(one)));', 'console.log(check("a"));']) {
			const { error, logs } = await run(`function check(one) {\n\treturn one + 1;\n}\n${line}`);
			assert.deepEqual([error, logs], [undefined, ["a1"]], line);
		}
		for (const start of ["async function", "async /* a */ function", "/* a */ async /* b */ /* c */ function /* d */", "async // a\nfunction", "// a\rfunction", "function*", "function /* a */ *"]) {
			const { logs } = await run(`${start} check() { console.log("wrong"); }\n(() => console.log("right"))();`);
			assert.deepEqual(logs, start.includes("\n") ? [] : ["right"], start);
		}
	});

	it("is only called, and only waited for, when that is all there is", async () => {
		for (const code of [
			'(() => { console.log("right"); return () => console.log("wrong"); })();',
			'(async () => { console.log("right"); return () => console.log("wrong"); })();',
			'(console.log("right"), { then() { console.log("wrong"); } });',
			'(() => ({ then: console.log("right") ?? (() => console.log("wrong")) }))();',
			'(() => console.log(typeof given === typeof result ? "right" : "wrong"))();',
			'(function check() { console.log("right"); return check; })();',
			'(function () { console.log("right"); return () => console.log("wrong"); }());',
			'(() => console.log("right"))() ?? "done";',
			'(() => (console.log("right"), { cleanup: () => console.log("wrong") }))().cleanup;',
			'(() => console.log("wrong")) && console.log("right");',
			'(() => console.log("wrong")).name || (() => console.log("wrong")); console.log("right");',
			'(() => console.log("wrong"), console.log("right"));',
			'(function () { console.log("wrong"); }, status); // no call\nconsole.log("right");',
			'(function () { console.log("wrong"); }, tart, console.log("right"));',
			'() => console.log("wrong"), console.log("right");',
			'(() => console.log("wrong")), () => console.log("wrong"); console.log("right");',
		]) {
			const { error, logs } = await run(code);
			assert.deepEqual([error, logs], [undefined, ["right"]], code);
		}
	});

	it("still has its own lines, and its `finally` counts as cleanup", async () => {
		assert.match((await run("async () => {\n\tconst r = {};\n\treturn r.x.y;\n}")).error!, /\(line 3\)$/);
		const called: string[] = [];
		const { error } = await shared.execute("async () => { try { await new Promise((r) => setTimeout(r, 60000)); } finally { await tart.get_logs(); } }", {
			deadline: new Deadline(50),
			invoke: async (name) => (called.push(name), { value: null }),
		});
		assert.match(error!, /timed out/);
		assert.deepEqual(called, ["get_logs"]);
	});
});

describe("sandbox timers", () => {
	it("waits, passes args, and fires in delay order", async () => {
		const startedAt = Date.now();
		const result = await run(`
			const order = [];
			setTimeout((name) => order.push(name), 60, "late");
			setTimeout((name) => order.push(name), 10, "early");
			await new Promise((resolve) => setTimeout(resolve, 120));
			return order;`);
		assert.equal(result.error, undefined);
		assert.deepEqual(result.value, ["early", "late"]);
		assert.ok(Date.now() - startedAt >= 110);
	});

	it("clearTimeout cancels, and a throwing callback is logged without ending the script", async () => {
		const result = await run(`
			let fired = false;
			clearTimeout(setTimeout(() => { fired = true; }, 5));
			setTimeout(() => { throw new Error("boom"); }, 5);
			await new Promise((resolve) => setTimeout(resolve, 40));
			return fired;`);
		assert.equal(result.value, false);
		assert.ok(result.logs.some((line) => line.includes("boom")));
	});

	it("drops leftover timers on return and still enforces the deadline", async () => {
		const leftover = await run("setTimeout(() => {}, 30); return 1;");
		assert.equal(leftover.value, 1);
		await new Promise((resolve) => setTimeout(resolve, 60));

		const tooLong = await run("await new Promise((resolve) => setTimeout(resolve, 60000));", 100);
		assert.match(tooLong.error ?? "", /timed out after 100ms/);
	});
});

describe("tool arguments", () => {
	it("are refused by name when they can't be sent, before any tool runs", async () => {
		const sent: unknown[] = [];
		const attempt = async (args: string) => {
			const invoke = async (_name: string, given: Record<string, unknown>) => (sent.push(given), { value: null });
			return (await shared.execute(`return tart.query(${args});`, { deadline: new Deadline(5_000), invoke })).error;
		};
		assert.match((await attempt("() => 1"))!, /takes a single options object, not a function/);
		assert.match((await attempt("null"))!, /takes a single options object, not null/);
		assert.match((await attempt("{ root: () => 1 }"))!, /tart\.query\(\) can't send "root": it is a function/);
		assert.match((await attempt("{ root: Promise.resolve(1) }"))!, /can't send "root": it is a promise, so await it first/);
		assert.match((await attempt("{ roots: [NaN] }"))!, /can't send "0": it is NaN/);
		assert.match((await attempt("(() => { const a = { b: {} }; a.b.c = a; return a; })()"))!, /can't send "c": it contains itself/);
		assert.match((await attempt("{ count: 1n }"))!, /can't send "count": it is a bigint/);
		assert.equal(sent.length, 0);
		assert.equal(await attempt("(() => { const shared = {}; return { a: shared, b: [shared], root: undefined }; })()"), undefined);
		assert.equal(await attempt(""), undefined);
		assert.deepEqual(sent, [{ a: {}, b: [{}] }, {}]);
	});
});

describe("the deadline", () => {
	const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	it("counts the script's own time, not the time its tools are allowed", async () => {
		await run("return 1;");
		const deadline = new Deadline(150);
		const result = await shared.execute("await tart.playtest({}); return 'done';", {
			deadline,
			invoke: async () => {
				const running = deadline.startTool(1_000);
				await wait(300);
				running.end();
				return { value: null };
			},
		});
		assert.equal(result.value, "done");
	});

	it("isn't given back by a tool call, so a loop that polls still ends", async () => {
		const deadline = new Deadline(200);
		const startedAt = Date.now();
		const result = await shared.execute("for (;;) { await tart.status(); await new Promise((r) => setTimeout(r, 20)); }", {
			deadline,
			invoke: async () => {
				deadline.startTool(1_000).end();
				return { value: null };
			},
		});
		assert.match(result.error ?? "", /timed out after 200ms/);
		assert.ok(Date.now() - startedAt < 2_000);
	});
});

describe("a script that goes wrong", () => {
	it("can recurse without end, in its own code or a built-in's, and still clean up", async () => {
		const deep = "let a = []; for (let i = 0; i < 300000; i++) a = [a]; a.flat(Infinity);";
		for (const code of ["f([1]);", "await tart.status(); f([1]);", deep, `await tart.status(); ${deep}`]) {
			const result = await run(`const f = (list) => list.map(() => f(list)); try { ${code} } finally { await tart.status(); console.log("tidied"); }`);
			assert.deepEqual([result.error, result.logs], ["InternalError: stack overflow", ["tidied"]]);
		}
	});

	it("is told the line of what the engine has against it, last, and never one it doesn't have", async () => {
		for (const [code, expected] of [
			["const a = 1;\nconst r = {};\nreturn r.x.y;", /^TypeError: cannot read property 'y' of undefined \(line 3\)$/],
			["const a = 1;\nconst r = { a: 1;\nreturn r;", /^SyntaxError: .* \(line 2\)$/],
			["const a = 1;\nif (a) {\nreturn a;", /^SyntaxError: .* \(line 3\)$/],
			["const a: number = 1;\nreturn nope;", /^ReferenceError: .* \(line 2\)$/],
			["await tart.status();\nawait null;\nJSON.parse('{');", /^SyntaxError: .* \(line 3\)$/],
			["const a = 1;\nreturn await tart.screenshot({});", /^TypeError: tart has no screenshot.* \(line 2\)$/],
			["const a = 1;\nthrow new Error('mine');", /^Error: mine$/],
			["return nope;", /^ReferenceError: [^(]*$/],
		] as const) {
			assert.match((await run(code)).error ?? "", expected);
		}
	});

	it("ends alone when it uses up all its memory", async () => {
		const executor = new QuickJsExecutor();
		const execute = (code: string) => executor.execute(code, { deadline: new Deadline(5_000), invoke: async () => ({ value: {} }) });
		const other = execute("await new Promise((r) => setTimeout(r, 300)); return 'fine';");
		const fills = [
			"const a = []; for (;;) a.push([a.length]);",
			"const a = []; while (a.length < 10) a.push(new Uint8Array(30e6)); return 'got 300 MB';",
			// No room is left for its own error either.
			"const a = [1, 2, 3, 4].map(() => new Uint8Array(55e6)); for (;;) a.push([a.length]);",
		];
		for (const fill of fills) assert.match((await execute(fill)).error ?? "", /out of memory/, fill);
		assert.equal((await execute("return 1;")).value, 1);
		assert.equal((await other).value, "fine");
	});

	it("isn't given as long as its tools may take to wait for them without awaiting", { timeout: 10_000 }, async () => {
		const deadline = new Deadline(60_000);
		const startedAt = Date.now();
		const result = await new QuickJsExecutor({ stretchMs: 100 }).execute("while (!tart.status().text) {}", {
			deadline,
			invoke: async () => {
				deadline.startTool(1_000);
				return { value: null };
			},
		});
		assert.match(result.error!, /computed for 0.1s without awaiting anything/);
		assert.ok(Date.now() - startedAt < 4_000);
	});

	it("is told when it forgets to await in a loop", async () => {
		const result = await run("const calls = []; for (let i = 0; i < 6000; i++) calls.push(tart.status()); return (await Promise.all(calls)).length;", 20_000);
		assert.match(result.error!, /5000 tart calls are still waiting/);
	});
});

describe("a script stuck in a built-in that never yields", () => {
	const STUCK = [
		'for (;;) "x".repeat(1e7);',
		"Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1);",
		'("a".repeat(5e6) + "b").indexOf("a".repeat(2.5e6) + "c");',
		"const a = Array.from({ length: 1e6 }, (_, i) => i); for (;;) JSON.stringify(a);",
		"Array(2 ** 32 - 1).join('');",
	];

	it("is stopped, says what it leaves behind, and holds up no other", { timeout: 30_000 }, async () => {
		const executor = new QuickJsExecutor({ stuckMs: 100 });
		const stuck = STUCK.map(async (code) => {
			const caller = new AbortController();
			const limits = new RequestLimits(caller.signal);
			let cancelledAt = 0;
			const result = await executor.execute(`await tart.playtest({ action: "start" }); console.log("before"); try { ${code} } finally { await tart.get_logs(); }`, {
				deadline: new Deadline(60_000, limits),
				invoke: async (name) => {
					assert.equal(name, "playtest");
					setTimeout(() => {
						cancelledAt = Date.now();
						caller.abort();
					}, 50);
					return { value: null };
				},
			});
			assert.match(result.error!, /^The call was cancelled\. .*`finally` may not have run.*: playtest start$/, code);
			assert.deepEqual(result.logs, ["before"]);
			assert.ok(cancelledAt > 0 && Date.now() - cancelledAt < 4_000, `${Date.now() - cancelledAt}ms: ${code}`);
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		const startedAt = Date.now();
		const other = await executor.execute("return (await tart.status()).n;", { deadline: new Deadline(5_000), invoke: async () => ({ kind: "reply", value: { n: 7 } }) });
		assert.equal(other.value, 7);
		assert.ok(Date.now() - startedAt < 1_500, `${Date.now() - startedAt}ms`);
		await Promise.all(stuck);
	});

	it("still cleans up when the built-in ends by itself", async () => {
		const caller = new AbortController();
		const called: string[] = [];
		const result = await shared.execute('try { await tart.query(); "x".repeat(5e6).split("").reverse(); await tart.query(); } finally { await tart.get_logs(); }', {
			deadline: new Deadline(60_000, new RequestLimits(caller.signal)),
			invoke: async (name) => {
				called.push(name);
				if (name === "query") setTimeout(() => caller.abort(), 20);
				return { value: null };
			},
		});
		assert.equal(result.error, "The call was cancelled");
		assert.deepEqual(called, ["query", "get_logs"]);
	});
});

describe("the sandbox's thread", () => {
	it("can die without taking more than its script along", async (t) => {
		const threads: Worker[] = [];
		const post = Worker.prototype.postMessage;
		t.mock.method(Worker.prototype, "postMessage", function (this: Worker, message: unknown) {
			threads.push(this);
			post.call(this, message);
		});
		const executor = new QuickJsExecutor();
		let told = false;
		const result = await executor.execute("await tart.upload_image(); return 1;", {
			deadline: new Deadline(60_000),
			invoke: async (_name, _args, { signal }) => {
				void threads[0]!.terminate();
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
				told = true;
				return { value: null };
			},
		});
		assert.match(result.error!, /^The sandbox died: .*may not have run.*: upload_image$/);
		assert.ok(told, "the call it was waiting for still ran");
		assert.equal((await executor.execute("return 2;", { deadline: new Deadline(5_000), invoke: async () => ({ value: null }) })).value, 2);
	});

	it("is kept for the next script, but only two of them", async (t) => {
		const ended = t.mock.method(Worker.prototype, "terminate");
		const executor = new QuickJsExecutor();
		const run = (n: number) => executor.execute(`return ${n};`, { deadline: new Deadline(20_000), invoke: async () => ({ value: null }) });
		assert.deepEqual((await Promise.all([1, 2, 3, 4].map(run))).map(({ value }) => value), [1, 2, 3, 4]);
		assert.equal((await run(5)).value, 5);
		assert.equal(ended.mock.callCount(), 2);
	});

	it("starts with the first script, and is let go when no other comes for a while", async () => {
		const executor = new QuickJsExecutor({}, 0);
		const run = (n: number) => executor.execute(`return ${n};`, { deadline: new Deadline(20_000), invoke: async () => ({ value: null }) });
		assert.equal(executor.ready, 0);
		assert.equal((await run(1)).value, 1);
		assert.equal(executor.ready, 1);
		while (executor.ready > 0) await new Promise((resolve) => setTimeout(resolve, 1));
		assert.equal((await run(2)).value, 2);
	});

	it("runs scripts after a rebuild for as long as its own code is the same, and never on other code", async () => {
		const dist = dirname(dirname(fileURLToPath(import.meta.url)));
		// Beside the real one, where it finds the same packages.
		const copy = mkdtempSync(`${dist}-`);
		const file = (name: string) => join(copy, "codemode", name);
		try {
			cpSync(dist, copy, { recursive: true, filter: (path) => !/\.(test\.js|map)$/.test(path) });
			const { QuickJsExecutor: Copied } = (await import(pathToFileURL(file("executor.js")).href)) as { QuickJsExecutor: typeof QuickJsExecutor };
			const start = (executor: QuickJsExecutor) => executor.execute("return 1;", { deadline: new Deadline(20_000), invoke: async () => ({ value: null }) });
			const early = new Copied({}, 0);

			appendFileSync(file("service.js"), "// new");
			copyFileSync(join(dist, "codemode", "service.js"), file("service.js"));
			assert.equal((await start(early)).value, 1);

			const during = start(new Copied());
			// A file that only another one of the worker's loads.
			appendFileSync(file("wire.js"), "// new");
			const outdated = /^Tart was updated after this session started.*Nothing was run/;
			assert.match((await during).error!, outdated, "written while the thread started");
			assert.match((await start(new Copied())).error!, outdated);
			writeFileSync(file("sandbox-worker.js"), 'import "./gone.js";');
			assert.match((await start(new Copied())).error!, outdated);

			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal((await start(early)).value, 1, "its thread is from before");

			let beside: string | undefined;
			await early.execute("await tart.query();", {
				deadline: new Deadline(20_000),
				invoke: async () => {
					beside = (await start(early)).error;
					return { value: null };
				},
			});
			assert.match(beside!, outdated);
			assert.equal((await start(early)).value, 1, "the refused one took its thread's place");
		} finally {
			rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});

describe("a reply the script never looked into", () => {
	it("is the same to it as any other", async () => {
		const reply = { kind: "reply" as const, value: { data: { a: [1, { $: "odd" }] }, images: [{ index: 0, bytes: 3 }] } };
		const results = async (body: string) => {
			const { value, images, error, logs } = await shared.execute(`const r = await tart.query(); ${body}`, { deadline: new Deadline(5_000), invoke: async () => reply });
			return { value, images, error, logs };
		};
		for (const body of ["return r;", "return { r, again: [r] };", "return { ...r };", "return Object.freeze(r);", "delete r.images; return r;", "r.note = 1; return r;", "r.data.a.push(3); return r;", "r.data = 5; return r;", "r.text = 'mine'; return r;", "return [r.text, 'text' in r, Object.keys(r), r];", "delete r.images; r.other = 2; return [r, Object.keys(r), JSON.stringify(r)];", "console.log(r); return r.data.a[1];"]) {
			assert.deepEqual(await results(body), await results(`r.data; ${body}`), body);
		}
		assert.deepEqual((await results("return r;")).images, [0]);
		assert.deepEqual((await results("return [r.text, Object.keys(r)];")).value, ['{"a":[1,{"$":"odd"}]}', ["data", "images"]]);
		assert.deepEqual((await results("tart.query().then(() => r.data); return r;")).value, (await results("return r;")).value);
	});
});

describe("a place", () => {
	it("lists what it can do", async () => {
		const { value } = await shared.execute("const game = tart.place('Game'); return [Object.keys(game), Object.keys(tart).includes('open'), 'query' in game, 'nope' in game, typeof { ...game }.query];", {
			deadline: new Deadline(5_000),
			tools: ["query", "run_luau"],
			invoke: async () => ({ value: null }),
		});
		assert.deepEqual(value, [["close", "save", "sync", "query", "run_luau"], true, true, false, "function"]);
	});
});

describe("withErrorHint", () => {
	it("explains known failures once and leaves others alone", () => {
		const hung = withErrorHint("server:\nerror: the snippet was still running after 20s and was cancelled");
		assert.match(hung, /^hint: .*GetPlayers/);
		assert.equal(withErrorHint(hung), hung);
		assert.match(withErrorHint("error: waitUntil: Requested module experienced an error while loading"), /a Luau body that returns one/);
		assert.equal(withErrorHint("TypeError: not a function"), "TypeError: not a function");
	});

	it("doesn't say a call may have run when it never left", () => {
		const unsent = "the Studio connection closed before run_luau was sent, so it didn't run";
		assert.equal(withErrorHint(unsent), unsent);
	});

	it("knows the words the plugin and the bridge use, and not the same ones in the code's own error", () => {
		assert.match(withErrorHint("error: waitUntil still wasn't true after 10s; it last returned false. Code did not run."), /^hint: .*timeoutSeconds/);
		assert.match(withErrorHint('action must be start, stop or status -- got "go"', { toolName: "playtest" }), /^hint: Call `await tart\.help\("playtest"\)`/);
		assert.match(withErrorHint("the Studio connection was replaced before run_luau answered, so it may or may not have run. Check before repeating it"), /^hint: .*check its effect/);
		assert.match(withErrorHint("run_luau did not respond within 30000ms"), /^hint: .*context: "server"/);
		for (const [plain, toolName] of [
			["the Studio connection errored: read ECONNRESET before run_luau was sent, so it didn't run", "run_luau"],
			["error: payload must be a ModuleScript", "run_luau"],
			["server:\nerror: payload must be a ModuleScript", "playtest"],
		] as const) {
			assert.equal(withErrorHint(plain, { toolName }), plain);
		}
	});

	it("ignores the same text inside unrelated Studio logs", () => {
		const noise = "error: nope\n18:42:34 [error] Requested module experienced an error while loading";
		assert.equal(withErrorHint(noise), noise);
	});

	it("matches the sandbox's real undefined-variable error", async () => {
		const result = await run("return workspace.Name;");
		assert.match(withErrorHint(result.error ?? ""), /^hint: That is Luau/);
	});

	it("calls code Luau only when it isn't plainly JS that says `then` or holds Luau", async () => {
		for (const code of [
			"return tart.get_logs({}).then((r) => r.text;",
			"// one list, then the other\nconst a = [1;",
			"const r = await tart.run_luau({ code: `local x = 1 if x then return end` };",
		]) {
			const error = (await run(code)).error!;
			assert.equal(withErrorHint(error, { code }), error);
		}
		for (const code of ["local n = tart.Count(tart.Find('Part'))\nreturn n", "if workspace.A then return 1 end"]) {
			assert.match(withErrorHint((await run(code)).error!, { code }), /^hint: That looks like Luau/);
		}
	});

	it("nudges common Code Mode mistakes from real QuickJS errors", async () => {
		const luauSyntax = "local x = 1\nreturn x";
		const syntaxRes = await run(luauSyntax);
		assert.match(withErrorHint(syntaxRes.error ?? "", { code: luauSyntax }), /^hint: That looks like Luau/);

		const missingLuau = await run("return await tart.run_luau({ code: luau });");
		assert.match(withErrorHint(missingLuau.error ?? ""), /^hint: `luau` is what/);

		const esmCode = "import fs from 'fs';\nreturn 1;";
		const esmRes = await run(esmCode);
		assert.match(withErrorHint(esmRes.error ?? "", { code: esmCode }), /^hint: `code` runs inside an async function body/);

		const unawaitedCode = "const res = tart.run_luau({ code: 'return 1' }); return res.data.value;";
		const unawaitedRes = await run(unawaitedCode);
		assert.match(withErrorHint(unawaitedRes.error ?? "", { code: unawaitedCode }), /^hint: Every `tart\.\*` call is async/);

		const jsonParseCode = "const res = await tart.run_luau({ code: 'return 1' }); return JSON.parse(res);";
		const jsonParseRes = await run(jsonParseCode);
		assert.match(withErrorHint(jsonParseRes.error ?? "", { code: jsonParseCode }), /^hint: Every `tart\.\*` call already parses JSON/);

		const nonObjArg = await run("return await tart.get_tree('Workspace');");
		assert.match(nonObjArg.error ?? "", /takes a single options object, not a string/);

		assert.match(
			withErrorHint("code must be a non-empty string", { toolName: "run_luau" }),
			/^hint: Call `await tart\.help\("run_luau"\)`/,
		);
	});
});

describe("playtest run timeout", () => {
	async function callsFor(args: Record<string, unknown>) {
		const calls: { name: string; args: Record<string, unknown> }[] = [];
		const service = {
			call: async (name: string, callArgs: Record<string, unknown>): Promise<CallToolResult> => {
				calls.push({ name, args: callArgs });
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		let progressCount = 0;
		const result = await runPlaytestOnce(service, "playtest", { server: "return 1", client: "return 1", ...args }, () => progressCount++);
		return { calls, result, progressCount };
	}

	it("gives both snippets 20s by default, or what was asked, and reports each step", async () => {
		const normal = await callsFor({});
		assert.deepEqual(normal.calls.filter((c) => c.name === "run_luau").map((c) => c.args.timeoutSeconds), [20, 20]);
		assert.equal(normal.progressCount, 3);
		const custom = await callsFor({ timeoutSeconds: 45 });
		assert.deepEqual(custom.calls.filter((c) => c.name === "run_luau").map((c) => c.args.timeoutSeconds), [45, 45]);
	});

	it("gives what each side returned as data when asked, and as text otherwise", async () => {
		const service = {
			call: async (name: string, { context, format }: Record<string, unknown>): Promise<CallToolResult> => {
				if (name !== "run_luau") return { content: [{ type: "text", text: "ok" }] };
				const value = { from: context };
				return { content: [{ type: "text", text: JSON.stringify(value) }], ...(format === "json" ? { structuredContent: { ok: true, value, logs: context === "client" ? ["hi"] : [], gameErrors: "1 on the server: the stop says this too" } } : {}) };
			},
		};
		const args = { server: "return 1", client: "return 1" };
		assert.deepEqual((await runPlaytestOnce(service, "playtest", { ...args, format: "json" })).structuredContent, {
			server: { value: { from: "server" } },
			client: { value: { from: "client" }, logs: ["hi"] },
		});
		assert.equal((await runPlaytestOnce(service, "playtest", args)).structuredContent, undefined);
	});

	it("rejects a bad limit before starting a playtest", async () => {
		for (const timeoutSeconds of [0, 61, Number.NaN, "20"]) {
			const { calls, result } = await callsFor({ timeoutSeconds });
			assert.equal(result.isError, true);
			assert.equal(calls.length, 0);
		}
	});
});
