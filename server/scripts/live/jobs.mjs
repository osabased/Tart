// The jobs compare.mjs times, and how it times them.

import { Refused, SERVER, client, firstLine, percentile, sleep } from "./studio.mjs";

export const TARGET = "TartLivePrice";
const ENOUGH_FOR_P95 = 20;
const FAILED_IN_A_ROW = 3;
const ANSWERS_WITHIN_MS = 15_000;
/** How long until a call into a playtest that is still loading is tried again; the tests shorten it. */
export const AGAIN = { ms: 250 };
// By how much a number may grow before it counts as worse.
const WORSE = { p50: { share: 1.1, by: 1 }, p95: { share: 1.25, by: 3 }, received: { share: 1.05, by: 20 } };

const PARTS = `local rows={} for _,p in workspace:GetDescendants() do if p:IsA("BasePart") and p.Name~="Terrain" then table.insert(rows,{name=p.Name,y=p.Position.Y,color=p.BrickColor.Name}) end end return `;
const EDIT_SCRIPT = `for _,s in game.ServerStorage:GetDescendants() do if s:IsA("LuaSourceContainer") and string.find(s.Source,"${TARGET} = 10",1,true) then s.Source=string.gsub(s.Source,"${TARGET} = 10","${TARGET} = 25") return s:GetFullName().."\\n"..s.Source end end`;
const ON_SERVER = `local P=game:GetService("Players") local p=P:GetPlayers()[1] or P.PlayerAdded:Wait() return "server "..p.Name`;
const ON_CLIENT = `return "client "..game:GetService("Players").LocalPlayer.Name`;
const RESET = `local s=game.ServerStorage:FindFirstChild("${TARGET}") or Instance.new("ModuleScript") s.Name="${TARGET}" s.Source="local ${TARGET} = 10\\n\\nreturn ${TARGET}\\n" s.Parent=game.ServerStorage`;

const has = (...parts) => (text) => parts.every((part) => text.includes(part));
const luau = (source) => (call) => call("execute", { luau: source });
const tool = (name, args) => (call, { global }) => call("execute", { code: `return await ${global}.${name}(${JSON.stringify(args)})` });
const inEdit = (code) => (call) => call("execute_luau", { code, datamodel_type: "Edit" });

const IN_ROBLOX_TEST = [
	["execute_luau", { code: ON_SERVER, datamodel_type: "Server" }],
	["execute_luau", { code: ON_CLIENT, datamodel_type: "Client" }],
];

async function robloxStart(call) {
	await call("start_stop_play", { is_start: true });
	return (await call.together(IN_ROBLOX_TEST)).join("\n");
}

async function robloxPlaytest(call) {
	try {
		return await robloxStart(call);
	} finally {
		await call("start_stop_play", { is_start: false });
	}
}

/** What every DataModel answers, so edit, server and client can be compared too. */
function everywhere(side, where, inTest) {
	const ways = {
		"run_luau": tool("run_luau", { code: "return workspace:GetChildren()", ...where }),
		"20 prints": tool("run_luau", { code: "for index = 1, 20 do print(index) end", ...where }),
		"200 rows": tool("run_luau", { code: "local rows = {} for index = 1, 200 do rows[index] = { index = index } end return rows", ...where }),
		"get_logs": tool("get_logs", where),
		"get_tree": tool("get_tree", { root: "Workspace", ...where }),
	};
	return Object.entries(ways).map(([name, way]) => ({ name: `${side}: ${name}`, inTest, ways: { code: [way] } }));
}

/**
 * `ways` hold the best way first: the first that gives a right answer while warming up is the one timed. A product without
 * any sits the job out. `before` and `after` go untimed.
 */
export const JOBS = [
	{
		name: "read once a session",
		rounds: 3,
		right: (text) => text.length > 0,
		ways: {
			code: [(call, { global }) => call("execute", { code: `return [await ${global}.help("get_tree"),await ${global}.help("search_scripts")]` })],
			roblox: [async (call) => [await call("list_roblox_skills", {}), await call("get_best_practices", {})].join("\n")],
		},
	},
	{
		name: "round trip",
		right: has("7"),
		ways: { code: [luau("return 3+4")], roblox: [inEdit("return 3+4")] },
	},
	{
		name: "read parts, own Luau",
		right: has("Red", "Green", "Blue", "Baseplate", "20"),
		ways: { code: [luau(`${PARTS}rows`)], roblox: [inEdit(`${PARTS}rows`), inEdit(`${PARTS}game:GetService("HttpService"):JSONEncode(rows)`)] },
	},
	{
		name: "tree of Workspace",
		right: has("Red", "Green", "Blue", "Baseplate"),
		ways: { code: [tool("get_tree", { root: "Workspace" })], roblox: [(call) => call("search_game_tree", { path: "Workspace", datamodel_type: "Edit" })] },
	},
	{
		name: "search all scripts",
		right: has("Main", "math.sqrt"),
		ways: {
			code: [tool("search_scripts", { pattern: "math%.sqrt" })],
			roblox: ["math%.sqrt", "math.sqrt"].map((query) => (call) => call("script_grep", { query, datamodel_type: "Edit" })),
		},
	},
	{
		name: "find, change, verify: Luau",
		edits: true,
		right: has(`${TARGET} = 25`),
		ways: { code: [luau(EDIT_SCRIPT)], roblox: [inEdit(EDIT_SCRIPT)] },
	},
	{
		// The others have no edit tool; their agents send the Luau above.
		name: "find, change, verify: tools",
		edits: true,
		right: has(`${TARGET} = 25`),
		ways: {
			roblox: [
				async (call) => {
					const path = `game.ServerStorage.${TARGET}`;
					const found = await call("script_grep", { query: `${TARGET} = 10`, datamodel_type: "Edit" });
					if (!found.includes(TARGET)) throw new Error("script_grep didn't find the script");
					await call("multi_edit", { file_path: path, datamodel_type: "Edit", edits: [{ old_string: `${TARGET} = 10`, new_string: `${TARGET} = 25` }] });
					return call("script_read", { target_file: path, datamodel_type: "Edit" });
				},
			],
		},
	},
	...everywhere("edit", {}),
	{ name: "capture_view, 2 views", rounds: 3, ways: { code: [tool("capture_view", { angles: ["front", "iso"] })] } },
	...everywhere("server", SERVER, true),
	...everywhere("client", client(1), true),
	{
		name: "3-second timeline",
		inTest: true,
		rounds: 2,
		ways: {
			code: [
				tool("run_timeline", {
					keepOpen: true,
					duration: 0,
					events: [
						{ at: 0, context: "server", code: "ctx.first = 1" },
						{ at: 3, context: "client", code: "ctx.last = 1" },
					],
					assertion: "return ctx.first == 1 and ctx.last == 1",
				}),
			],
		},
	},
	{
		name: "playtest: server, client, stop",
		playtest: true,
		right: (text) => {
			const [server, client] = ["server", "client"].map((side) => new RegExp(`${side} (\\w+)`).exec(text)?.[1]);
			return server !== undefined && server === client;
		},
		ways: {
			code: [(call, { global }) => call("execute", { code: `return await ${global}.playtest({action:"run",...luau})`, luau: { server: ON_SERVER, client: ON_CLIENT } })],
			roblox: [robloxPlaytest],
		},
	},
	{
		// Each says "started" at another moment, so it counts until both sides answer.
		name: "playtest start, both answer",
		playtest: true,
		rounds: 5,
		right: has("server ", "client "),
		ways: {
			code: [
				async (call, product) => {
					await tool("playtest", { action: "start" })(call, product);
					const run = (code, where) => ["execute", { code: `return (await ${product.global}.run_luau({code:luau,...${JSON.stringify(where)}})).data.value`, luau: code }];
					return (await call.together([run(ON_SERVER, SERVER), run(ON_CLIENT, client(1))])).join("\n");
				},
			],
			roblox: [robloxStart],
		},
		after: (product) => product.stop(),
	},
	{ name: "playtest stop", playtest: true, rounds: 3, before: (product) => product.start(), ways: { code: [tool("playtest", { action: "stop" })] } },
];

/** `check` runs while waiting to try again, so it takes none of the measured time. */
async function onceReady(attempt, check) {
	for (let tries = 1; ; tries++) {
		try {
			return await attempt();
		} catch (err) {
			if (tries === 40 || err instanceof Refused) throw err;
			await Promise.all([sleep(AGAIN.ms), check()]);
		}
	}
}

/** The calls of one job. The window is looked up before each while nothing else of the job runs, and `bill.paused` takes that off its time. */
function billed(product, bill) {
	const check = async () => {
		const from = performance.now();
		await product.guard();
		bill.paused += performance.now() - from;
	};
	const call = async (name, args) => {
		await check();
		return product.call(name, args, bill);
	};
	/** At once, and again until each is answered: a call into a playtest that is still loading fails. */
	call.together = async (calls) => {
		await check();
		return Promise.all(calls.map(([name, args]) => onceReady(() => product.call(name, args, bill), () => product.guard())));
	};
	return call;
}

async function endTest(keeper) {
	const { clean, detail } = await keeper.cleanUp();
	if (!clean) throw new Refused(`a playtest wouldn't end, so the rest wasn't timed: ${detail}`);
}

async function tryOnce(product, job, way, keeper) {
	const bill = { calls: 0, sent: 0, received: 0, paused: 0 };
	let startedAt = performance.now();
	let problem;
	try {
		if (job.edits) await keeper.luau(RESET);
		await job.before?.(product);
		startedAt = performance.now();
		const text = await way(billed(product, bill), product);
		bill.ms = performance.now() - startedAt - bill.paused;
		if (job.right && !job.right(text)) problem = `a wrong answer: ${text.slice(0, 120).replaceAll("\n", " ")}`;
	} catch (err) {
		if (err instanceof Refused) throw err;
		problem = firstLine(err.message).slice(0, 160);
	}
	if (job.after) {
		// The original can lose its own test and then can't end it; the keeper can.
		await job.after(product).catch(() => {});
		await endTest(keeper);
	} else if (job.playtest) {
		bill.gone = await keeper.untilGone(startedAt + bill.paused);
		if (bill.gone === undefined) {
			problem ??= "it left its playtest running";
			await endTest(keeper);
		}
	}
	return { bill, problem };
}

/** Products take turns, and in turn go first, so whatever else this computer does hits them alike. */
export async function measure(products, jobs, keeper, roundsOf, say = () => {}) {
	const results = {};
	for (const job of jobs) {
		const rows = (results[job.name] = {});
		let racing = [];
		for (const product of products) {
			const ways = job.ways[product.kind];
			if (!ways) continue;
			const row = (rows[product.label] = { samples: [], problems: [] });
			// The first call of a kind pays for loading, which an agent meets once.
			for (const [index, way] of ways.entries()) {
				const { problem } = await tryOnce(product, job, way, keeper);
				if (!problem) {
					racing.push({ product, way, row: Object.assign(row, { way: index + 1 }), failed: 0 });
					break;
				}
				row.problems.push(problem);
			}
			if (!row.way) row.cannot = `no right answer: ${row.problems.at(-1)}`;
		}
		for (let round = 0; round < roundsOf(job); round++) {
			for (const racer of round % 2 ? racing.toReversed() : racing) {
				const { bill, problem } = await tryOnce(racer.product, job, racer.way, keeper);
				racer.failed = problem ? racer.failed + 1 : 0;
				if (problem) racer.row.problems.push(problem);
				else racer.row.samples.push(bill);
			}
			// One that never answers must not keep the others from being timed.
			racing = racing.filter(({ failed }) => failed < FAILED_IN_A_ROW);
		}
		say(`      ${job.name} done`);
	}
	return results;
}

/** A product that didn't start the playtest hears of its server and client a little later. */
async function answersInTest(product) {
	const until = Date.now() + ANSWERS_WITHIN_MS;
	for (const where of [SERVER, client(1)]) {
		while (!(await product.luau("return true", where).catch(() => false)) && Date.now() < until) await sleep(AGAIN.ms);
	}
}

/** Every job, those in an open playtest before those that start their own. `keeper` sets the place up and ends what is left running. */
export async function measureAll(products, keeper, roundsOf, say) {
	const timed = (which) => measure(products, JOBS.filter(which), keeper, roundsOf, say);
	const edit = await timed((job) => !job.inTest && !job.playtest);
	let inTest;
	try {
		await keeper.start();
		for (const product of products) if (product.kind === "code") await answersInTest(product);
		inTest = await timed((job) => job.inTest);
	} finally {
		await endTest(keeper);
	}
	return { ...edit, ...inTest, ...(await timed((job) => job.playtest)) };
}

const middle = (samples, of) => percentile(samples.map(of), 0.5);

function summary(row) {
	if (!row?.samples.length) return undefined;
	const { samples } = row;
	return {
		p50: middle(samples, ({ ms }) => ms),
		p95: samples.length >= ENOUGH_FOR_P95 ? percentile(samples.map(({ ms }) => ms), 0.95) : undefined,
		received: middle(samples, ({ received }) => received),
	};
}

/** What is slower or longer in `after` than in `before` by more than chance does, as "p50 +20%". */
export function worsened(before, after) {
	if (!before) return [];
	if (!after) return ["now fails"];
	return Object.entries(WORSE)
		.filter(([at, more]) => after[at] > before[at] * more.share && after[at] - before[at] > more.by)
		.map(([at]) => `${at} +${Math.round((after[at] / before[at] - 1) * 100)}%`);
}

const COLUMNS = [["calls", 6], ["p50 ms", 10], ["p95 ms", 10], ["sent B", 9], ["recv B", 9], ["gone ms", 10]];
const inColumns = (cells) => cells.map((cell, index) => String(cell).padStart(COLUMNS[index][1])).join("");

/** Marks where `ours` does worse than `theirs`. */
export function printJobs(results, say, ours, theirs) {
	say(`\n${"".padEnd(32)}${"".padEnd(12)}${inColumns(COLUMNS.map(([title]) => title))}`);
	const shared = Object.entries(results).filter(([, rows]) => rows[ours] && rows[theirs]);
	const worse = new Map(shared.map(([name, rows]) => [name, worsened(summary(rows[theirs]), summary(rows[ours]))]).filter(([, marks]) => marks.length > 0));
	for (const [name, rows] of Object.entries(results)) {
		for (const [label, row] of Object.entries(rows)) {
			const { samples, cannot, problems, way } = row;
			const head = `${name.padEnd(32)}${label.padEnd(12)}`;
			const mark = label === ours && worse.has(name) && `WORSE than ${theirs}: ${worse.get(name).join(", ")}`;
			if (samples.length === 0) {
				say(`${head}  not scored: ${cannot ?? problems.at(-1)}${mark ? `; ${mark}` : ""}`);
				continue;
			}
			const { p50, p95, received } = summary(row);
			const cells = [
				middle(samples, ({ calls }) => calls),
				p50.toFixed(1),
				p95?.toFixed(1) ?? "-",
				middle(samples, ({ sent }) => sent),
				received,
				samples[0].gone === undefined ? "" : middle(samples, ({ gone }) => gone).toFixed(0),
			];
			const notes = [mark, way > 1 && `way ${way}`, problems.length > 0 && `${problems.length} failed, last: ${problems.at(-1)}`].filter(Boolean).join("; ");
			say(`${head}${inColumns(cells)}${notes ? `  ${notes}` : ""}`);
		}
	}
	if (shared.length > 0) say(`\n${worse.size} of ${shared.length} worse than ${theirs}${worse.size ? `: ${[...worse.keys()].join("; ")}` : ""}`);
}
