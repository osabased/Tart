--!strict

-- Undo steps over the real Runner and Scope, and the simulator's ChangeHistoryService.

local task = require("@lune/task")

local History = require("./sim/History")
local PluginLinks = require("./sim/PluginLinks")
local Scripts = require("./sim/Scripts")
local expectContains = require("./expectContains")
local loadPlugin = require("./loadPlugin")

local Spec: { [string]: () -> () } = {}

local function open(isDeferred: boolean?): any
	local Deadline = loadPlugin("Exec/Deadline")
	local place = Scripts.new("DataModel", "game")
	local folder = Scripts.new("Folder", "Folder", place)
	local service = History.new(place, isDeferred)
	local typed = PluginLinks.signal()
	local later = 0
	service.IsEdit = function() return true end
	local game: any = { GetService = function(_: any, name: string): any
		if name == "ScriptEditorService" then return { TextDocumentDidChange = typed } end
		return if string.find(name, "Gui") then {} else service
	end }
	for _, name in { "ItemChanged", "DescendantAdded", "DescendantRemoving" } do
		game[name] = service.signals[name]
	end
	local warned: { string } = {}
	-- `scripts` are those of the place.
	local studio: any = { scripts = {} }
	local Runner = loadPlugin("Exec/Runner")
	studio.folder, studio.history = folder, service
	studio.warned, studio.Runner = warned, Runner
	-- As the plugin does when it starts, and again when it is reloaded in the same Studio.
	function studio.load()
		studio.Steps = loadPlugin("Exec/Steps", { globals = {
			game = game,
			Instance = service.Instance,
			os = { clock = function() return os.clock() + later end },
			warn = function(text: string) table.insert(warned, text) end,
			Enum = { FinishRecordingOperation = { Commit = "Commit" } },
		}, modules = { Scope = loadPlugin("Exec/Scope"), Query = { Scripts = function(): any return studio.scripts end } } })
		Runner.Record = studio.Steps.Begin
	end
	studio.load()
	function studio.part(name: string): any
		return Scripts.new("Part", name, folder)
	end
	function studio.run(code: string, chunk: () -> (), seconds: number?): (boolean, any, string?)
		return Runner.Run(chunk, { deadline = Deadline.In(seconds or 5), code = code })
	end
	function studio.has(name: string): boolean
		return folder:FindFirstChild(name) ~= nil
	end
	-- Studio's own dragger or another plugin, which records what it does.
	function studio.person(name: string, change: (() -> ())?)
		local id = service:TryBeginRecording(name)
		assert(id, "the person couldn't record")
		if change then change() else studio.part(name) end
		service:FinishRecording(id, "Commit")
	end
	function studio.steps(expected: { string })
		local names = table.concat(service.names(), " | ")
		assert(names == table.concat(expected, " | "), `the undo steps are: {names}`)
		assert(not service:IsRecordingInProgress(), "a recording was left open")
	end
	-- As the editor tells of any change of an open script's text.
	function studio.typed(name: string, isCommandBar: boolean?)
		local document: any = {}
		function document.IsCommandBar() return isCommandBar == true end
		function document.GetScript() return { GetFullName = function() return name end } end
		typed.fire(document)
	end
	function studio.pass(seconds: number)
		later += seconds
	end
	studio.printed = {}
	function service.warned(text: string)
		table.insert(studio.printed, { text = text, isNoise = studio.Steps.IsUndoNoise(text) })
	end
	studio.person("Start")
	return studio
end

Spec["an edit is one named step however long it takes, and a read leaves none"] = function()
	local studio = open()
	studio.run("return tart.Count()", function() end)
	studio.run("-- Build a shelf\nlocal x", function()
		studio.part("A")
		task.wait()
		studio.part("B")
	end)
	studio.steps({ "Start", "Tart 2: Build a shelf" })
	studio.history:Undo()
	assert(not studio.has("A") and not studio.has("B"))
end

Spec["a run in a step still says that it returned more than its first value"] = function()
	local studio = open()
	local ok, value, note = studio.run("read", function(): ...any return nil, "no such item" end)
	assert(ok and value == nil and note == "first of 2 values; return a table for all", note)
end

Spec["a run that fails without waiting takes back its own changes and nothing before them"] = function()
	local studio = open()
	local old = studio.folder.Start
	-- Another plugin that never records.
	studio.part("Unrecorded")
	local ok, problem, note = studio.run("half", function()
		studio.part("Half")
		old.Name = "Renamed"
		error("broken")
	end)
	assert(not ok)
	expectContains(problem, "broken")
	expectContains(note, "rolled back")
	assert(not studio.has("Half") and studio.has("Start") and studio.has("Unrecorded"))
	studio.steps({ "Start", "Changes before Tart 1: half" })
	assert(not studio.history:GetCanRedo(), "the failed half can be redone")

	local _, _, nothing = studio.run("return nil + 1", function()
		error("read failed")
	end)
	assert(nothing == nil, nothing)
end

Spec["a failed run whose undo would lose something keeps everything, and says what"] = function()
	local cases: { { code: string?, says: string, change: (studio: any) -> () } } = {
		{ says = "it destroyed 3 instances", change = function(studio) studio.folder.Old:Destroy() end },
		{ says = "it destroyed 1 instance,", change = function(studio)
			local inner = studio.folder.Old.Inner.Innermost
			studio.folder.Old.Parent = nil
			inner:Destroy()
		end },
		{ code = "script.Source = x", says = "it set the Source of 1 script,", change = function(studio) studio.folder.Module.Source = "return 2" end },
		{ says = "it changed 1 instance the undo history skips", change = function(studio) studio.folder.Loose.Parent = nil end },
		{ code = "part.Archivable = false", says = "it changed 1 instance the undo history skips", change = function(studio) studio.folder.Old.Archivable = false end },
	}
	for _, case in cases do
		for _, isDeferred in { false, true } do
			local studio = open(isDeferred)
			local old = studio.part("Old")
			Scripts.new("Part", "Inner", old)
			Scripts.new("Part", "Innermost", old.Inner)
			Scripts.new("ModuleScript", "Module", studio.folder, "return 1")
			studio.part("Loose").Archivable = false
			task.wait()
			local _, _, note = studio.run(case.code or "rebuild", function()
				case.change(studio)
				local module = studio.folder.Module
				module.Parent = nil
				module.Parent = studio.folder
				studio.part("New")
				error("broken")
			end)
			expectContains(note, "still there")
			expectContains(note, case.says)
			assert(studio.has("New") and studio.has("Module") and #studio.printed == 0, "it was half undone")
		end
	end
end

Spec["a run that removes too much to hear of it all isn't rolled back"] = function()
	for says, remove in { ["it destroyed at least 200 instances"] = "Destroy", ["it may have destroyed some of over 200 instances"] = "Parent" } do
		local studio = open()
		studio.person("Many", function()
			for index = 1, 201 do
				studio.part(`Many{index}`)
			end
		end)
		local _, _, note = studio.run("clear", function()
			for _, part in studio.folder:GetChildren() do
				if remove == "Destroy" then part:Destroy() else part.Parent = nil end
			end
			error("broken")
		end)
		expectContains(note, says)
		assert(#studio.printed == 0)
	end
end

Spec["what a run made itself or only moved out doesn't stop its rollback"] = function()
	for _, isDeferred in { false, true } do
		local studio = open(isDeferred)
		local start = studio.folder.Start
		studio.part("Moved")
		task.wait()
		local _, _, note = studio.run("scratch", function()
			studio.part("Scratch"):Destroy()
			start.Parent = nil
			local moved = studio.folder.Moved
			moved.Parent = nil
			moved.Parent = studio.folder
			studio.part("New")
			error("broken")
		end)
		assert(note == "Its changes were rolled back.", note)
		assert(studio.has("Start") and studio.has("Moved") and not studio.has("New") and not studio.has("Scratch"))
		assert(#studio.printed == 0, studio.printed[1] and studio.printed[1].text)
	end
end

Spec["tart.Undo takes back script edits too, which the history doesn't hold, in the order things were done"] = function()
	local studio = open()
	local text = "old"
	local function edit(new: string, fails: boolean?): string?
		local before = text
		local _, _, note = studio.run(`script.Source to {new}`, function()
			studio.Steps.WillType()
			studio.typed("Shop")
			text = new
			studio.history.signals.ItemChanged.fire(studio.folder.Start, "Source")
			studio.Steps.Edited(studio.folder.Start, function(): boolean
				if text ~= new then return false end
				text = before
				return true
			end)
			if fails then error("broken") end
		end)
		task.wait()
		return note
	end
	edit("one")
	studio.run("part", function() studio.part("New") end)
	expectContains(edit("two", true) :: string, "tart.Undo() takes them back")
	assert(studio.Steps.OthersDid() == nil or not string.find(studio.Steps.OthersDid() :: string, "Shop"), "its edit counts as the person's typing")
	expectContains(studio.Steps.Undo(), "to two")
	assert(text == "one" and studio.has("New"), text)
	studio.Steps.Undo()
	assert(text == "one" and not studio.has("New"), text)
	-- A person's own step isn't in the way of a script.
	studio.person("Dragged")
	expectContains(studio.Steps.Undo(), "to one")
	assert(text == "old" and studio.has("Dragged"), text)
	expectContains(select(2, pcall(studio.Steps.Undo)) :: any, "isn't an agent's")

	edit("three")
	text = "typed since"
	expectContains(studio.Steps.Undo(), "changed since, so it wasn't put back")
	assert(text == "typed since")
end

Spec["tart.Undo of a run that made something and edited a script takes back both"] = function()
	local studio = open()
	local text = "new"
	studio.run("both", function()
		studio.part("New")
		studio.Steps.Edited(studio.folder.Start, function(): boolean
			text = "old"
			return true
		end)
	end)
	studio.Steps.Undo()
	assert(text == "old" and not studio.has("New"))
end

Spec["tart.Undo says what it couldn't bring back, and Studio's lines about it are noise only then"] = function()
	local studio = open()
	studio.run("rebuild", function()
		studio.folder.Start:Destroy()
		studio.part("New")
	end)
	task.wait()
	local said = studio.Steps.Undo()
	expectContains(said, "Tart 1: rebuild")
	expectContains(said, "destroyed 1 instance")
	assert(#studio.printed == 1 and studio.printed[1].isNoise)
	assert(not studio.Steps.IsUndoNoise("another line"))
	task.wait(0.2)
	assert(not studio.Steps.IsUndoNoise(studio.printed[1].text), "it goes on hiding what others print")
end

Spec["a run that takes back its own edit counts as one step to remember"] = function()
	local studio = open()
	studio.run("rebuild", function()
		studio.folder.Start:Destroy()
	end)
	for _ = 1, 6 do
		studio.run("try", function()
			studio.part("New")
			studio.Steps.Undo()
		end)
		task.wait()
	end
	expectContains(studio.Steps.Undo(), "destroyed 1 instance")
end

Spec["a run that waited keeps its changes, and says how to take them back"] = function()
	for _, ends in { "fails", "times out" } do
		local studio = open()
		local ok, _, note = studio.run("slow", function()
			studio.part("Half")
			task.wait(0.05)
			if ends == "times out" then task.wait(9) end
			error("broken")
		end, 0.2)
		assert(not ok and studio.has("Half"))
		expectContains(note, "tart.Undo()")
		studio.steps({ "Start", "Tart 1: slow" })
		assert(studio.Steps.Undo() == "Tart 1: slow" and not studio.has("Half"))
	end
end

Spec["while a run waits, the person can record what they do"] = function()
	local studio = open()
	task.delay(0.02, studio.person, "Person")
	studio.run("slow", function()
		studio.part("First")
		task.wait(0.05)
		studio.part("Second")
	end)
	-- Theirs takes in what the run did up to then: a step holds all changes since the last.
	studio.steps({ "Start", "Person", "Tart 1: slow" })
	studio.Steps.Undo()
	assert(studio.has("Person") and not studio.has("Second"))
	local ok, problem = pcall(studio.Steps.Undo)
	assert(not ok)
	expectContains(problem, '"Person"')
end

Spec["a run in the middle of a longer one has its own step, and takes back only its own"] = function()
	local studio = open()
	local slow = task.spawn(function()
		studio.run("slow", function()
			studio.part("First")
			task.wait(0.05)
			studio.part("Second")
		end)
	end)
	local _, _, note = studio.run("fails", function()
		studio.part("Failed")
		error("broken")
	end)
	expectContains(note, "rolled back")
	studio.run("quick", function()
		studio.part("Quick")
	end)
	while coroutine.status(slow) ~= "dead" do
		task.wait()
	end
	assert(studio.has("First") and studio.has("Second") and studio.has("Quick") and not studio.has("Failed"))
	studio.steps({ "Start", "Tart 1: slow", "Tart 3: quick", "Tart 1: slow" })
end

Spec["code inside a run is part of its step"] = function()
	local studio = open()
	studio.run("outer", function()
		studio.part("Outer")
		pcall(studio.run, "inner", function()
			studio.part("Inner")
			error("broken")
		end)
	end)
	studio.steps({ "Start", "Tart 1: outer" })
	assert(studio.has("Inner"))
end

Spec["a read keeps what the person can redo, and an edit then still gets its step"] = function()
	local studio = open()
	studio.person("Moved")
	studio.history:Undo()
	studio.run("read", function() end)
	task.wait(0.03)
	assert(select(2, studio.history:GetCanRedo()) == "Moved")
	local _, _, note = studio.run("edit", function()
		studio.part("A")
		error("broken")
	end)
	expectContains(note, "still there")
	task.wait(0.03)
	studio.steps({ "Start", "Tart 2: edit" })
end

Spec["code that records for itself is left alone, and so is a recording someone else has open"] = function()
	local studio = open()
	studio.run('game:GetService("ChangeHistoryService")', function()
		studio.person("Mine")
	end)
	studio.steps({ "Start", "Mine" })

	local id = studio.history:TryBeginRecording("Dragging")
	local _, _, note = studio.run("later", function()
		studio.part("B")
		error("broken")
	end)
	expectContains(note, "still there")
	assert(studio.history:IsRecordingInProgress(id) and studio.has("B"))
end

Spec["what a run registered to be put back is put back inside its step"] = function()
	local studio = open()
	local Scope = loadPlugin("Exec/Scope")
	studio.run("temporary", function()
		local part = studio.part("Temporary")
		Scope.OnEnd(function()
			part.Parent = nil
		end)
	end)
	studio.run("read", function() end)
	studio.steps({ "Start" })
end

Spec["a plugin that unloads mid-run still names what it did"] = function()
	local studio = open()
	task.spawn(studio.run, "slow", function()
		studio.part("A")
		task.wait(0.05)
	end)
	loadPlugin("Exec/Scope").CleanAll()
	studio.steps({ "Start", "Tart 1: slow" })
	task.wait(0.1)
	assert(#studio.warned == 0, studio.warned[1])
end

Spec["tart.Undo takes back an agent's last step from inside a run, and never the person's"] = function()
	local studio = open()
	studio.run("build", function()
		studio.part("A")
	end)
	local undone: string? = nil
	studio.run("return tart.Undo()", function()
		undone = studio.Steps.Undo()
	end)
	assert(undone == "Tart 1: build" and not studio.has("A"))
	studio.steps({ "Start" })
	local _, _, note = studio.run("again", function()
		studio.part("A")
		error("broken")
	end)
	expectContains(note, "rolled back")

	studio.person("Move")
	local ok, problem = studio.run("return tart.Undo()", studio.Steps.Undo)
	assert(not ok and studio.has("Move"))
	expectContains(problem, '"Move"')
	studio.steps({ "Start", "Move" })
end

Spec["tart.Undo takes back what an agent did before the plugin was reloaded"] = function()
	local studio = open()
	studio.run("build", function() studio.part("A") end)
	studio.load()
	assert(studio.Steps.Undo() == "Tart 1: build" and not studio.has("A"))
end

Spec["a change that is put back leaves nothing in the history"] = function()
	for _, meanwhile in { false, true } do
		local studio = open()
		local shop = studio.folder.Start
		local passing = studio.Steps.Passing("playtest scripts")
		shop.Tag = "Replaced"
		passing.Made()
		if meanwhile then studio.person("Person") end
		local put = passing.TakeBack(function(): string
			shop.Tag = "Original"
			return "done"
		end)
		assert(put == "done")
		if meanwhile then
			assert(#studio.history.names() == 4 and studio.has("Person") and shop.Tag == "Original")
		else
			studio.steps({ "Start" })
			assert(not studio.history:GetCanRedo() and shop.Tag ~= "Replaced")
		end
	end
end

Spec["what a call leaves running is one more step once it ends"] = function()
	local studio = open()
	local Scope = loadPlugin("Exec/Scope")
	studio.run("later", function()
		studio.part("Now")
		Scope.Task.delay(0.02, function()
			studio.part("Delayed")
			Scope.Task.wait(0.02)
			studio.part("Waited")
		end)
	end)
	task.wait(0.1)
	studio.steps({ "Start", "Tart 1: later", "Tart 1: later" })
end

Spec["what others did in the place is told from Tart's own work, even under Tart's later steps"] = function()
	local function fresh(): any
		local studio = open()
		studio.history:Undo()
		studio.Steps.Listen()
		studio.run("-- Build\nlocal x", function() studio.part("Mine") end)
		studio.run('game:GetService("ScriptEditorService")', function() studio.typed("Mine") end)
		studio.typed("CommandBar", true)
		-- What Studio changes by itself, which has no step of its own.
		studio.part("Loose")
		assert(studio.Steps.OthersDid() == nil, `it says {studio.Steps.OthersDid()}`)
		return studio
	end
	local moved = fresh()
	moved.person("Move Door")
	moved.run("-- Paint\nlocal x", function() moved.part("After") end)
	assert(moved.Steps.OthersDid() == 'the step "Move Door" in its undo history')

	-- However much it's called like one of Tart's.
	for _, name in { "Move Tart 3: Door", "Tart 9: Door", "Changes before Tart 9: Door" } do
		local alike = fresh()
		alike.person(name)
		assert(alike.Steps.OthersDid() == `the step "{name}" in its undo history`, name)
	end

	-- Studio's own is nobody's, and doesn't hide a person's under it.
	local opened = fresh()
	opened.person("AvatarSettings Initialization")
	assert(opened.Steps.OthersDid() == nil, "Studio's own step is taken for a person's")
	local hidden = fresh()
	hidden.person("Move Door")
	task.wait()
	task.wait()
	hidden.person("AvatarSettings Initialization")
	expectContains(hidden.Steps.OthersDid(), "Move Door")
	-- It comes soon after a place has opened. Later nobody watches what it would hide.
	local late = fresh()
	late.pass(61)
	task.wait(0.05)
	late.person("AvatarSettings Initialization")
	expectContains(late.Steps.OthersDid(), "AvatarSettings")

	local wrote = fresh()
	wrote.pass(2)
	wrote.run("return 1", function() wrote.typed("ServerScriptService.Shop") end)
	expectContains(wrote.Steps.OthersDid(), "ScriptService.Shop")

	-- A module that code requires may type too, but only one with the words for it.
	for _, isTyper in { false, true } do
		for _, isOver in { false, true } do
			local required = fresh()
			required.pass(2)
			required.scripts = { { Source = "return {}" }, { Source = if isTyper then 'game:GetService("ScriptEditorService")' else "return 1" } }
			required.run("require(game.ReplicatedStorage.Writer)()", function() if not isOver then required.typed("Shop") end end)
			if isOver then required.typed("Shop") end
			assert((required.Steps.OthersDid() == nil) == isTyper, `{if isTyper then "the module's" else "the person's"} typing is taken for the other's`)
		end
	end

	local before = open()
	before.Steps.Listen()
	expectContains(before.Steps.OthersDid(), "before Tart's plugin was loaded")
end

return Spec
