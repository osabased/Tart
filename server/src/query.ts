import type { Tool } from "@modelcontextprotocol/sdk/types.js";

const strings = { type: "array", items: { type: "string" }, minItems: 1, maxItems: 32 };
const properties = {
	root: { type: "string" },
	roots: strings,
	scope: { type: "string", enum: ["descendants", "children", "self"] },
	class: { type: ["string", "array"], items: { type: "string" } },
	name: { type: "string", description: "Its exact Name." },
	tag: { type: "string", description: "One it has." },
	exclude: strings,
	fields: strings,
	count: { type: "boolean" },
};

const ROUTING = {
	context: { type: "string", enum: ["plugin", "server", "client"], description: "Defaults to plugin, the edit session." },
	player: { type: "integer", description: "Test client, 1-based." },
};

/** What the server itself reads from a call to any tool, so no tool's own arguments need to include them. */
export const SERVER_PARAMS: ReadonlySet<string> = new Set([...Object.keys(ROUTING), "retryKey", "ifRevision"]);

export function withoutServerParams(args: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(args).filter(([key]) => !SERVER_PARAMS.has(key)));
}

export function queryTool(name: string): Tool {
	return {
		name,
		description:
			"Reads instances without Luau. Dotted root or roots, scope defaults to descendants. Filter by class (IsA) or a list; exclude takes paths. Gives path and fields (properties, lines, attributes, tags) of up to 60 matches plus total, or count:true for class totals.",
		inputSchema: { type: "object", properties: { ...properties, ...ROUTING }, additionalProperties: false },
		annotations: { readOnlyHint: true },
		_meta: { "anthropic/alwaysLoad": true },
	};
}

/** The run_luau call that answers a query. The generated Luau never logs, hence `_quiet`, and never edits, hence `_readOnly`. */
export function queryCall(args: Record<string, unknown>): Record<string, unknown> {
	const { context, player, format, ...rest } = args;
	return { code: queryCode(withoutServerParams(rest)), _quiet: true, _readOnly: true, ...compact({ context, player, format }) };
}

export function compact(fields: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function literal(value: unknown): string {
	if (typeof value !== "string" || !value || value.length > 512 || /[\x00-\x1f]/.test(value))
		throw new Error("Expected a nonempty single-line string up to 512 characters.");
	return JSON.stringify(value);
}

/** `always` comes first, however the list may spell it. */
function list(value: unknown, always?: string): string {
	if (!Array.isArray(value) || !value.length || value.length > 32) throw new Error("Expected 1–32 strings.");
	const named = value.map(literal);
	const all = always === undefined ? named : [literal(always), ...named.filter((name) => name.toLowerCase() !== literal(always))];
	return "{" + all.join(",") + "}";
}

function classTest(wanted: unknown): string {
	const classes = Array.isArray(wanted) ? wanted : [wanted];
	if (classes.length === 0 || classes.length > 32) throw new Error("Expected 1–32 classes.");
	return classes.map((name) => `instance:IsA(${literal(name)})`).join(" or ");
}

export function queryCode(args: Record<string, unknown>): string {
	for (const key of Object.keys(args)) {
		if (!Object.hasOwn(properties, key)) throw new Error("Unknown query field: " + key);
	}
	if (args.root !== undefined && args.roots !== undefined) throw new Error("Use root or roots.");
	if (args.count !== undefined && typeof args.count !== "boolean") throw new Error("count must be boolean.");
	if (args.count && args.fields !== undefined) throw new Error("Use count or fields.");
	const scope = args.scope === undefined ? "descendants" : args.scope;
	if (scope !== "descendants" && scope !== "children" && scope !== "self") throw new Error("Invalid scope.");
	const roots = args.roots === undefined ? [args.root === undefined ? "game" : args.root] : args.roots;
	// game:GetDescendants() is mostly Studio's own CoreGui, where tart.Find(game) is the place's services.
	const source = scope === "self" ? "{root}" : scope === "children" ? "root:GetChildren()"
		: "if root == game then tart.Find(root) else root:GetDescendants()";
	const tests = [
		args.name === undefined ? "" : `instance.Name == ${literal(args.name)}`,
		args.class === undefined ? "" : `(${classTest(args.class)})`,
		args.tag === undefined ? "" : `instance:HasTag(${literal(args.tag)})`,
	].filter(Boolean);
	const filter = tests.length ? `if not (${tests.join(" and ")}) then continue end` : "";
	const named = list(roots);
	// Only roots that overlap can give an instance twice.
	const overlaps = (roots as unknown[]).length > 1;
	const fields = args.count ? "" : list(args.fields === undefined ? ["ClassName"] : args.fields, "path");
	return `
local function resolve(path: string): Instance
	return tart.Resolve(path) or error("Missing path: " .. path)
end
${args.exclude === undefined ? "" : `
local excluded: { Instance } = {}
for _, path: string in ${list(args.exclude)} do
	table.insert(excluded, resolve(path))
end
local function isExcluded(instance: Instance): boolean
	for _, ancestor: Instance in excluded do
		if instance == ancestor or instance:IsDescendantOf(ancestor) then return true end
	end
	return false
end
`}
${overlaps ? "local seen: { [Instance]: boolean } = {}" : ""}
local selected: { Instance } = {}
local counts: { [string]: number } = {}
local total: number = 0
for _, path: string in ${named} do
	local root: Instance = resolve(path)
	for _, instance: Instance in ${source} do
		${filter}
		${args.exclude === undefined ? "" : "if isExcluded(instance) then continue end"}
		${overlaps ? "if seen[instance] then continue end\n\t\tseen[instance] = true" : ""}
		total += 1
		${args.count ? `local className: string = instance.ClassName
		counts[className] = (counts[className] or 0) + 1` : "if total <= 60 then table.insert(selected, instance) end"}
	end
end
${args.count ? "return {total = total, counts = counts}" : `
local rows = tart.Rows(selected, ${fields})
local noValue: { string } = {}
for _, field: string in ${fields} do
	local hasValue: boolean = #rows == 0
	for _, row in rows do
		if row[field] ~= nil then hasValue = true break end
	end
	if not hasValue then table.insert(noValue, field) end
end
return {total = total, rows = rows, noValue = if #noValue > 0 then noValue else nil}`}
`;
}

