// Stands in for the MCP server that comes with Studio. The file it is given says what it answers, and gets what it was asked.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [script] = process.argv.slice(2);
const answers = JSON.parse(readFileSync(script, "utf8"));
let looks = 0;
const say = (text, isError) => ({ content: [{ type: "text", text }], ...(isError && { isError }) });

function answer(name, args) {
	if (name === "list_roblox_studios") return say(JSON.stringify({ studios: answers.studios[Math.min(looks++, answers.studios.length - 1)] }));
	appendFileSync(`${script}.asked`, `${name} ${args.studio_id} ${args.is_start ?? ""}\n`);
	if (name === "get_studio_state") return say("- Current Studio Mode: Play");
	if (name === "save_place") {
		if (answers.save.status === "Saved") writeFileSync(answers.save.filePath, answers.save.writes);
		return { content: [...say(answers.save.message ?? "").content, ...say(JSON.stringify(answers.save)).content] };
	}
	if (args.is_start) return answers.refuses ? say(answers.refuses, true) : say("Success");
	return answers.video ? say(JSON.stringify({ status: "completed", artifacts: answers.video })) : say("Client datamodel is not available in Edit mode", true);
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "RobloxStudio", version: "1" } } : answer(params.name, params.arguments);
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
});
lines.on("close", () => appendFileSync(`${script}.asked`, "ended\n"));
