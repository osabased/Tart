// What a playtest borrows of the person's own Studio settings, and its turn to start. In a process of its own, since those are everyone's in one.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { skip } from "./simulate.mjs";

const { attached, openStudio } = await import("./sim-window.mjs");
const { borrowed, studioSettings } = await import("../dist/studio-settings.js");
const { until, wait } = await import("./harness.mjs");

describe("with settings of the person's own", { skip }, () => {
	const isLeft = () => Object.keys(borrowed.read()).length > 0;

	it("the first window to connect puts back what a dead Studio left, and one that comes back in the middle of its test doesn't", async (t) => {
		borrowed.savedWithinMs = 50;
		borrowed.take("break mode", "never");
		borrowed.take("lag", { inbound: 5, outbound: 5 });
		const { registry, sessions, call, dropEdit } = await openStudio(t, [{ name: "a.rbxl", placeId: 0 }]);
		await until(() => !isLeft(), "the notes to go");
		assert.equal(JSON.parse((await call(0, "hands", { press: "conditions" })).text).lag, 10);
		await call(0, "playtest", { action: "start", variables: true });
		assert.ok(isLeft());
		const { sessionId } = sessions[0];
		dropEdit();
		await until(() => ![undefined, sessions[0]].includes(registry.get(sessionId)), "the window");
		sessions[0] = registry.get(sessionId);
		await until(() => attached(sessions[0]) === 2, "its test");
		await wait(200);
		assert.ok(isLeft());
		assert.equal((await call(0, "hands", { press: "break mode" })).text, "Unhandled");
		await call(0, "playtest", { action: "stop" });
		await until(() => !isLeft(), "the note to go");
		assert.equal((await call(0, "hands", { press: "break mode" })).text, "Never");
	});

	it("a test's lag and device are there for it alone, and what the person had comes back", async (t) => {
		const { call, sessions } = await openStudio(t, ["a.rbxl", "b.rbxl"].map((name) => ({ name, placeId: 0 })));
		const conditions = async (player) => JSON.parse((await call(0, "hands", { press: "conditions", player })).text);
		const own = await conditions();
		assert.match((await call(0, "playtest", { action: "start", lag: 200, device: "phone portrait" })).text, /are connected/);
		assert.deepEqual(await conditions(), { lag: 200, device: "iphone_16 Portrait" });
		await call(0, "playtest", { action: "stop" });
		assert.deepEqual(await conditions(), own);

		const starting = call(0, "playtest", { action: "start", players: 2, lag: 100, device: "tablet" });
		await until(() => sessions[0].test?.live, "its turn");
		const beside = call(1, "playtest", { action: "start", players: 2 });
		await until(() => sessions[1].test?.live, "the other window's turn");
		assert.equal(attached(sessions[0]), 3, "Studios of two tests started at once");
		assert.match((await starting).text, /are connected/);
		for (const player of [1, 2]) assert.deepEqual(await conditions(player), { lag: 100, device: "ipad_10th_generation LandscapeLeft" });
		assert.equal((await conditions()).device, own.device);
		await call(0, "playtest", { action: "stop" });
		assert.deepEqual(await conditions(), own);
		await until(() => !isLeft(), "the notes to go");
		assert.match((await beside).text, /are connected/);

		assert.match((await call(0, "playtest", { action: "start", device: "fridge" })).text, /there is no device "fridge"\. Use desktop, phone, .*xbox/);
		assert.match((await call(0, "playtest", { action: "status" })).text, /No playtest/);
		assert.deepEqual(await conditions(), own);
	});

	it("the debugger is left alone when the person breaks on errors, nobody can tell, or nobody asked", async (t) => {
		const never = studioSettings.breakMode;
		t.after(() => (studioSettings.breakMode = never));
		const { call } = await openStudio(t, ["a.rbxl", "b.rbxl", "c.rbxl"].map((name) => ({ name, placeId: 0 })));
		let asked = 0;
		for (const [window, [mode, variables, says]] of [["other", true, /No variables: Studio is set to break on errors\.$/m], [undefined, true, /No variables: .*can't be read here\.$/m], ["never", undefined, /are connected\.$/m]].entries()) {
			studioSettings.breakMode = async () => (asked++, mode);
			assert.match((await call(window, "playtest", { action: "start", variables })).text, says);
			await wait(100);
			assert.equal((await call(window, "hands", { press: "break mode" })).text, "Never");
			assert.equal(JSON.parse((await call(window, "hands", { press: "throw", player: 1 })).text).stops, 0);
		}
		assert.equal(asked, 2);
	});
});
