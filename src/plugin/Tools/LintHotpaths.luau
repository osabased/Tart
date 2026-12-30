--!strict

local Lint = require(script.Parent.Parent.Lib.Lint)
local Path = require(script.Parent.Parent.Path)
local Query = require(script.Parent.Parent.Lib.Query)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Source = require(script.Parent.Parent.Exec.Source)

local DEFAULT_MAX_RESULTS = 60
local HARD_MAX_RESULTS = 400
local EXCLUDE_TAG = "excludeLOC"

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "lint_hotpaths",
	description = "Static pass over every script under a root for the shapes that cost frame time, "
		.. "ranked by how often they'd run: tree walks, Instance.new/Clone, string building and "
		.. "physics queries inside Heartbeat/RenderStepped/Touched handlers or loops; polling "
		.. "while-true loops; legacy wait/spawn; deep game.X.Y.Z paths and require inside "
		.. "functions; connections made per run. Follows handlers and what they call by name within a "
		.. "script. Reads Studio's Source, so it sees Studio-only "
		.. "scripts too. No playtest needed. It's a shortlist for profile_scripts, not a verdict -- a "
		.. "high finding in code that runs once a match is fine. Skips anything tagged excludeLOC.",
	inputSchema = {
		type = "object",
		properties = {
			root = {
				type = "string",
				description = 'Dotted path to scan under, like "ServerScriptService". Defaults to the whole place.',
			},
			minSeverity = {
				type = "string",
				description = "Lowest severity to list. Defaults to medium.",
				enum = { "high", "medium", "low" },
			},
			maxResults = {
				type = "integer",
				description = "Findings to list. Defaults to 60.",
				minimum = 1,
				maximum = HARD_MAX_RESULTS,
			},
		},
	},
	tags = { title = "Lint Hot Paths", readOnly = true, idempotent = true },
	timeoutMs = 60000,
}

-- What each script's text was found to hold, so a second look only reads the scripts that changed.
type Known = { findings: { Lint.Finding }?, why: string? }
local MAX_KNOWN = 4000
local known: { [string]: Known } = {}
local knownCount = 0

local function lint(source: string): Known
	local earlier: Known? = known[source]
	if earlier then return earlier end
	if knownCount >= MAX_KNOWN then
		known, knownCount = {}, 0
	end
	local findings, why = Lint.Script(source)
	local result: Known = { findings = findings, why = why }
	known[source] = result
	knownCount += 1
	return result
end

type Row = { script: Instance, finding: Lint.Finding }

-- One script's findings: a line per severity and context, with the lines each thing is on.
local function renderScript(findings: { Lint.Finding }): { string }
	local out: { string } = {}
	local index = 1
	while index <= #findings do
		local first = findings[index]
		local details: { string } = {}
		local linesOf: { [string]: { string } } = {}
		while findings[index] and findings[index].severity == first.severity and findings[index].context == first.context do
			local finding = findings[index]
			local lines = linesOf[finding.detail]
			if not lines then
				lines = {}
				linesOf[finding.detail] = lines
				table.insert(details, finding.detail)
			end
			table.insert(lines, tostring(finding.line))
			index += 1
		end
		local parts: { string } = {}
		for _, detail in details do
			table.insert(parts, `{detail} {table.concat(linesOf[detail], ",")}`)
		end
		table.insert(out, `  {first.severity}, {first.context}: {table.concat(parts, "; ")}`)
	end
	return out
end

function Tool.Run(arguments: { root: string?, minSeverity: string?, maxResults: number? }): Result
	local root, why = Path.ResolveRoot(arguments.root)
	if not root then return Reply.Fail(why :: string) end
	local least: string = arguments.minSeverity or "medium"
	local floor: number = Lint.Rank[least] or 2
	local limit = math.clamp(arguments.maxResults or DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS)

	local scripts: { Instance }, excluded: number = Query.Scripts(root, EXCLUDE_TAG)
	local rows: { Row } = {}
	local scanned, unreadable = 0, 0
	local weights: { [Instance]: number } = {}
	local broken: { string } = {}
	for _, instance in scripts do
		Scope.Breathe()
		local source = Source.Read(instance)
		if not source then
			unreadable += 1
			continue
		end
		local result = lint(source)
		if not result.findings then
			table.insert(broken, `{instance:GetFullName()} ({result.why})`)
			continue
		end
		scanned += 1
		for _, finding in result.findings do
			if Lint.Rank[finding.severity] < floor then continue end
			table.insert(rows, { script = instance, finding = finding })
			weights[instance] = (weights[instance] or 0) + Lint.Rank[finding.severity]
		end
	end

	local paths: { [Instance]: string } = {}
	local hitCount = 0
	for instance in weights do
		paths[instance] = instance:GetFullName()
		hitCount += 1
	end
	-- Whatever maxResults cuts off is the mildest of all, then the lightest scripts'.
	table.sort(rows, function(a, b)
		local ra, rb = Lint.Rank[a.finding.severity], Lint.Rank[b.finding.severity]
		if ra ~= rb then return ra > rb end
		if weights[a.script] ~= weights[b.script] then return weights[a.script] > weights[b.script] end
		if paths[a.script] ~= paths[b.script] then return paths[a.script] < paths[b.script] end
		if a.finding.context ~= b.finding.context then return a.finding.context < b.finding.context end
		return a.finding.line < b.finding.line
	end)
	local shown: { Instance } = {}
	local findingsOf: { [Instance]: { Lint.Finding } } = {}
	for index = 1, math.min(limit, #rows) do
		local row = rows[index]
		if not findingsOf[row.script] then
			findingsOf[row.script] = {}
			table.insert(shown, row.script)
		end
		table.insert(findingsOf[row.script], row.finding)
	end
	table.sort(shown, function(a, b)
		if weights[a] ~= weights[b] then return weights[a] > weights[b] end
		return paths[a] < paths[b]
	end)

	local place = Path.Describe(root)
	local order = if hitCount > 1 then ", heaviest first" else ""
	local out = {
		`{#rows} finding(s) at {least} or worse in {hitCount} of {scanned} script(s) under {place}{order}`,
	}
	for _, instance in shown do
		table.insert(out, paths[instance])
		for _, line in renderScript(findingsOf[instance]) do
			table.insert(out, line)
		end
	end
	if #rows > limit then
		table.insert(out, `-- {#rows - limit} more, none worse than {rows[limit].finding.severity}; raise maxResults or narrow root`)
	end
	if #broken > 0 then
		table.insert(out, `-- {#broken} script(s) not checked, because their code is broken: {table.concat(broken, "; ", 1, math.min(8, #broken))}`)
	end
	if excluded > 0 then
		table.insert(out, `-- {excluded} script(s) tagged {EXCLUDE_TAG} left out`)
	end
	if unreadable > 0 then
		table.insert(out, `-- {unreadable} script(s) couldn't be read (allow script injection for Tart)`)
	end
	return Reply.Text(table.concat(out, "\n"))
end

return Tool
