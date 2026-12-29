import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.TART_HOME = mkdtempSync(join(tmpdir(), "tart-manifest-"));
const { config } = await import("./config.js");
const { Manifest } = await import("./manifest.js");

test("closed places are kept on disk only while they are to be listed", () => {
	const tools = [{ name: "get_tree", description: "Waves.", inputSchema: { type: "object" as const } }];
	const places = () => {
		const later = new Manifest();
		later.load();
		return [...later.all().keys()];
	};
	new Manifest().record("1", "My Game", tools);
	assert.equal(existsSync(config.manifestPath), false);
	config.listOfflineTools = true;
	new Manifest().record("1", "My Game", tools);
	assert.deepEqual(places(), ["1"]);
	config.listOfflineTools = false;
	assert.deepEqual(places(), []);
});
