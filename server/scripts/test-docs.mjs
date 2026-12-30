// Every tart.* name and tool option the docs use must exist, so a rename can't leave them behind.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pluginTools as codeModeTools } from "../dist/codemode/plugin-tools.js";
import { findArgumentProblem } from "../dist/codemode/schema-to-ts.js";
import { AGENTS_BLOCK } from "../dist/init.js";
import { TART_BUILTINS } from "../dist/codemode/sandbox.js";
import { SERVER_PARAMS } from "../dist/query.js";
import { connectPlugin, sandbox, startClient } from "./harness.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN = join(ROOT, "src", "plugin");
const TAKES_ANY_KEY = ["Style.Apply", "Style.Check"];
const served = (...options) => ({ inputSchema: { properties: Object.fromEntries(options.map((option) => [option, {}])) } });
const tools = new Map(codeModeTools.map((tool) => [tool.name, tool]));
tools.set("define", served("name", "source", "libs"));
tools.set("libs", served());

const markdownUnder = (folder) =>
	readdirSync(join(ROOT, folder), { recursive: true })
		.filter((file) => file.endsWith(".md"))
		.map((file) => join(ROOT, folder, file));
const docs = [join(ROOT, "README.md"), join(ROOT, "AGENTS.md"), ...markdownUnder("docs"), ...markdownUnder(".claude/skills")].map((path) => ({
	name: relative(ROOT, path).replaceAll("\\", "/"),
	text: readFileSync(path, "utf8").replaceAll("\r\n", "\n"),
}));
docs.push({ name: "init's block", text: AGENTS_BLOCK });

function luauSource(path) {
	if (existsSync(`${path}.luau`)) return readFileSync(`${path}.luau`, "utf8");
	return readdirSync(path, { recursive: true })
		.filter((file) => file.endsWith(".luau"))
		.map((file) => readFileSync(join(path, file), "utf8"))
		.join("\n");
}

/** What a snippet can reach: each name on Luau's `tart`, with the source behind it when it's a module. */
const luau = new Map();
const env = readFileSync(join(PLUGIN, "Env.luau"), "utf8");
for (const [, name, path] of env.matchAll(/^\t(\w+) = require\(script\.Parent\.([\w.]+)\)/gm)) {
	luau.set(name, luauSource(join(PLUGIN, ...path.split("."))));
}
luau.set("Scene", luauSource(join(PLUGIN, "Lib", "Scene")));
for (const [, name] of env.matchAll(/^(?:\t|function Env\.)(\w+)(?: = |\()/gm)) if (!luau.has(name)) luau.set(name, undefined);

/** What the brackets at `start` hold, and its last argument; nothing when they never close. */
function balanced(text, start) {
	let depth = 0;
	let quote = "";
	let lastArgument = start + 1;
	for (let at = start; at < text.length; at++) {
		const char = text[at];
		if (quote) {
			if (char === "\\") at++;
			else if (char === quote) quote = "";
		} else if (`"'\``.includes(char)) quote = char;
		else if ("({[".includes(char)) depth++;
		else if (")}]".includes(char) && --depth === 0) return { body: text.slice(start + 1, at), last: text.slice(lastArgument, at).trim() };
		else if (char === "," && depth === 1) lastArgument = at + 1;
	}
	return { body: "", last: "" };
}

/** The keys at the top level of a JS object, a Luau table or a `key=value` list. */
function keysOf(body) {
	let flat = body.replace(/\\?"(?:[^"\\\n]|\\.)*?\\?"|'[^'\n]*'|`[^`]*`/g, "0");
	for (let before = ""; before !== flat; ) {
		before = flat;
		flat = flat.replace(/\([^(){}[\]]*\)|\{[^(){}[\]]*\}|\[[^(){}[\]]*\]/g, "0");
	}
	flat = flat.replace(/\bfunction\b.*?\bend\b/gs, "0");
	return flat.split(/[,;\n]/).flatMap((part) => part.match(/^\s*(\w+)\s*(?::(?!:)|=(?!=)|$)/)?.[1] ?? []).filter((key) => !/^\d/.test(key));
}

const optionProblem = (name, keys) => {
	const known = tools.get(name).inputSchema.properties ?? {};
	return keys.filter((key) => !(key in known) && !SERVER_PARAMS.has(key) && key !== "place").map((key) => `${name} has no "${key}"`);
};

function* callsIn(text) {
	for (const match of text.matchAll(/tart\.Tool\(\\?["'](\w+)\\?["'](,\s*\{)?/g)) {
		if (match[2]) yield [match[1], keysOf(balanced(text, match.index + match[0].length - 1).body)];
		else yield [match[1], []];
	}
	for (const match of text.matchAll(/(?<![\w./-])(?:tart\.)?(\w+)(?:\(\{| ?\{)/g)) {
		if (tools.has(match[1])) yield [match[1], keysOf(balanced(text, match.index + match[0].length - 1).body)];
	}
	for (const match of text.matchAll(/(?<![\w./-])(\w+)((?: \w+=(?:"[^"]*"|[^\s`]+))+)/g)) {
		if (tools.has(match[1])) yield [match[1], [...match[2].matchAll(/ (\w+)=/g)].map((pair) => pair[1])];
	}
}

const payloadTool = (value) =>
	value.events ? "run_timeline" : value.scripts ? "playtest" : value.check ? "apply_fix" : value.observe || value.targets ? "profile_scripts" : undefined;

test("every tart name and tool option in the docs exists", () => {
	const problems = [];
	const seen = { names: 0, calls: 0, payloads: 0 };
	for (const { name: doc, text } of docs) {
		const report = (problem) => problems.push(`${doc}: ${problem}`);
		// The files of the `assets` command begin like a name on tart.
		for (const [whole, name, member] of text.matchAll(/(?<![\w/.-])tart\.(?!assets\.(?:lock\.)?json\b)([A-Za-z]\w*)(?:\.([A-Za-z]\w*))?/g)) {
			seen.names++;
			if (!luau.has(name) && !tools.has(name) && !TART_BUILTINS.includes(name)) report(`${whole} doesn't exist`);
			const source = luau.get(name);
			if (member && source && !new RegExp(`^(?:function )?\\w+\\.${member}\\b\\s*(?:[(<]|=)`, "m").test(source)) report(`${whole} doesn't exist`);
		}
		for (const [name, keys] of callsIn(text)) {
			seen.calls++;
			if (!tools.has(name)) report(`there is no ${name} tool`);
			else optionProblem(name, keys).forEach(report);
		}
		for (const match of text.matchAll(/tart\.(\w+)\.(\w+)\(/g)) {
			const source = luau.get(match[1]);
			const { last } = balanced(text, match.index + match[0].length - 1);
			if (!source || !last.startsWith("{") || TAKES_ANY_KEY.includes(`${match[1]}.${match[2]}`)) continue;
			for (const key of keysOf(last.slice(1, -1))) {
				if (!new RegExp(`\\b${key}\\b`).test(source)) report(`tart.${match[1]}.${match[2]} has no "${key}"`);
			}
		}
		for (const [, json] of doc.startsWith("docs/") ? [] : text.matchAll(/^```json\n(.*?)^```/gms)) {
			// Long Luau is shown with real line breaks, which JSON has to escape.
			const value = JSON.parse(json.replace(/"(?:[^"\\]|\\.)*"/gs, (string) => string.replaceAll("\n", "\\n")));
			const tool = payloadTool(value);
			if (!tool) continue;
			seen.payloads++;
			const problem = findArgumentProblem(tools.get(tool), value);
			if (problem) report(`${tool} ${problem}`);
			const each = tools.get(tool).inputSchema.properties;
			for (const [key, items] of Object.entries(value)) {
				const known = each[key]?.items?.properties;
				if (known) for (const item of items) Object.keys(item).filter((inner) => !(inner in known)).forEach((inner) => report(`${tool} ${key} have no "${inner}"`));
			}
		}
	}
	assert.deepEqual([...new Set(problems)], []);
	assert.ok(seen.names > 60 && seen.calls > 25 && seen.payloads > 5, `the scan found almost nothing: ${JSON.stringify(seen)}`);
});

test("the JavaScript examples in the docs run", async (t) => {
	const examples = docs.flatMap(({ name, text }) =>
		[...text.matchAll(/`(?:await )?(tart\.([a-z]\w*)\([^`]*\)(?:\.\w+\([^`]*\))?)`/g)]
			.filter(([, , fn]) => !["lib", "state"].includes(fn))
			.map(([, code]) => ({ name, code })),
	);
	assert.ok(examples.length > 3, "found no examples");
	const box = await sandbox();
	// An example must not open the real Studio, leave a real Rojo server, publish a place, or ask whoever is here for a key.
	const client = startClient(box, { env: { TART_DISABLED_TOOLS: "open,sync,publish,key" } });
	t.after(async () => {
		await client.stop();
		box.remove();
	});
	await client.initialize();
	await connectPlugin(box, { placeName: "My_Game" });
	for (const { name, code } of examples) {
		const script = `const [name, source, id, root, file] = ["Loft", "return {}", "none", "Workspace", "none.rbxl"]; return await ${code};`;
		const result = await client.execute({ code: script });
		const text = result.content.map((block) => block.text ?? "").join("\n");
		assert.ok(!/is not a function|is not defined|SyntaxError|has no "|needs "/.test(text), `${name}: ${code}\n${text}`);
	}
});
