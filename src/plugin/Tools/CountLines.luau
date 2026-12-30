--!strict

local Path = require(script.Parent.Parent.Path)
local Query = require(script.Parent.Parent.Lib.Query)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Source = require(script.Parent.Parent.Exec.Source)

local DEFAULT_MAX_RESULTS = 50
local HARD_MAX_RESULTS = 500
local EXCLUDE_TAG = "excludeLOC"

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "count_lines",
	description = "Lines of code for every script under a root, biggest first, with totals and a hot "
		.. "column (per-frame connections, while-true loops, connect count) since a 40-line Heartbeat "
		.. "handler outranks a 2000-line shop. Skips any "
		.. `script tagged {EXCLUDE_TAG} and anything under an instance with that tag -- tag LibMP, `
		.. "vendored libraries and the Tart plugin itself so they don't dominate the list. This is "
		.. "the first step of a performance pass: the long scripts are where the frame time usually "
		.. "is, so read the top of this list and hand the suspects to profile_scripts.",
	inputSchema = {
		type = "object",
		properties = {
			root = {
				type = "string",
				description = 'Dotted path to count under, like "ServerScriptService". Defaults to the whole place.',
			},
			maxResults = {
				type = "integer",
				description = "How many scripts to list. Defaults to 50. Totals always cover everything.",
				minimum = 1,
				maximum = HARD_MAX_RESULTS,
			},
			minLines = {
				type = "integer",
				description = "Leave out scripts shorter than this. Defaults to 0.",
				minimum = 0,
			},
		},
	},
	tags = { title = "Count Lines", readOnly = true, idempotent = true },
}

type Entry = {
	path: string,
	className: string,
	lines: number,
	code: number,
	perFrame: number,
	polling: number,
	connects: number,
}

-- Cheap signals that a script does per-frame work, which ranks better than length does.
local PER_FRAME = {
	"Heartbeat:Connect",
	-- RenderStepped's too.
	"Stepped:Connect",
	"PreSimulation:Connect",
	"PostSimulation:Connect",
	"PreRender:Connect",
	"PreAnimation:Connect",
	"BindToRenderStep",
}

local function occurrences(source: string, text: string): number
	local count, at = 0, string.find(source, text, 1, true)
	while at do
		count += 1
		at = string.find(source, text, at + #text, true)
	end
	return count
end

local function countHot(source: string): (number, number, number)
	local perFrame = 0
	for _, connection in PER_FRAME do
		perFrame += occurrences(source, connection)
	end
	local _, polling = string.gsub(source, "while%s+true%s+do", "")
	return perFrame, polling, occurrences(source, ":Connect(")
end

-- Lines that aren't blank or a bare comment, so a script that's half header
-- comments doesn't outrank one that's all logic.
local function countCode(source: string): number
	local code = 0
	for line in string.gmatch(source .. "\n", "([^\n]*)\n") do
		local trimmed = string.match(line, "^%s*(.-)%s*$") :: string
		if trimmed ~= "" and string.sub(trimmed, 1, 2) ~= "--" then
			code += 1
		end
	end
	return code
end

function Tool.Run(arguments: { root: string?, maxResults: number?, minLines: number? }): Result
	local root, why = Path.ResolveRoot(arguments.root)
	if not root then return Reply.Fail(why :: string) end

	local scripts: { Instance }, excluded: number = Query.Scripts(root, EXCLUDE_TAG)
	local entries: { Entry } = {}
	local unreadable = 0
	local totalLines, totalCode = 0, 0
	for _, instance in scripts do
		Scope.Breathe()
		local source = Source.Read(instance)
		if not source then
			unreadable += 1
			continue
		end
		local lines, code = Query.CountLines(source), countCode(source)
		local perFrame, polling, connects = countHot(source)
		totalLines += lines
		totalCode += code
		table.insert(entries, {
			path = instance:GetFullName(),
			className = instance.ClassName,
			lines = lines,
			code = code,
			perFrame = perFrame,
			polling = polling,
			connects = connects,
		})
	end

	table.sort(entries, function(a, b)
		return a.lines > b.lines
	end)

	local minLines = arguments.minLines or 0
	local limit = math.clamp(arguments.maxResults or DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS)
	local out = {
		`{#entries} script(s) under {Path.Describe(root)}: {totalLines} lines, {totalCode} of them code`,
		"lines code class path [hot]",
	}
	local shown = 0
	for _, entry in entries do
		if entry.lines < minLines then
			break
		end
		if shown >= limit then
			table.insert(out, `-- {#entries - shown} more; raise maxResults or set minLines`)
			break
		end
		shown += 1
		local hot = {}
		if entry.perFrame > 0 then
			table.insert(hot, `{entry.perFrame} per-frame`)
		end
		if entry.polling > 0 then
			table.insert(hot, `{entry.polling} while-true`)
		end
		if entry.connects > 0 then
			table.insert(hot, `{entry.connects} connect`)
		end
		local hotNote: string = if #hot > 0 then ` [{table.concat(hot, ", ")}]` else ""
		table.insert(out, `{entry.lines} {entry.code} {entry.className} {entry.path}{hotNote}`)
	end
	if excluded > 0 then
		table.insert(out, `-- {excluded} script(s) tagged {EXCLUDE_TAG} left out`)
	end
	if unreadable > 0 then
		table.insert(
			out,
			`-- {unreadable} script(s) couldn't be read (allow script injection for Tart in Plugin Management)`
		)
	end

	return Reply.Text(table.concat(out, "\n"))
end

return Tool
