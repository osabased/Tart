import test from "node:test";
import assert from "node:assert/strict";
import { queryCall, queryCode, queryTool } from "../dist/query.js";

test("query plans only read requested fields and count without projecting rows", () => {
	const rows = queryCode({ roots: ["Workspace", "Lighting"], scope: "self", fields: ["Name"] });
	assert.match(rows, /tart.Rows\(selected, \{"path","Name"\}\)/, "a row that doesn't say whose it is");
	assert.match(queryCode({ fields: ["ClassName", "Path"] }), /\{"path","ClassName"\}/);
	assert.match(rows, /tart\.Resolve\(path\) or error\("Missing path: " \.\. path\)/);
	assert.match(queryCode({ root: "game" }), /if root == game then tart\.Find\(root\)/, "Studio's own services with the place's");
	assert.match(rows, /total <= 60/);
	assert.match(rows, /seen\[instance\]/);
	const counts = queryCode({ root: "Workspace", scope: "children", class: "Part", count: true });
	assert.match(counts, /root:GetChildren/);
	assert.match(counts, /IsA\("Part"\)/);
	assert.match(queryCode({ class: ["Part", "Script"] }), /if not \(\(instance:IsA\("Part"\) or instance:IsA\("Script"\)\)\) then continue/);
	assert.doesNotMatch(counts, /tart.Rows/);
	assert.equal(queryTool("query").annotations.readOnlyHint, true);
});

test("one root is read without a look at whether each instance came before", () => {
	assert.doesNotMatch(queryCode({ root: "Workspace", class: "Part", count: true }), /seen|excluded/i);
	assert.doesNotMatch(queryCode({ roots: ["Workspace"], exclude: ["Workspace.Map"] }), /seen/);
});

test("invalid query shapes fail before calling Studio", () => {
	for (const args of [{ code: "" }, { fields: [] }, { scope: "all" }, { count: 1 }, { root: "a", roots: ["b"] },
		{ count: true, fields: ["path"] }, { exclude: ["a\nb"] }, { class: {} }, { class: [] }, { name: ["a", "b"] }, { tag: "" }, { roots: Array(33).fill("a") }]) {
		assert.throws(() => queryCode(args));
	}
});

test("what the server reads from any call never reaches the query's own checks", () => {
	const plain = queryCall({ class: "Part" });
	assert.equal(plain._readOnly, true, "a read makes an undo step");
	assert.deepEqual(queryCall({ class: "Part", retryKey: "k", ifRevision: "r" }), plain);
	assert.deepEqual(queryCall({ class: "Part", context: "client", player: 2 }), { ...plain, context: "client", player: 2 });
});

test("paths, fields and class names stay quoted as Luau strings", () => {
	const value = 'Space " \\ Ω';
	const plan = queryCode({ root: value, fields: [value], class: value, name: value, tag: value, exclude: [value] });
	assert.equal(plan.split(JSON.stringify(value)).length - 1, 7);
});

for (const mode of [undefined, "baseline", "helpers", "query", "defer"]) {
	test("client tool availability and place routing in " + (mode ?? "default"), async () => {
		if (mode === undefined) delete process.env.TART_QUERY_MODE;
		else process.env.TART_QUERY_MODE = mode;
		const effective = mode ?? "query";
		const { classicTools } = await import("../dist/mcp.js?mode=" + (mode ?? "default"));
		const input = ["run_luau", "a__run_luau", "b__run_luau"].map(name => ({
			name, description: "", inputSchema: { type: "object" }, _meta: { "anthropic/alwaysLoad": true }
		}));
		const tools = classicTools(input);
		const queries = effective === "query" || effective === "defer";
		assert.deepEqual(tools.filter(t => t.name.endsWith("query")).map(t => t.name), queries ? ["query", "a__query", "b__query"] : []);
		assert.equal(!!tools.find(t => t.name === "run_luau")._meta["anthropic/alwaysLoad"], effective !== "defer");
		assert.equal(input[0]._meta["anthropic/alwaysLoad"], true);
	});
}
