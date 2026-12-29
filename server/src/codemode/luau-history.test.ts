import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { ToolService } from "../mcp.js";
import { QuickJsExecutor } from "./executor.js";
import { codeModeService } from "./service.js";
import { inWindows } from "./stand-in.js";

const executor = new QuickJsExecutor();

function makeService() {
	const ran: unknown[] = [];
	const inner: ToolService = {
		list: () => [{ name: "run_luau", description: "Runs Luau.", inputSchema: { type: "object", properties: { code: { type: "string" } } } }],
		call: async (_name, args) => {
			ran.push(args.code);
			return { content: [{ type: "text", text: "ok" }] };
		},
		onChanged: () => {},
		offChanged: () => {},
	};
	const service = codeModeService(inWindows(inner), { executor });
	const execute = async (args: Record<string, unknown>) => {
		const result = await service.call("execute", args);
		const first = result.content[0];
		return { isError: result.isError === true, text: first?.type === "text" ? first.text : "" };
	};
	return { ran, execute };
}

describe("execute edits", () => {
	it("follow the rule the plugin has for a script in Studio", async () => {
		const cases = JSON.parse(readFileSync(new URL("../../../tests/edits.json", import.meta.url), "utf8")) as { source: string; edits: unknown; result?: string; error?: string }[];
		for (const { source, edits, result, error } of cases) {
			const { ran, execute } = makeService();
			await execute({ luau: source });
			const { text } = await execute({ edits });
			if (error) assert.equal(text, error);
			else assert.equal(ran[1], result);
		}
	});

	it("reruns a long script with only the fix sent, skipping newer unrelated scripts", async () => {
		const { ran, execute } = makeService();
		await execute({ luau: "local w = 4\nwall(w)" });
		await execute({ luau: "return #workspace:GetChildren()" });
		await execute({ edits: [{ old: "w = 4", new: "w = $& 8" }] });
		await execute({ edits: [{ old: "wall(w)", new: "wall(w, 2)" }] });
		assert.equal(ran[2], "local w = $& 8\nwall(w)");
		assert.equal(ran[3], "local w = $& 8\nwall(w, 2)");
	});

	it("reuses the earlier `code`, patches the right source in a map, and lets `code` be replaced", async () => {
		const { ran, execute } = makeService();
		await execute({ luau: { kit: "K1", build: "B1" }, code: "await tart.run_luau({code: luau.kit + luau.build})" });
		await execute({ edits: [{ old: "B1", new: "B2" }] });
		await execute({ edits: [{ old: "K1", new: "K2" }], code: "await tart.run_luau({code: luau.kit})" });
		assert.deepEqual(ran, ["K1B1", "K1B2", "K2"]);
	});

	it("runs nothing and says why when an edit doesn't fit", async () => {
		const { ran, execute } = makeService();
		assert.match((await execute({ edits: [{ old: "a", new: "b" }] })).text, /no `luau` has been sent/);
		await execute({ luau: "aa b" });
		assert.match((await execute({ edits: [{ old: "a", new: "c" }] })).text, /matches 2 places/);
		assert.match((await execute({ edits: [{ old: "b", new: "x" }, { old: "zzz", new: "c" }] })).text, /edits\[1\].*not found/);
		assert.equal((await execute({ edits: [] })).isError, true);
		assert.equal((await execute({ edits: [{ old: "b", new: "x" }], luau: "y" })).isError, true);
		assert.deepEqual(ran, ["aa b"]);
		await execute({ edits: [{ old: "b", new: "c" }] });
		assert.equal(ran[1], "aa c");
	});
});

describe("execute without `luau`", () => {
	const RUN = "return await tart.run_luau({ code: luau });";

	it("uses the last one sent, says so, and lets edits go on from it", async () => {
		const { ran, execute } = makeService();
		await execute({ luau: "return 1", code: RUN });
		assert.match((await execute({ code: RUN })).text, /ok[^]*no `luau` was sent, so this used the last one: "return 1"$/);
		await execute({ luau: { kit: "K", build: "B" }, code: "await tart.run_luau(luau.kit)" });
		await execute({ code: "await tart.run_luau(luau.build)" });
		assert.deepEqual(ran, ["return 1", "return 1", "K", "B"]);
		assert.doesNotMatch((await execute({ luau: "return 2", code: RUN })).text, /was sent/);
	});

	it("is left alone when the script means something else, or nothing was sent", async () => {
		const { ran, execute } = makeService();
		assert.match((await execute({ code: RUN })).text, /^hint: `luau` is/);
		await execute({ luau: "return 1", code: RUN });
		for (const code of ["const luau = 'x'; return 1", "return 'src/a.luau'", "return { luau: 1 }", "return 'luau' // luau", "return ((luau) => luau)(1)"]) assert.doesNotMatch((await execute({ code })).text, /was sent/);
		assert.deepEqual(ran, ["return 1"]);
	});

	it("isn't given another agent's: two scripts at once are the sign of several in one process", async () => {
		const { execute } = makeService();
		await Promise.all([execute({ luau: "return 1", code: RUN }), execute({ luau: "return 2", code: RUN })]);
		assert.match((await execute({ code: RUN })).text, /'luau' is not defined/);
	});
});
