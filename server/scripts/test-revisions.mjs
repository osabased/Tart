import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { localService } from "../dist/mcp.js";
import { codeModeService } from "../dist/codemode/service.js";
import { inWindows } from "../dist/codemode/stand-in.js";

function fixture() {
	const tool = {
		name: "search_scripts", description: "test",
		inputSchema: { type: "object", properties: {} },
		tags: { readOnly: true, idempotent: true },
	};
	const state = { text: "source".repeat(200), error: false, reads: 0 };
	const session = {
		isOpen: true, sessionId: "first", tests: {},
		async call(name, args) {
			assert.equal(name, tool.name);
			assert.ok(!("ifRevision" in args));
			state.reads++;
			return { content: [{ type: "text", text: state.text }], isError: state.error };
		},
	};
	const exposed = { tool, placeId: "place", session, exposedName: tool.name };
	const registry = Object.assign(new EventEmitter(), { whileServing: work => work, resolve: () => exposed, list: () => [exposed], windows: () => ({ open: [], returning: [], settlesAt: 0 }) });
	const service = localService(registry);
	const read = async args => (await service.call(tool.name, args)).content[0].text;
	return { state, tool, session, service, read };
}

test("a conditional read checks Studio again and cannot reuse another query or session", async () => {
	const { state, session, read } = fixture();
	const query = { pattern: "print", root: "Workspace" };
	const full = await read({ ...query, retryKey: "retry" });
	const revision = full.match(/\[revision ([\w-]+)\]$/)[1];
	assert.ok(full.startsWith(state.text));
	const conditional = { root: query.root, pattern: query.pattern, ifRevision: revision, retryKey: "retry" };
	assert.match(await read(conditional), /^Unchanged/);
	assert.equal(state.reads, 2);
	assert.equal(await read(query), full);
	assert.ok((await read({ ...conditional, root: "ServerStorage" })).startsWith(state.text));
	session.sessionId = "second";
	assert.ok((await read(conditional)).startsWith(state.text));
	session.sessionId = "first";
	state.text += " changed";
	assert.ok((await read(conditional)).startsWith(state.text));
	state.error = true;
	assert.equal(await read(conditional), state.text);
	state.error = false;
	state.text = "short";
	assert.equal(await read(conditional), "short");
});

test("a script sees no revision, which it isn't told of, unless it asks by one", async () => {
	const { state, service, read } = fixture();
	const code = codeModeService(inWindows(service), { disabledTools: new Set(), timeoutMs: 5_000 });
	const run = async asked => (await code.call("execute", { code: `return (await tart.search_scripts(${JSON.stringify(asked)})).text` })).content[0].text;
	assert.match(await read({}), /\[revision /);
	assert.equal(await run({}), state.text);
	assert.match(await run({ ifRevision: "old" }), /\[revision [\w-]+\]$/);
});

test("a retry key means the same call again, not another one that happens to use it", async () => {
	const { state, read } = fixture();
	const first = await read({ pattern: "a", retryKey: "1" });
	assert.equal(await read({ retryKey: "1", pattern: "a" }), first);
	assert.equal(state.reads, 1);
	state.text = "other".repeat(300);
	assert.match(await read({ pattern: "b", retryKey: "1" }), /^other/);
	assert.equal(state.reads, 2);
});

test("only eligible read-only schemas expose ifRevision", async () => {
	const { service, tool } = fixture();
	const hasRevision = async () => Boolean((await service.list()).find((listed) => listed.name === "search_scripts").inputSchema.properties.ifRevision);
	assert.equal(await hasRevision(), true);
	tool.tags.readOnly = false;
	assert.equal(await hasRevision(), false);
	tool.tags.readOnly = true;
	for (const name of ["run_luau", "get_logs", "playtest", "run_timeline"]) {
		tool.name = name;
		assert.equal(await hasRevision(), false);
	}
});
