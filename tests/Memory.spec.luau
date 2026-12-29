--!strict

local expectContains = require("./expectContains")
local loadPlugin = require("./loadPlugin")

local task = require("@lune/task")

local Spec = {}

local KB = 1024
local MB = 1024 * KB

local Memory = loadPlugin("Lib/Memory", { modules = { Failure = {} } })

local function leaf(name: string, size: number): any
	return { Name = name, Size = size }
end

local function branch(name: string, children: { any }): any
	return { Name = name, Size = 0, Children = children }
end

local function sizes(scripts: { [string]: number }): any
	local leaves = {}
	for path, bytes in scripts do
		table.insert(leaves, { Name = path, Size = bytes, Children = {} })
	end
	return branch("Root", { branch("ServerScriptService", { branch("Scripts", leaves) }) })
end

local function held(scripts: { [string]: { [string]: number } }): any
	local holders = {}
	for path, classes in scripts do
		local leaves = {}
		for class, count in classes do
			table.insert(leaves, leaf(class, count))
		end
		table.insert(holders, branch(path, leaves))
	end
	return { Name = "Root", Size = 532, Children = holders }
end

local function readings(...: any): { any }
	local made = {}
	for _, each in { ... } do
		table.insert(made, Memory.Join(sizes(each[1]), held(each[2] or {})))
	end
	return made
end

local function lines(text: string): { string }
	return string.split(text, "\n")
end

Spec["a script's size and what it holds are one row, with the growth of both"] = function()
	local text = Memory.Describe(readings(
		{ { ["S.Leaky"] = 2.1 * MB, ["S.Calm"] = 9 * MB }, { ["S.Leaky"] = { Part = 380, Folder = 4 }, ["S.Calm"] = { Folder = 2 } } },
		{ { ["S.Leaky"] = 2.6 * MB, ["S.Calm"] = 9 * MB }, { ["S.Leaky"] = { Part = 440, Folder = 4 }, ["S.Calm"] = { Folder = 2 } } },
		{ { ["S.Leaky"] = 3.2 * MB, ["S.Calm"] = 9 * MB }, { ["S.Leaky"] = { Part = 500, Folder = 4 }, ["S.Calm"] = { Folder = 2 } } }
	), 10)
	assert(text == "memory over 10s, by growth: 12.2 MB in scripts (+1.1 MB)\n"
		.. "  S.Leaky: 3.2 MB (+1.1 MB), holds 500 removed Part (+120), 4 Folder; steady", text)
end

Spec["a steady leak comes before a bigger load that happened once"] = function()
	local text = lines(Memory.Describe(readings(
		{ { ["S.Maps"] = 0, ["S.Late"] = 0, ["S.Leaky"] = 10 * KB } },
		{ { ["S.Maps"] = 6 * MB, ["S.Late"] = 0, ["S.Leaky"] = 40 * KB } },
		{ { ["S.Maps"] = 6 * MB, ["S.Late"] = 5 * MB, ["S.Leaky"] = 70 * KB } }
	), 5))
	assert(text[2] == "  S.Leaky: 70 KB (+60 KB); steady", text[2])
	assert(text[3] == "  S.Maps: 6.0 MB (+6.0 MB); only in the 1st half", text[3])
	assert(text[4] == "  S.Late: 5.0 MB (+5.0 MB); only in the 2nd half", text[4])
end

Spec["only leaks worth a megabyte a minute are given as steady, worst first"] = function()
	local growing = Memory.Steady(readings(
		{ { ["S.Maps"] = 0, ["S.Small"] = 0, ["S.Leaky"] = 0 }, { ["S.Holder"] = { Part = 0 } } },
		{ { ["S.Maps"] = 6 * MB, ["S.Small"] = 15 * KB, ["S.Leaky"] = 50 * KB }, { ["S.Holder"] = { Part = 200 } } },
		{ { ["S.Maps"] = 6 * MB, ["S.Small"] = 30 * KB, ["S.Leaky"] = 100 * KB }, { ["S.Holder"] = { Part = 400 } } }
	))
	assert(#growing == 2 and growing[1].weight > growing[2].weight, tostring(#growing))
	assert(growing[1].name == "S.Holder" and growing[1].amount == "holds 400 removed Part (+400)", growing[1].amount)
	assert(growing[2].name == "S.Leaky" and growing[2].amount == "100 KB (+100 KB)", growing[2].amount)
end

Spec["held instances that pile up are steady while garbage comes and goes"] = function()
	local text = Memory.Describe(readings(
		{ { ["S.Leaky"] = 100 * KB }, { ["S.Leaky"] = { Part = 0 } } },
		{ { ["S.Leaky"] = 300 * KB }, { ["S.Leaky"] = { Part = 10 } } },
		{ { ["S.Leaky"] = 90 * KB }, { ["S.Leaky"] = { Part = 20 } } }
	), 5)
	expectContains(text, "S.Leaky: 90 KB, holds 20 removed Part (+20); steady")
end

Spec["nothing that grew is one line, whatever is held"] = function()
	local before = { { ["S.Calm"] = 2 * MB }, { ["TextChatService.Chat"] = { BindableEvent = 15 }, ["Folder.Bridge"] = { Folder = 1 } } }
	local after = { { ["S.Calm"] = 2 * MB + 500 }, { ["TextChatService.Chat"] = { BindableEvent = 15 }, ["Folder.Bridge"] = { Folder = 2 } } }
	local text = Memory.Describe(readings(before, before, after), 2.5)
	assert(text == "memory over 2.5s: no script grew, 2.0 MB in scripts", text)
end

Spec["one reading ranks by size and leaves out crumbs"] = function()
	local text = Memory.Describe(readings(
		{ { ["S.Big"] = 3 * MB, ["S.Tiny"] = 900 }, { ["S.Tiny"] = { Folder = 1 }, ["(unknown)"] = { Part = 40, Folder = 9, Model = 5, Tool = 2 } } }
	), 0)
	assert(text == "memory now, by size: 3.0 MB in scripts\n  S.Big: 3.0 MB\n"
		.. "  (unknown): holds 40 removed Part, 9 Folder, 7 others", text)
end

Spec["at most five scripts, and how many more grew"] = function()
	local before, after = {}, {}
	for index = 1, 8 do
		before[`S.Script{index}`] = 0
		after[`S.Script{index}`] = index * MB
	end
	local grown = lines(Memory.Describe(readings({ before }, { before }, { after }), 5))
	assert(#grown == 7 and string.find(grown[2], "S.Script8:", 1, true), table.concat(grown, "\n"))
	assert(grown[7] == "  and 3 more", grown[7])
	assert(#lines(Memory.Describe(readings({ after }), 0)) == 6)
end

Spec["trees of another depth, and empty ones, are walked to their leaves"] = function()
	local deep = branch("Root", { branch("A", { branch("B", { branch("C", { leaf("S.Deep", 2 * MB) }) }) }), leaf("S.Flat", MB) })
	local text = Memory.Describe({ Memory.Join(deep, leaf("Root", 532)) }, 0)
	assert(text == "memory now, by size: 3.0 MB in scripts\n  S.Deep: 2.0 MB\n  S.Flat: 1.0 MB", text)
	assert(Memory.Describe({ Memory.Join(leaf("Root", 0), { Name = "Root" }) }, 0) == "memory now, by size: 0 B in scripts")
end

local function watching(service: any, waited: { number }): any
	return loadPlugin("Lib/Memory", {
		modules = {
			Failure = { Text = tostring },
			Scope = { Wait = function(seconds: number) table.insert(waited, seconds) end },
		},
		globals = { game = { GetService = function(): any return service end } },
	})
end

Spec["it reads three times over the seconds, and once for none"] = function()
	local reads, waited = 0, {}
	local Watching = watching({
		GetScriptMemoryAsync = function(): any
			reads += 1
			return sizes({ ["S.Leaky"] = reads * MB })
		end,
		GetUnparentedInstancesAsync = function(): any return held({}) end,
	}, waited)
	local text, failed = Watching.Watch(8)
	assert(not failed and reads == 3 and #waited == 2 and waited[1] + waited[2] == 8)
	expectContains(text, "S.Leaky: 3.0 MB (+2.0 MB); steady")
	Watching.Watch(0)
	assert(reads == 4 and #waited == 2)
end

Spec["a reading Studio refuses is a sentence"] = function()
	local text, failed = watching({ GetScriptMemoryAsync = function() error("not now", 0) end }, {}).Watch(0)
	assert(failed and text == "memory not read: not now", text)
end

local function profileScripts(isEdit: boolean, modules: { [string]: any }): any
	local given: { [string]: any } = { Session = {}, Bridge = {}, Env = {}, Marker = {}, Memory = {}, Profile = {}, Verdict = {} }
	for name, module in modules do
		given[name] = module
	end
	local game = { GetService = function(): any return { IsEdit = function(): boolean return isEdit end } end }
	return loadPlugin("Tools/ProfileScripts", { modules = given, globals = { game = game, DateTime = { now = function(): any return { UnixTimestampMillis = 1_000 } end } } })
end

Spec["profile_scripts hands memory to the live context and allows its seconds"] = function()
	local sent: any, allowed: number? = nil, nil
	local Tool = profileScripts(true, {
		Session = { IsRunning = function(): boolean return true end, Await = function() end },
		Bridge = { Invoke = function(_: string, arguments: any, timeout: number): (boolean, any)
			sent, allowed = arguments, timeout
			return true, { content = { { text = "memory" } } }
		end },
	})
	local reply = Tool.Run({ memory = 90, where = "client", player = 2, observe = { seconds = 5 } })
	assert(not reply.isError and sent.memory == 90 and sent.context == "client" and sent.player == 2)
	assert(allowed == 155, tostring(allowed))
	assert(Tool.Run({ memory = 121 }).isError and Tool.Run({ memory = -1 }).isError)
end

Spec["profile_scripts with stop ends the test that it started, and no other"] = function()
	local Live = profileScripts(false, { Profile = { LastBuffer = {}, Observe = function(): string return "measured" end } })
	for _, case in { { stop = true, isOpen = false }, { stop = false, isOpen = false }, { stop = true, isOpen = true } } do
		local isOpen, stops = case.isOpen, 0
		local Tool = profileScripts(true, {
			Session = {
				IsRunning = function(): boolean return isOpen end,
				Await = function() end,
				Launch = function(): any isOpen = true return { open = true, player = 1 } end,
				Stop = function(): nil isOpen = false stops += 1 return nil end,
			},
			Bridge = { Invoke = function(_: string, arguments: any): (boolean, any) return true, Live.Run(arguments) end },
		})
		local text = Tool.Run({ observe = {}, stop = case.stop }).content[1].text
		local shouldStop = case.stop and not case.isOpen
		assert(stops == (if shouldStop then 1 else 0), `{stops} stops`)
		assert((string.find(text, "still open", 1, true) ~= nil) == (not case.stop and not case.isOpen), text)
		assert((string.find(text, "can reopen it", 1, true) == nil) == shouldStop, text)
	end
end

Spec["profile_scripts with stop leaves a test that another started while it set up"] = function()
	local isOpen, stops = false, 0
	local Tool = profileScripts(true, {
		Profile = { Find = function(): any return nil end, Install = function(): (any, string?) isOpen = true return {}, nil end },
		Session = {
			IsRunning = function(): boolean return isOpen end,
			Await = function() end,
			Stop = function(): nil stops += 1 return nil end,
		},
		Bridge = { Invoke = function(): (boolean, any) return true, { content = { { text = "measured" } } } end },
	})
	assert(not Tool.Run({ observe = {}, stop = true, installLibMP = true }).isError)
	assert(stops == 0, "it ended a test that isn't its own")
end

Spec["profile_scripts with no options asks both sides, and says which one failed"] = function()
	for _, failing in { "none", "server", "client" } do
		local asked: { [string]: any } = {}
		local Tool = profileScripts(true, {
			Session = { IsRunning = function(): boolean return true end, Await = function(): (nil, number) return nil, 2 end },
			Verdict = { Describe = function(server: any, client: any): string return `{server.from} and {client.from}` end },
			Bridge = { Invoke = function(tool: string, arguments: any): (boolean, any)
				assert(tool == "peer" and arguments.action == "find lag")
				asked[arguments.context] = arguments
				task.wait(if arguments.context == "server" then 4 else 5)
				if arguments.context == failing then return false, "the socket is gone" end
				return true, { content = {}, structuredContent = { from = arguments.context } }
			end },
		})
		local startedAt = os.clock()
		local reply = Tool.Run({})
		assert(os.clock() - startedAt < 6, "one side waited for the other")
		assert(asked.server and asked.server.player == nil and asked.client.player == 2, "which players were asked")
		assert(asked.server.startsAt > 1_000 and asked.server.startsAt == asked.client.startsAt, "they start apart")
		local text = reply.content[1].text
		if failing == "none" then
			assert(text == "server and client" and not reply.isError, text)
		else
			assert(text == `couldn't measure the {failing}: the socket is gone` and reply.isError, text)
		end
	end
end

Spec["memory works alone and beside observe, and says when it failed"] = function()
	local Tool = profileScripts(false, {
		Memory = { Watch = function(seconds: number): (string, boolean) return `memory {seconds}`, seconds == 1 end },
		Profile = { LastBuffer = {}, Observe = function(): string return "observed" end },
	})
	local alone = Tool.Run({ memory = 0 })
	assert(alone.content[1].text == "memory 0" and not alone.isError, alone.content[1].text)
	assert(Tool.Run({ memory = 1 }).isError)
	expectContains(Tool.Run({ memory = 0, observe = {} }).content[1].text, "memory 0\n\nobserved\n\nThe last capture")
	assert(Tool.Run({ memory = 0, autoSections = { "S.Shop" } }).isError, "nothing would count the sections")
end

return Spec
