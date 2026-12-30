--!strict

-- Gives each piece of an agent's code that edits the place its own named step in the person's undo history.
--
-- Measured in Studio 0.751: only one recording can be open in all of Studio, the person's drags and Rojo's included, so
-- none is ever held here, not even for a frame. An empty recording takes in every tracked change since the last step,
-- and leaves none when there was none, so a step is cut at once where the code begins and ends. Append doesn't join steps.
--
-- A step may hold what others changed while the code waited, so a failed run is taken back only when it never waited.
-- Undo also can't bring back a destroyed instance or a script's old Source, so a run that lost either keeps the rest too:
-- the place is as it was, or as the run left it. What tart.Edit writes in a script isn't in the history either, so
-- tart.Undo puts that back itself.

local RunService = game:GetService("RunService")
-- Only the edit session has a history, and this module is loaded into the game's own VM too, which may not even ask
-- whether it's the edit session.
local hasAnswer: boolean, isEdit: boolean = pcall(RunService.IsEdit, RunService)
local History: any = if hasAnswer and isEdit then game:GetService("ChangeHistoryService") else nil

local Source = require(script.Parent.Source)
local Hands = require(script.Parent.Hands)
local Query = require(script.Parent.Parent.Lib.Query)
local Scope = require(script.Parent.Scope)

local Steps = { CanRecord = History ~= nil }

export type Step = {
	-- Calls the chunk with the rest, and takes back what it did if it raises without ever having waited.
	Run: (chunk: (...any) -> ...any, ...any) -> ...any,
	-- The step also ends with the run it is part of.
	Finish: () -> (),
	-- What became of the changes, once a failed step has ended. Nil when it made none.
	note: string?,
}

-- "made" left a step in the history, "refused" is Studio busy with someone else's recording.
type Cut = "made" | "empty" | "refused"

type Open = {
	name: string,
	-- Its code uses the history itself, so nothing is recorded around it.
	isOwn: boolean,
	waited: boolean,
	ok: boolean,
	left: boolean,
	refused: boolean,
	-- Tells whether anything changed, when an empty recording would cost the person their redo.
	changed: (() -> boolean)?,
	hearing: Hearing,
	mayType: boolean,
	-- What it requires may type too, which only the place's scripts tell.
	requires: boolean,
	scope: any,
	edited: Edited?,
}

-- The scripts a run edited, and when it last did, among the steps of `madeAt`.
type Edited = { name: string, at: number, scripts: { Script } }
-- Puts the old text back, unless the script holds something else by now. Yields.
type Script = { instance: Instance, putBack: () -> boolean }

-- What an undo of a run so far wouldn't bring back.
type Hearing = { Edited: (Instance) -> (), Lost: () -> string?, Stop: () -> (), Forget: () -> () }

local TITLE_LENGTH = 40
local ROLLED_BACK = "Its changes were rolled back."
local LEFT = "Its changes are still there: it waited, so others may have edited meanwhile. tart.Undo() takes back the last step, theirs included."
local NOT_UNDONE = "Its changes are still there; Studio didn't undo them."
local UNRECORDED = "Any changes it made are still there."
local EDITED = "Its script edits are still there; tart.Undo() takes them back."

-- What Studio prints for each instance an undo can't put back.
local LOCKED = "^The Parent property of .* is locked, current parent: "
local FRAMES_UNTIL_LOGGED = 3
-- Hearing of a removal makes it a tenth slower, even with nothing done about it. One destroyed instance settles it.
local MOST_REMOVALS = 200
-- The history doesn't follow Source or Archivable, and only code with one of these can set them, if through a library.
-- Hearing of them makes setting any property half as slow again.
local WAYS_TO_UNTRACKED = { "Source", "Archivable", ".lib", "require", ".state" }
local MOST_REMEMBERED = 10
-- Code with none of these can't change the text in an open script's editor as typing does: setting its Source isn't heard there.
local TYPES = "ScriptEditorService"
local WAYS_TO_TYPE = { TYPES, ".lib", ".state" }
local HEARD_WITHIN_SECONDS = 1

local count = 0
-- In the order they began.
local running: { Open } = {}
-- How many steps are open in each run. A timeline is one run with a step for each event.
local inScope: { [any]: number } = setmetatable({}, { __mode = "k" }) :: any
-- What tart.Undo took back last, whose redo isn't the person's to lose.
local undoneHere: string? = nil
-- What an undo of each step wouldn't bring back, for those that lost something.
local lostBy: { [string]: () -> string? } = {}
local remembered: { string } = {}
-- Which step came after which edit. The names alone don't tell, since they begin again when the plugin does.
local clock = 0
local madeAt: { [string]: number } = {}
local edits: { Edited } = {}
local undoing = 0
local typedUntil = 0
local requiredUntil = 0

local function top(): string?
	local can: boolean, name: string? = History:GetCanUndo()
	return if can then name else nil
end

local function cut(name: string): Cut
	Hands.Look(top())
	local id: string? = History:TryBeginRecording(name)
	if not id then return "refused" end
	Hands.Own(name)
	local ok: boolean, problem: any = pcall(History.FinishRecording, History, id, Enum.FinishRecordingOperation.Commit)
	if not ok then warn(`[Tart] couldn't end an undo step: {problem}`) end
	if top() ~= name then return "empty" end
	clock += 1
	madeAt[name] = clock
	return "made"
end

-- Whatever changed since the last step is this one's.
local function cutFor(open: Open): Cut
	local made: Cut = cut(open.name)
	if made == "made" then open.left = true end
	return made
end

local function title(code: string): string
	local line: string = string.match(code, "^[%s%-]*([^\r\n]*)") or ""
	if #line <= TITLE_LENGTH then return line end
	return (string.gsub(string.sub(line, 1, TITLE_LENGTH), "[\128-\255]+$", "")) .. "..."
end

local function newName(what: string): string
	repeat
		count += 1
	until not string.find(top() or "", `^Tart {count}:`)
	return `Tart {count}: {what}`
end

-- Even an empty recording clears what the person could redo.
local function wouldLoseRedo(): boolean
	local can: boolean, name: string? = History:GetCanRedo()
	return can and name ~= undoneHere
end

local function isOutsidePlace(instance: Instance): boolean
	for _, name in { "CoreGui", "PluginGuiService" } do
		if instance:IsDescendantOf(game:GetService(name :: any)) then return true end
	end
	return false
end

-- Costs a call for every property set, so it's only for while there is a redo to keep.
local function watch(): () -> boolean
	local changed = false
	local connections: { RBXScriptConnection } = {}
	local function heard(instance: Instance)
		if changed or instance:IsA("Camera") or isOutsidePlace(instance) then return end
		changed = true
	end
	for _, name in { "ItemChanged", "DescendantAdded", "DescendantRemoving" } do
		table.insert(connections, (game :: any)[name]:Connect(heard))
	end
	return function(): boolean
		for _, connection in connections do
			connection:Disconnect()
		end
		return changed
	end
end

local function counted(number: number, noun: string): string
	return `{number} {noun}{if number == 1 then "" else "s"}`
end

-- A normal instance refuses itself as its parent for another reason, and neither try changes anything.
local function isDestroyed(instance: Instance): boolean
	if instance.Parent then return false end
	local _, problem: any = pcall(function()
		instance.Parent = instance
	end)
	return string.find(tostring(problem), "is locked", 1, true) ~= nil
end

local function mentions(code: string, ways: { string }): boolean
	for _, way in ways do
		if string.find(code, way, 1, true) then return true end
	end
	return false
end

-- Hears what leaves the place and what the history doesn't follow, except of what came during the run: an undo removes
-- that.
local function hear(code: string): Hearing
	local isNew: { [Instance]: boolean }, gone: { [Instance]: boolean } = {}, {}
	local rewritten: { [Instance]: boolean }, wasArchivable: { [Instance]: boolean } = {}, {}
	local heard = 0
	local removing: RBXScriptConnection
	removing = game.DescendantRemoving:Connect(function(instance: Instance)
		heard += 1
		if heard > MOST_REMOVALS then
			removing:Disconnect()
		elseif not isNew[instance] and not isOutsidePlace(instance) then
			gone[instance] = true
		end
	end)
	local connections: { RBXScriptConnection } = {
		removing,
		game.DescendantAdded:Connect(function(instance: Instance)
			if not gone[instance] then isNew[instance] = true end
		end),
	}
	if mentions(code, WAYS_TO_UNTRACKED) then
		table.insert(connections, (game :: any).ItemChanged:Connect(function(instance: Instance, property: string)
			if property == "Source" then
				if not isNew[instance] then rewritten[instance] = true end
			elseif property == "Archivable" and wasArchivable[instance] == nil and not isNew[instance] then
				wasArchivable[instance] = not instance.Archivable
			end
		end))
	end

	local hearing: Hearing = {} :: any
	local canPutBack: { [Instance]: boolean } = {}
	function hearing.Edited(instance: Instance)
		canPutBack[instance] = true
	end
	-- Such as "destroyed 41 instances", or nil when an undo brings everything back.
	function hearing.Lost(): string?
		local destroyed, scripts, skipped = 0, 0, 0
		for instance in gone do
			if isDestroyed(instance) then
				destroyed += 1
			elseif not instance.Parent and not instance.Archivable then
				skipped += 1
			end
		end
		for instance in isNew do
			if not instance.Archivable and instance.Parent and not isOutsidePlace(instance) then skipped += 1 end
		end
		for instance, was in wasArchivable do
			if instance.Archivable ~= was and not gone[instance] then skipped += 1 end
		end
		for instance in rewritten do
			if not canPutBack[instance] then scripts += 1 end
		end
		local parts: { string } = {}
		if heard > MOST_REMOVALS then
			table.insert(parts, if destroyed > 0 then `destroyed at least {destroyed} instances` else `may have destroyed some of over {MOST_REMOVALS} instances it removed`)
		elseif destroyed > 0 then
			table.insert(parts, `destroyed {counted(destroyed, "instance")}`)
		end
		if scripts > 0 then table.insert(parts, `set the Source of {counted(scripts, "script")}`) end
		if skipped > 0 then table.insert(parts, `changed {counted(skipped, "instance")} the undo history skips (Archivable)`) end
		return if #parts > 0 then table.concat(parts, " and ") else nil
	end
	function hearing.Stop()
		for _, connection in connections do
			connection:Disconnect()
		end
		table.clear(connections)
	end
	-- What it made is most of what it holds, and only a rollback asks about that.
	function hearing.Forget()
		table.clear(isNew)
	end
	return hearing
end

-- For tart.Undo to say. Few, since each holds on to what its run removed.
local function remember(open: Open)
	if not lostBy[open.name] then table.insert(remembered, open.name) end
	lostBy[open.name] = open.hearing.Lost
	if #remembered > MOST_REMEMBERED then lostBy[table.remove(remembered, 1) :: string] = nil end
end

-- A place may have its signals deferred, those from the engine included.
local function areSignalsDeferred(): boolean
	local isHeard = false
	local event = Instance.new("BindableEvent")
	event.Event:Connect(function()
		isHeard = true
	end)
	event:Fire()
	local isDeferred: boolean = not isHeard
	event:Destroy()
	return isDeferred
end

local function undoTop(): (boolean, any)
	undoing += 1
	local ok: boolean, problem: any = pcall(History.Undo, History)
	task.spawn(function()
		for _ = 1, FRAMES_UNTIL_LOGGED do
			task.wait()
		end
		undoing -= 1
	end)
	return ok, problem
end

-- Whether a script in the place has what it takes to type. It reads every one, so it's asked last, once text did change.
local function canScriptsType(): boolean
	for _, script: any in Query.Scripts(game) do
		local source: string? = Source.Read(script)
		if source and string.find(source, TYPES, 1, true) then return true end
	end
	return false
end

-- Whether text that changed in a script's editor just now may be code's doing.
local function mayHaveTyped(): boolean
	local required: boolean = os.clock() < requiredUntil
	for _, open in running do
		if open.mayType then return true end
		required = required or open.requires
	end
	return os.clock() < typedUntil or required and canScriptsType()
end

-- From the plugin's first moment, or what the person did before it would count as nobody's.
function Steps.Listen()
	Hands.Listen(mayHaveTyped)
	Hands.Watch(top)
end

-- What somebody other than Tart did in the place, or nil if nothing of that was seen.
function Steps.OthersDid(): string?
	Hands.Look(top())
	return Hands.Seen()
end

-- Whether a line in Studio's output is only an undo saying what it couldn't put back.
function Steps.IsUndoNoise(text: string): boolean
	return undoing > 0 and string.find(text, LOCKED) ~= nil
end

local function isInside(scope: any): boolean
	local outer: any = scope and scope.parent
	while outer do
		if (inScope[outer] or 0) > 0 then return true end
		outer = outer.parent
	end
	return false
end

local function finishCut(open: Open)
	if open.isOwn then return end
	if open.changed then
		-- Behind the signals of its last changes.
		task.defer(function()
			if (open.changed :: any)() then cut(open.name) end
		end)
		return
	end
	open.refused = cutFor(open) == "refused"
end

-- Begins a step for `code`, or returns nil inside code that already has one.
function Steps.Begin(code: string): Step?
	local scope: any = Scope.Current()
	if isInside(scope) then return nil end

	local open: Open = {
		name = newName(title(code)),
		hearing = hear(code),
		isOwn = string.find(code, "ChangeHistoryService", 1, true) ~= nil,
		waited = false,
		ok = false,
		left = false,
		refused = false,
		mayType = mentions(code, WAYS_TO_TYPE),
		requires = string.find(code, "require", 1, true) ~= nil,
		scope = scope,
	}
	-- Whatever changed before now is the run's that was last at work, or nobody's here.
	local latest: Open? = nil
	for _, other in running do
		-- It is only mid-way when it's waiting.
		other.waited = true
		if not other.isOwn then latest = other end
	end
	if not open.isOwn then
		if wouldLoseRedo() then
			open.changed = watch()
		elseif latest then
			cutFor(latest)
		else
			cut(`Changes before {open.name}`)
		end
	end
	table.insert(running, open)
	if scope then inScope[scope] = (inScope[scope] or 0) + 1 end

	local step: Step = { note = nil } :: any
	local isOver = false
	local function finish()
		if isOver then return end
		isOver = true
		table.remove(running, table.find(running, open))
		if open.mayType then typedUntil = os.clock() + HEARD_WITHIN_SECONDS end
		if open.requires then requiredUntil = os.clock() + HEARD_WITHIN_SECONDS end
		finishCut(open)
		if open.ok then
			-- Behind the signals of its last changes, and after the reply.
			task.defer(function()
				open.hearing.Stop()
				open.hearing.Forget()
				if not open.isOwn then remember(open) end
			end)
		else
			open.hearing.Stop()
		end
		if scope then
			inScope[scope] -= 1
			-- What the call left running goes in one more step, once the last of it has ended.
			scope.onIdle = if open.isOwn then nil else function()
				if not wouldLoseRedo() then cut(open.name) end
			end
		end
		if open.ok or step.note then return end
		if open.isOwn then
			if open.edited then step.note = EDITED end
			return
		end
		remember(open)
		local what: string? = open.hearing.Lost()
		step.note = if open.left then LEFT elseif open.refused or open.changed then UNRECORDED elseif open.edited then EDITED else nil
		if what then step.note = `{step.note or UNRECORDED} It {what}, which undo can't bring back.` end
	end
	local callOff = Scope.Cleanup(finish)
	function step.Finish()
		callOff()
		finish()
	end

	local function rollBack()
		if open.waited or open.isOwn or open.changed or open.edited then return end
		local made: Cut = cutFor(open)
		if areSignalsDeferred() then
			task.defer(task.spawn, coroutine.running())
			coroutine.yield()
			-- What ran meanwhile may have changed something, which is then in a step of its own on top.
			if cut(`Changes after {open.name}`) ~= "empty" then return end
		end
		open.hearing.Stop()
		local what: string? = open.hearing.Lost()
		if what then
			remember(open)
			step.note = `Its changes are still there: it {what}, which undo can't bring back.`
			return
		end
		if made ~= "made" or top() ~= open.name then return end
		local undone: boolean = undoTop() and top() ~= open.name
		step.note = if undone then ROLLED_BACK else NOT_UNDONE
		-- Clears the redo, which would bring the failed half back.
		if undone then cut(open.name) end
	end

	function step.Run(chunk: (...any) -> ...any, ...: any): ...any
		-- Deferred work runs as soon as this thread waits, and not before.
		task.defer(function()
			open.waited = true
		end)
		local produced: any = table.pack(pcall(chunk, ...))
		open.ok = produced[1]
		if open.ok then return table.unpack(produced, 2, produced.n) end
		rollBack()
		error(produced[2], 0)
	end
	return step
end

export type Passing = { Made: () -> (), TakeBack: <T>(undo: () -> T) -> T }

-- For a tool's change that it puts back itself. A property set and set back would leave a step that does nothing, so its
-- steps are taken out of the history again, unless something else is on top by then.
function Steps.Passing(what: string): Passing
	if not History then
		return { Made = function() end, TakeBack = function(undo: () -> any): any return undo() end } :: any
	end
	local name: string = newName(what)
	cut(`Changes before {name}`)
	return {
		Made = function()
			cut(name)
		end,
		TakeBack = function(undo: () -> any): any
			cut(`Changes before the end of {name}`)
			local isOnTop: boolean = top() == name
			local result: any = undo()
			local back: string = `{name}, put back`
			if cut(back) == "made" and isOnTop and pcall(History.Undo, History) and pcall(History.Undo, History) then
				cut(back)
			end
			return result
		end,
	} :: any
end

local function current(): Open?
	local scope: any = Scope.Current()
	while scope do
		for index = #running, 1, -1 do
			if running[index].scope == scope then return running[index] end
		end
		scope = scope.parent
	end
	return nil
end

-- Before code changes the text in a script's editor, or that would count as the person's typing.
function Steps.WillType()
	local open = current()
	if open then open.mayType = true end
end

function Steps.Edited(instance: Instance, putBack: () -> boolean)
	local open = current()
	if not open then return end
	local edited: Edited = open.edited or { name = open.name, at = 0, scripts = {} }
	if not open.edited then
		open.edited = edited
		table.insert(edits, edited)
		if #edits > MOST_REMEMBERED then table.remove(edits, 1) end
	end
	clock += 1
	edited.at = clock
	table.insert(edited.scripts, { instance = instance, putBack = putBack })
	open.hearing.Edited(instance)
end

-- Says which scripts it couldn't put back.
local function putBack(edited: Edited): string?
	table.remove(edits, table.find(edits, edited))
	for _, open in running do
		if open.edited == edited then open.edited = nil end
	end
	Steps.WillType()
	local kept: { string }, isKept: { [Instance]: boolean } = {}, {}
	for index = #edited.scripts, 1, -1 do
		local instance = edited.scripts[index].instance
		if isKept[instance] or edited.scripts[index].putBack() then continue end
		isKept[instance] = true
		table.insert(kept, instance:GetFullName())
	end
	return if #kept > 0 then `{table.concat(kept, ", ")} changed since, so it wasn't put back` else nil
end

-- What code sees as `tart.Undo`: takes back the last step in the history if it's an agent's, with the scripts that run
-- edited, and returns its name.
function Steps.Undo(): string
	if not History then error("only the edit session has undo steps", 2) end
	local latest: Open? = running[#running]
	-- An edit of the code that asks is its own last step.
	if latest and not latest.isOwn and not latest.changed and cutFor(latest) == "made" then remember(latest) end
	local name: string? = top()
	-- By name alone, as those from before the plugin was reloaded are an agent's too.
	local isAgents: boolean = name ~= nil and string.find(name, "^Tart %d+:") ~= nil
	local edited: Edited? = edits[#edits]
	-- Somebody else's step on top may cover one that the run left besides.
	if edited and edited.name ~= name and (if isAgents then (madeAt[name :: string] or 0) < edited.at else not name or not madeAt[edited.name]) then
		local problem = putBack(edited)
		return if problem then `{edited.name} ({problem})` else edited.name
	end
	if not name or not isAgents then
		error(if name then `the last undo step is "{name}", which isn't an agent's` else "there is nothing to undo", 2)
	end
	local ok: boolean, problem: any = undoTop()
	if not ok then error(problem, 2) end
	undoneHere = name
	local lost = lostBy[name]
	local what: string? = if lost then lost() else nil
	local kept: string? = nil
	for _, one in edits do
		if one.name ~= name then continue end
		kept = putBack(one)
		break
	end
	local notes: { string } = {}
	if what then table.insert(notes, `it {what}, which undo can't bring back`) end
	if kept then table.insert(notes, kept) end
	return if #notes > 0 then `{name} ({table.concat(notes, "; ")})` else name
end

return Steps
