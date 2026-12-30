--!strict

-- What code sees as `tart.Edit`: find-and-replace in a script that stays, through Studio's script editor, so that what a
-- person has typed there but Studio hasn't taken over is edited too and not lost.

local RunService = game:GetService("RunService")

local Edits = require(script.Parent.Parent.Exec.Edits)
local Path = require(script.Parent.Parent.Path)
local Steps = require(script.Parent.Parent.Exec.Steps)

local USAGE = 'tart.Edit takes a script or its path, and {{old, new}, ...}: tart.Edit("ServerScriptService.Shop", {{"local price = 5", "local price = 6"}})'
-- The agent wrote the new text itself, so the ends of a long one are enough to know it by.
local MOST_LINES = 6

local ScriptEdit = {}

local function read(edits: any): { Edits.Edit }
	if type(edits) ~= "table" or #edits == 0 then error(USAGE, 0) end
	-- One pair alone is as clear.
	if type(edits[1]) == "string" then edits = { edits } end
	local list: { Edits.Edit } = {}
	for index, edit in edits do
		local old, new = nil, nil
		if type(edit) == "table" then
			old, new = edit.old or edit[1], edit.new or edit[2]
		end
		if type(old) ~= "string" or old == "" or type(new) ~= "string" then error(USAGE, 0) end
		list[index] = { old = old, new = new }
	end
	return list
end

-- The lines that changed, as "12: text". Where text was only taken away, that is the line it was in.
local function changed(source: string, spans: { Edits.Span }): { string }
	local lines = string.split(Edits.LineEnds(source, false), "\n")
	local function lineAt(position: number): number
		local _, before = string.gsub(string.sub(source, 1, position - 1), "\n", "")
		return before + 1
	end
	local ranges: { { number } } = {}
	for _, span in spans do
		table.insert(ranges, { lineAt(span.first), lineAt(math.max(span.first, span.last)) })
	end
	table.sort(ranges, function(a, b) return a[1] < b[1] end)
	local shown: { string } = {}
	local done = 0
	for _, range in ranges do
		local first, last = math.max(range[1], done + 1), range[2]
		done = math.max(done, last)
		for line = first, last do
			if last - first >= MOST_LINES and line >= first + MOST_LINES // 2 and line <= last - MOST_LINES // 2 then
				if line == first + MOST_LINES // 2 then table.insert(shown, `... {last - first + 1 - MOST_LINES // 2 * 2} more lines`) end
				continue
			end
			table.insert(shown, `{line}: {lines[line]}`)
		end
	end
	return shown
end

local function write(instance: Instance, change: (source: string) -> string?)
	(game:GetService("ScriptEditorService") :: any):UpdateSourceAsync(instance, change)
end

function ScriptEdit.Edit(target: any, edits: any): string
	if RunService:IsRunning() then
		error("tart.Edit changes the place for good, so it is for the edit session. For one test, give playtest `scripts: [{script, edits: [{old, new}]}]`", 0)
	end
	local list = read(edits)
	local instance: any, reason = target, nil
	if type(target) == "string" then instance, reason = Path.ResolveScript(target) end
	if not instance then error(reason or "tart.Edit got nil for the script: there is no such instance", 0) end
	if typeof(instance) ~= "Instance" then error(USAGE, 0) end
	local name: string = instance:GetFullName()
	if not instance:IsA("LuaSourceContainer") then error(`{name} is a {instance.ClassName}, not a script`, 0) end

	local before = ""
	local edited: string?, problem: string?, spans: { Edits.Span } = nil, nil, {}
	Steps.WillType()
	local ok, refusal = pcall(write, instance, function(source: string): string?
		before = source
		edited, problem, spans = Edits.Place(source, list)
		return edited
	end)
	if problem then error(`{name}: {problem} Nothing was changed.`, 0) end
	if not ok or not edited then error(`{name} wasn't changed: {refusal or "Studio didn't open it for the edit"}`, 0) end
	Steps.Edited(instance, function(): boolean
		local isBack = false
		local wrote = pcall(write, instance, function(source: string): string?
			isBack = Edits.LineEnds(source, false) == Edits.LineEnds(edited :: string, false)
			return if isBack then before else nil
		end)
		return wrote and isBack
	end)
	return `{name}\n{table.concat(changed(edited, spans), "\n")}`
end

return ScriptEdit
