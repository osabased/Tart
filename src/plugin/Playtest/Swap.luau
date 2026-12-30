--!strict

-- Starts a playtest that runs different Source in some scripts.
--
-- This writes to the edit place, because nothing else can change what a test runs from its first line: Studio
-- copies the place as the test starts, and Tart's plugin loads in the test after the game's scripts do. So the
-- write is kept as short as the copy, and undoable by itself: each replacement carries the text it replaced
-- (Original.luau) and a tag that finds it, and Recover puts back whatever a crash left behind.

local CollectionService = game:GetService("CollectionService")

local Edits = require(script.Parent.Parent.Exec.Edits)
local Original = require(script.Parent.Original)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Session = require(script.Parent.Session)
local Source = require(script.Parent.Parent.Exec.Source)
local Steps = require(script.Parent.Parent.Exec.Steps)

local TAG = "TartReplaced"

local Swap = {}

export type Replacement = { instance: Instance, source: string }

-- `restarted` when it took the place of a test that was running.
export type Launched = Session.Launched & { restarted: boolean? }

-- Reads each script once so the caller gets the text to build a replacement from, and the exact
-- text to restore.
function Swap.ReadSource(instance: Instance): (string?, string?)
	if not instance:IsA("LuaSourceContainer") then
		return nil, `{instance:GetFullName()} is a {instance.ClassName}, not a script`
	end
	local source = Source.Read(instance)
	if not source then
		return nil, `couldn't read {instance:GetFullName()} -- allow script injection for Tart in Plugin Management`
	end
	return source, nil
end

-- Puts back every script a replacement was left in. Returns their names, and what couldn't be put back.
-- Edit session only.
function Swap.Recover(): ({ string }, string?)
	local recovered: { string } = {}
	local stuck: { string } = {}
	local edited: { string } = {}
	for _, instance: any in CollectionService:GetTagged(TAG) do
		local source, why = Swap.ReadSource(instance)
		local original = if source then Original.Read(source) else nil
		local ok = pcall(function()
			if original then instance.Source = original end
		end)
		if why or not ok then
			table.insert(stuck, instance:GetFullName())
			continue
		end
		if source and not original and Original.IsIn(source) then
			table.insert(edited, instance:GetFullName())
			continue
		end
		CollectionService:RemoveTag(instance, TAG)
		if original then table.insert(recovered, instance:GetFullName()) end
	end
	local problems: { string } = {}
	if #stuck > 0 then table.insert(problems, `Studio wouldn't take back the original Source of {table.concat(stuck, ", ")}`) end
	if #edited > 0 then
		table.insert(problems, `{table.concat(edited, ", ")} still runs a replacement, because its end was edited before the original was put back`)
	end
	if #problems == 0 then return recovered, nil end
	return recovered, `{table.concat(problems, ". ")}. The original is in the TART_ORIGINAL comment at the end of each`
end

local function putBack(): string?
	local _, problem = Swap.Recover()
	return problem
end

-- Writing Source could lose what the person has typed but Studio hasn't taken over into it.
function Swap.HasUnsavedEdits(instance: Instance, source: string): boolean
	local readable, shown = pcall(function(): string
		return (game:GetService("ScriptEditorService") :: any):GetEditorSource(instance)
	end)
	return readable and Edits.LineEnds(shown, false) ~= Edits.LineEnds(source, false)
end

-- What to write into each script, or why one can't be replaced. Writes nothing.
local function plan(replacements: { Replacement }): ({ string }?, string?)
	local texts: { string } = {}
	-- The second one would keep the first as its original, and that is what would be put back.
	local given: { [Instance]: boolean } = {}
	for index, replacement in replacements do
		local instance = replacement.instance
		local name = instance:GetFullName()
		if given[instance] then return nil, `{name} is given twice` end
		given[instance] = true
		local current, why = Swap.ReadSource(instance)
		if not current then return nil, why end
		if Swap.HasUnsavedEdits(instance, current) then
			return nil, `{name} has edits in the script editor that aren't in its Source, so it wasn't touched. Ask the user to commit or discard them`
		end
		local carried, excess = Original.Attach(replacement.source, current)
		if not carried then return nil, `{name} can't be replaced and safely put back: {excess}. Nothing was changed` end
		texts[index] = carried
	end
	return texts, nil
end

local function start(replacements: { Replacement }, launch: Session.Launch, isRun: boolean?): Launched
	local function refuse(problem: string): Launched
		return { open = false, players = 0, problem = problem }
	end
	-- Whatever an earlier crash left is the wrong text to keep as an original.
	local left = putBack()
	if left then return refuse(left) end
	-- Before a running test is stopped for it.
	local _, unfit = plan(replacements)
	if unfit then return refuse(unfit) end

	local like = Session.Like(launch)
	local running = Session.Running()
	if running then
		if isRun then return refuse(`a playtest is already running ({running}), and a run would leave none. Stop it first, or use action start, which takes its place`) end
		local failure: string? = Session.Stop()
		if failure then return refuse(failure) end
	end

	if #replacements > 0 then
		local restore: () -> string? = function() return nil end
		function like.prepare(): string?
			-- Another test may have been starting until now, and the person may have typed.
			local texts, why = plan(replacements)
			if not texts then return why end
			-- Source isn't in the undo history, but the tag is.
			local passing = Steps.Passing("playtest scripts")
			restore = Scope.Owe(function(): string?
				return passing.TakeBack(putBack)
			end)
			for index, replacement in replacements do
				local instance: any = replacement.instance
				local written = pcall(function()
					CollectionService:AddTag(instance, TAG)
					instance.Source = texts[index]
				end)
				if not written then return restore() or `couldn't write {instance:GetFullName()}` end
			end
			passing.Made()
			return nil
		end
		function like.copied(): string?
			return restore()
		end
	end
	local launched: Launched = Session.Launch(like) :: any
	launched.restarted = if running then true else nil
	return launched
end

local isStarting = false

-- As Session.Launch, with `replacements` in the test and never left in the place. Takes the place of a running test and,
-- where `launch` doesn't say, is played as that was. `isRun` for a run, which ends with its test and so replaces none.
function Swap.Launch(replacements: { Replacement }, launch: Session.Launch, isRun: boolean?): Launched
	-- A second one would put back the first one's replacements before its test has copied them.
	if isStarting then return { open = false, players = 0, problem = "another call is starting a playtest; try again once it is up" } end
	isStarting = true
	local finish = Scope.Owe(function()
		isStarting = false
	end)
	local launched = start(replacements, launch, isRun)
	finish()
	return launched
end

return Swap
