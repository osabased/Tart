--!strict

-- The memory of an optimization pass, kept on the Tart server per place: what's been profiled,
-- what was found, what was proposed, what the user said. Read it at the start of a pass so a
-- second session doesn't redo the first one's work, and write it as each script is closed out.

local HttpService = game:GetService("HttpService")

local Bridge = require(script.Parent.Parent.Bridge)
local Names = require(script.Parent.Parent.Exec.Names)
local Reply = require(script.Parent.Parent.Exec.Reply)

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "optimization_ledger",
	description = "Per-place record of the optimization pass, stored by the Tart server under "
		.. "~/.tart/optimization/<place>.json. read lists every script touched so far with its status "
		.. "and numbers; write merges fields into one script's entry (status: profiled | proposed | "
		.. "tried | applied | rejected | skipped, plus whatever else is worth keeping -- worst frame "
		.. "before/after, the fix in one line, why it was rejected); clear removes an entry. Read it "
		.. "before starting a pass and write it before moving to the next script, so the final report "
		.. "can total what the pass saved.",
	inputSchema = {
		type = "object",
		properties = {
			action = { type = "string", enum = { "read", "write", "clear" } },
			script = { type = "string", description = "Dotted path of the script the entry is about (write/clear)." },
			entry = {
				type = "object",
				description = "Fields to merge for write. Free-form; `status` and `summary` are the ones the "
					.. "listing shows.",
				additionalProperties = true,
			},
		},
		required = { "action" },
	},
	tags = { title = "Optimization Ledger", idempotent = true },
}

local function fieldText(value: any): string
	if type(value) ~= "table" then return tostring(value) end
	return HttpService:JSONEncode(value)
end

local function renderEntry(script: string, entry: { [string]: any }): string
	local extras: { string } = {}
	for field, value in entry do
		if field ~= "status" and field ~= "summary" and field ~= "updatedAt" then
			table.insert(extras, `{field}={fieldText(value)}`)
		end
	end
	table.sort(extras)
	local summary: string = if entry.summary then ` -- {entry.summary}` else ""
	local details: string = if #extras > 0 then ` ({table.concat(extras, ", ")})` else ""
	return `{entry.status or "?"} {script}{summary}{details}`
end

local function render(entries: { [string]: any }): string
	local scripts: { string } = Names.Sorted(entries)
	if #scripts == 0 then
		return "the ledger is empty for this place"
	end
	local lines: { string } = { `{#scripts} script(s) in the ledger, updatedAt left out:` }
	for _, script in scripts do
		table.insert(lines, renderEntry(script, entries[script]))
	end
	return table.concat(lines, "\n")
end

function Tool.Run(arguments: { action: string?, script: string?, entry: { [string]: any }? }): Result
	local action = arguments.action
	if action == "read" then
		local ok, payload = Bridge.Request("ledger/read", {}, 10)
		if not ok then
			return Reply.Fail(tostring(payload))
		end
		return Reply.Text(render(payload.entries or {}))
	end

	if type(arguments.script) ~= "string" or arguments.script == "" then
		return Reply.Fail(`{tostring(action)} needs a script path`)
	end
	if action == "write" then
		if type(arguments.entry) ~= "table" then
			return Reply.Fail("write needs an entry object")
		end
	elseif action ~= "clear" then
		return Reply.Fail(`action must be read, write or clear -- got "{tostring(action)}"`)
	end

	local ok, payload = Bridge.Request("ledger/write", {
		key = arguments.script,
		-- Absent on the wire for clear; the server reads that as "delete".
		entry = if action == "clear" then nil else arguments.entry,
	}, 10)
	if not ok then
		return Reply.Fail(tostring(payload))
	end
	local entry: { [string]: any }? = (payload.entries or {})[arguments.script]
	if entry then
		return Reply.Text(renderEntry(arguments.script :: string, entry))
	end
	return Reply.Text(if payload.existed then `cleared {arguments.script}` else `the ledger has no {arguments.script}`)
end

return Tool
