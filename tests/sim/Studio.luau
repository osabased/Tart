--!strict

-- Stands in for Studio windows on one machine: `lune run tests/sim/Studio <json>`. Each window runs the
-- plugin's real bridge, playtest and timeline code against a real Tart server, and a test DataModel
-- that ends dies without a goodbye, which is the hardest case for the server. test-studio-sim.mjs drives it.

local net = require("@lune/net")
local process = require("@lune/process")
local serde = require("@lune/serde")
local stdio = require("@lune/stdio")
local task = require("@lune/task")
local luau = require("@lune/luau")

local Conditions = require("./Conditions")
local DataModel = require("./DataModel")
local Attributes = require("./Attributes")
local PluginLinks = require("./PluginLinks")
local Snippets = require("./Snippets")
local World = require("./World")
local broken = require("./broken")

type Config = {
	root: string,
	port: string,
	token: string,
	-- False for a Studio that refuses its playtests a socket.
	windows: { { name: string, placeId: number } },
	-- How long a window goes on dialling a server that is gone, in seconds. It gives up at once without.
	patience: number?,
	-- See broken.luau.
	broken: { string }?,
}

local config: Config = serde.decode("json", process.args[1])
-- When Studio links a test's DataModels after it starts, as measured, but this much sooner.
local HURRY = 0.04
local LINKED_AT = {
	solo = { server = 0.35, clients = 2.4, each = 0 },
	multiplayer = { server = 6.4, clients = 16.1, each = 1 },
}
-- How long after that the plugin in it runs. Not measured, except that it isn't there yet.
local LOADS_AFTER = 0.05
-- What the plugin only waits out, a quarter as long: before it dials again, and after a timeline's last event. And how
-- long it gives a socket to open, longer, since many Studios here start at once.
local CONSTANTS: { [string]: { [string]: number } } = {
	Bridge = { BACKOFF_START = 0.25, BACKOFF_MAX = 0.75 },
	["Bridge/Transport/Link"] = { OPEN_SECONDS = 30 },
	["Timeline/Runtime"] = { TRAILING_SECONDS = 0.25 },
}
-- A game that builds has pauses between its batches, and quiet has to outlast those.
local NOTHING_BUILDS = table.clone(CONSTANTS)
NOTHING_BUILDS["Playtest/Ready"] = { QUIET_SECONDS = 0.05 }
local TOOLS = { "Peer", "Playtest", "RunTimeline", "TimelinePart" }

local socketCount = 0

local function say(event: { [string]: any })
	stdio.write(serde.encode("json", event) .. "\n")
end

type Life = { dead: boolean, lastOpen: number, edit: boolean, close: any, streams: { open: number }, explained: any, debugger: any, process: any, held: any }

local function transport(life: Life): (options: any) -> any
	return function(options: any): any
		assert(life.edit or not broken("no own sockets"), "Too many stream clients")
		local client = {
			Opened = DataModel.Event(),
			MessageReceived = DataModel.Event(),
			Error = DataModel.Event(),
			Closed = DataModel.Event(),
		}
		local socket: any = nil
		function client.Send(_: any, data: string)
			task.spawn(pcall, socket.send, socket, data)
		end
		socketCount += 1
		-- A DataModel's own address is used once; the window's is always the same.
		local own: string? = string.match(options.Url, "/playtest/.+$")
		local id = own or `/?socket={socketCount}`
		function client.Close(_: any)
			-- Lune never sends a close while a read is waiting, so the driver drops the connection instead.
			say({ event = "closed", socket = id })
		end
		life.close = client.Close
		task.spawn(function()
			local ok, opened = pcall((net :: any).socket, if own then options.Url else options.Url .. id)
			if not ok then
				if life.edit and os.clock() - life.lastOpen > (config.patience or 0) then
					-- The server under test is gone, and killing a tool shim leaves this process behind.
					process.exit(0)
				end
				client.Closed.Fire()
				return
			end
			socket = opened
			life.lastOpen = os.clock()
			client.Opened.Fire()
			while true do
				local message = socket:next()
				if message == nil then
					break
				end
				if not life.dead then
					if string.find(message, '"again":', 1, true) then say({ event = "asked again" }) end
					client.MessageReceived.Fire(message)
				end
			end
			if not life.dead then
				client.Closed.Fire()
			end
		end)
		return client
	end
end

local function compiler(environment: { [string]: any }): any
	local function compile(source: string, withContext: boolean?): (any, string?)
		local ok, run = pcall(function()
			return luau.load(`return function({if withContext then "ctx, tart" else "tart"}) {source}\nend`, { environment = environment } :: any)()
		end)
		return if ok then run else nil, if ok then nil else tostring(run)
	end
	return {
		Compile = compile,
		CompileCondition = compile,
		WatchedRequire = function(): (any, () -> string?)
			return nil, function() return nil end
		end,
	}
end

-- Sim only: answers from any DataModel, as slowly and as much as asked.
local function replyTool(number: number): any
	return {
		Definition = { name = "reply", description = "Sim only.", inputSchema = { type = "object" } },
		Run = function(arguments: any): any
			if arguments.wait then
				task.wait(arguments.wait)
			end
			return if arguments.bytes then string.rep("é", arguments.bytes // 2) else `player {number}`
		end,
	}
end

local function boot(window: any, role: string, test: any?, extraTools: { any }, links: any, number: number?): any
	local life: Life = { dead = false, edit = role == "edit", close = nil, lastOpen = os.clock(), streams = { open = 0 } }
	local world = World.new(window, role, test, number, life)
	-- What Snippets.Tools gives snippets, once it has been called.
	local forSnippets: { [string]: any } = { task = task }
	local kept: { [string]: any } = {}
	local studio = {
		EditModeActive = role == "edit",
		GetTestArgs = function(): any return test and test.args end,
		EndTest = function()
			(test :: any).endTest()
		end,
	}
	local services: { [string]: any } = table.clone(world.services)
	services.StudioTestService = if role == "edit" then window.testService else studio
	services.Players = { LocalPlayer = world.player, CharacterAutoLoads = true }
	local adding = if test then PluginLinks.signal() else nil
	-- What the errors in this DataModel were explained with.
	local explained: { [string]: string } = {}
	life.explained, life.debugger, life.process = explained, world.debugger, world.process
	services.PluginConnectionService = links
	services.CoreGui = Attributes({})
	services.PluginGuiService = {}
	for _, service in { services.CoreGui, services.PluginGuiService } do
		service.DescendantAdded, service.DescendantRemoving = PluginLinks.signal(), PluginLinks.signal()
	end
	services.TestService = if test then test.marks else Attributes({})
	local load: (path: string) -> any
	load = DataModel.new({
		root = config.root,
		name = window.name,
		placeId = window.placeId,
		isServer = role ~= "client",
		isClient = role ~= "server",
		openSocket = transport(life),
		streams = life.streams,
		services = services,
		adding = adding,
		globals = world.game.G,
		engine = { settings = Conditions.Settings(world.process) },
		constants = if window.builds then CONSTANTS else NOTHING_BUILDS,
		age = 5,
		overrides = {
			["Exec/Inject"] = compiler(forSnippets),
			["Env"] = { Proxy = { state = kept, Tool = function(name: string, inner: any): (boolean, string)
				local reached, result = load("Bridge").Invoke(name, inner, 120)
				return reached and not result.isError, if reached then result.content[1].text else tostring(result)
			end } },
			["Lib/Query"] = { Find = world.find },
			["Exec/Libs"] = {
				Preload = function() end,
				Answer = function(_: any, run: () -> any): any
					return run()
				end,
			},
			["Log/Buffer"] = { OWN = "[own]", written = 0, Since = function() return {}, 0 end, Explain = function(message: string, locals: string) explained[message] = locals end },
			["Exec/Host"] = { Explain = function(problem: string): string return problem end },
			-- The game's VM is this one, so a timeline's context needs no second copy.
			["Exec/GameVm"] = {
				Call = function(_: any, operation: string, request: any, ...: any): ...any
					if operation == "RunPart" then
						return load("Timeline/Part").Run(request)
					elseif operation == "Marks" then
						return load("Lib/Marks")[request](...)
					end
				end,
			},
		},
		warn = function(...: any)
			say({ event = "warn", window = window.name, role = role, text = tostring((...)) })
		end,
	})

	if adding then
		-- A game that builds its world in batches once it has started.
		task.spawn(function()
			window.building = (window.building or 0) + 1
			for _ = 1, (window.builds or 0) / 0.1 do
				for _ = 1, 50 do
					adding.fire()
				end
				task.wait(0.1)
			end
			window.building -= 1
		end)
	end

	local snippets: { any } = Snippets.Tools(window, role, life, load, world, forSnippets, kept)
	local Registry = load("Bridge/Registry")
	Registry.Collect = function()
		table.clear(Registry.definitions)
		for _, name in TOOLS do
			local tool = load(`Tools/{name}`)
			Registry.byName[tool.Definition.name] = tool
			table.insert(Registry.definitions, tool.Definition)
		end
		for _, extra in { extraTools, snippets } do
			for _, tool in extra do
				Registry.byName[tool.Definition.name] = tool
				table.insert(Registry.definitions, tool.Definition)
			end
		end
	end
	table.insert(extraTools, {
		Definition = { name = "logs", description = "Sim only.", inputSchema = { type = "object" } },
		Run = function(arguments: any): any
			for _, entry in arguments.entries do
				load("Log/Errors").Heard({ text = entry[2], severity = entry[1], time = os.time() - (entry[3] or 0) })
			end
			return { content = { { type = "text", text = arguments.says or "logged" } } }
		end,
	})
	local Bridge = load("Bridge")
	Bridge.Init({}, { GetPlaceGuid = function() return "machine-guid" end })
	return { life = life, load = load, Bridge = Bridge }
end

local function runTest(window: any, players: number, multiplayer: boolean, args: any): ()
	local members: { any } = {}
	window.members = members
	local linked: { any } = {}
	window.linked = linked
	local done = false
	local thread = coroutine.running()
	local test = World.test(window, players, multiplayer)
	-- Studio copies what the server puts on a service to its clients.
	test.args, test.marks = args, Attributes({})
	window.test = test
	-- `lost` is when its first and its last link go, in seconds.
	function test.finish(lost: { first: number, last: number }?)
		if done then
			return
		end
		done = true
		for _, member in members do
			member.life.dead = true
			if member.life.close then
				member.life.close()
			end
		end
		-- The links outlast the test, one longer than the other.
		for index, link in linked do
			link.toEdit.frozen, link.toEdit.mute = true, true
			local late = if #linked > 1 then (index - 1) / (#linked - 1) else 1
			local span = lost or PluginLinks.LOST_AFTER
			task.delay(span.first + (span.last - span.first) * late, link.lose)
		end
		if window.linked == linked then window.linked = {} end
		task.spawn(thread)
	end
	function test.endTest()
		task.defer(function() test.finish() end)
	end
	window.finish, window.endTest = test.finish, test.endTest

	local at = if multiplayer then LINKED_AT.multiplayer else LINKED_AT.solo
	local function spawnAt(delay: number, role: string, number: number?)
		task.delay(delay * HURRY, function()
			if done then
				return
			end
			local service, link = PluginLinks.Spawn(window.links)
			link.number = number
			table.insert(linked, link)
			task.wait(if role == "server" then window.serverLoads or LOADS_AFTER else LOADS_AFTER)
			if done then
				return
			end
			local member = boot(window, role, test, { replyTool(number or 0) }, service, number)
			table.insert(members, member)
			link.life = member.life
			member.life.held = function(isHeld: boolean)
				link.toEdit.frozen = isHeld
				link.toEdit.deliver()
			end
			member.load("Playtest/Attach").Start()
		end)
	end
	spawnAt(at.server, "server")
	for index = 1, players do
		-- Last player first, so the order they are linked in isn't their number.
		spawnAt(at.clients + at.each * (index - 1), "client", players - index + 1)
	end
	coroutine.yield()
end

for _, spec in config.windows do
	local window: any = { name = spec.name, placeId = spec.placeId, links = PluginLinks.Edit(), linked = {} }
	window.isFixture = string.find(spec.name, "^TartLiveFixture") ~= nil
	window.place = World.place(config.root, window.isFixture)
	window.testService = {
		EditModeActive = true,
		ExecutePlayModeAsync = function(self: any, args: any)
			self.EditModeActive = false
			runTest(window, 1, false, args)
			task.wait(0.05)
			self.EditModeActive = true
		end,
		-- Edit mode stays active through a multiplayer test, as it does in Studio.
		ExecuteMultiplayerTestAsync = function(_: any, players: number, args: any)
			if window.refuses then
				error("a test is already running")
			end
			runTest(window, players, true, args)
		end,
	}

	-- What a person at this window can do.
	local hands = {
		Definition = { name = "hands", description = "Sim only.", inputSchema = { type = "object" } },
		Run = function(arguments: any): any
			if arguments.press == "play" then
				task.spawn(window.testService.ExecutePlayModeAsync, window.testService)
			elseif arguments.press == "multiplayer" then
				task.spawn(window.testService.ExecuteMultiplayerTestAsync, window.testService, arguments.players)
			elseif arguments.press == "stop" then
				window.finish(arguments.lost)
				window.serverLoads = arguments.serverLoads
			elseif arguments.press == "build" then
				window.builds = arguments.seconds
			elseif arguments.press == "refuse" then
				window.refuses = true
			elseif arguments.press == "stall" then
				for _, link in window.linked do
					if link.number ~= arguments.player then continue end
					link.toEdit.frozen = true
					task.delay(arguments.seconds, function()
						link.toEdit.frozen = false
						link.toEdit.deliver()
					end)
				end
			elseif arguments.press == "freeze" or arguments.press == "leave" then
				for index, link in window.linked do
					if link.number == arguments.player then
						link.toEdit.frozen, link.life.dead = true, true
						if arguments.press == "leave" then
							table.remove(window.linked, index)
							link.lose()
						end
						break
					end
				end
			end
			if arguments.press == "throw" or arguments.press == "breakpoint" then
				for _, link in window.linked do
					if link.number ~= arguments.player then continue end
					local debugger = link.life.debugger
					local frames = { { ScriptPath = "ServerScriptService.Fixture.Main", Line = 1, Variables = { { Name = "hp", Value = "7", Type = "double" } } } }
					if arguments.press == "throw" then
						debugger.throw("boom", frames, false, function() end)
					else
						debugger.hit(frames, function() end)
					end
					return serde.encode("json", { isHeld = debugger.isHeld, stops = debugger.stops, locals = link.life.explained.boom })
				end
			elseif arguments.press == "conditions" then
				local process = window.process
				for _, link in window.linked do
					if arguments.player and link.number == arguments.player then process = link.life.process end
				end
				return serde.encode("json", { lag = process.InboundNetworkMinDelayMs + process.OutboundNetworkMinDelayMs, device = `{process.device} {process.turned[process.device] or "LandscapeLeft"}` })
			elseif arguments.press == "break mode" then
				return window.debugging.mode
			end
			if arguments.press == "count building" then
				return tostring(window.building)
			elseif arguments.press == "count links" then
				return tostring(#window.links:GetPluginConnectionsOfType("Test"))
			end
			return "done"
		end,
	}
	local edit = boot(window, "edit", nil, { hands, replyTool(0) }, window.links)
	edit.Bridge.Connect(config.port, config.token)
end

task.wait(120)
