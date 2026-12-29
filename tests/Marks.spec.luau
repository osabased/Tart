--!strict

-- Counting and timing with breakpoints. The stand-in debugger copies what check-marks.luau measures: a
-- breakpoint keeps its condition, replaces an earlier one on its line, and slides off a line without code.

local expectContains = require("./expectContains")
local task = require("@lune/task")

local fakePlaytest = require("./fakePlaytest")
local loadPlugin = require("./loadPlugin")

local Spec = {}

local MarkLines = loadPlugin("Lib/MarkLines", { modules = { LuauScan = loadPlugin("Lib/LuauScan", { modules = { LuauLexer = require("./lexer") } }) } })

local SHOP = [[
local Shop = {}
local function price(item)
	local cost = item * 2
	return cost
end
function Shop.Sell(items)
	for _, item in items do
		price(item)
	end
	local done = true
	return done
end
Shop.Quick = function() return 1 end
return Shop
]]

Spec["a function is counted on its first line, and one that shares its line says why not"] = function()
	local price, sell, quick = table.unpack(MarkLines.Functions(SHOP))
	assert(price.name == "price" and price.line == 2 and price.at == 3)
	assert(sell.name == "Shop.Sell" and sell.at == 7)
	assert(quick.at == nil and quick.why == "it shares a line with other code")
end

Spec["a function that starts with a while loop isn't counted, since each pass would"] = function()
	local entry = MarkLines.Functions("local function run()\n\twhile true do\n\t\tstep()\n\tend\nend")[1]
	assert(entry.at == nil and entry.why == "it starts with a loop")
end

Spec["a line holding a whole function isn't marked, since that function's calls would count"] = function()
	local entry = MarkLines.Functions("local function f(list)\n\tsort(list, function(a) return a end)\nend")[1]
	assert(entry.at == nil and entry.why == "it shares a line with other code")
end

Spec["a range runs from its first line to the one after it"] = function()
	local range = MarkLines.Section(SHOP, 7, 9)
	assert(range.from == 7 and range.stop == 10 and range.returnsAt == nil)
end

Spec["a range that can't be timed says why"] = function()
	local cases = {
		{ 8, 8, "inside the loop on lines 7-9" },
		{ 7, 8, "inside the loop on line 7" },
		{ 14, 15, "nothing runs after it" },
	}
	for _, case in cases do
		local range, why = MarkLines.Section(SHOP, case[1], case[2])
		assert(range == nil, `lines {case[1]}-{case[2]} were accepted`)
		expectContains(why, case[3] :: string)
	end
end

Spec["a range that can return early says so"] = function()
	local range = MarkLines.Section("local function f(x)\n\tif x then\n\t\treturn\n\tend\n\tg()\n\th()\nend", 2, 5)
	assert(range.stop == 6 and range.returnsAt == 3)
end

-- `work` is a local function that's timed to its `return`, and `body` is what calls it.
local function inlined(body: string): any
	return MarkLines.Section(`local function work()\n\tgo()\n\treturn 1\nend\n{body}`, 2, 2)
end

Spec["a range that ends a local function also ends right after each call, for when Luau inlines it"] = function()
	local cases: { [string]: { number } } = {
		["work()\nnext()"] = { 6 },
		["local x: number = work()\nif x then\n\twork()\nend\nnext()"] = { 6, 9 },
		["while true do\n\twork()\n\tnext()\nend"] = { 7 },
		-- Some call has no line of its own after it, so a run could be timed to another one's.
		["work()\nnext()\nprint(work())"] = {},
		["work()\nnext(work)"] = {},
		["for _ = 1, 2 do\n\twork()\nend\nnext()"] = {},
		["work() next()"] = {},
		["return work()"] = {},
		["local x = 1 + work()\nnext()"] = {},
	}
	for body, lines in cases do
		local range = inlined(body)
		assert(range.inlines == "work")
		assert(table.concat(range.afterCalls, ",") == table.concat(lines, ","), `{body}: {table.concat(range.afterCalls, ",")}`)
	end
	assert(#MarkLines.Section(SHOP, 7, 9).afterCalls == 0)
end

type Break = { Line: number, Condition: string, ContinueExecution: boolean }

local function profile(arguments: any, play: (world: any, hit: (line: number) -> ()) -> (), source: string?, options: { isWatched: boolean?, slides: { [number]: number }?, isClient: boolean?, folder: string?, refuses: number?, unverified: number?, theirs: number? }?, cancelAfter: number?): (string, any, { [number]: boolean })
	local given: any = options or {}
	local slides: { [number]: number } = given.slides or {}
	local ever: { [number]: boolean } = {}
	local set: { [number]: Break } = {}
	local most = 0
	if given.theirs then set[given.theirs] = { Line = given.theirs, Condition = "true", ContinueExecution = false } end
	local world: any
	local requested: ((player: any, json: string) -> ())? = nil
	world = fakePlaytest({
		isServer = not given.isClient,
		pluginServices = {
			ScriptDebuggerService = {
				AddBreakpoint = function(_: any, _: any, wanted: Break): any
					if wanted.Line == given.refuses then error("no such line") end
					local line = slides[wanted.Line] or wanted.Line
					set[line] = wanted
					ever[line] = true
					local count = 0
					for _ in set do
						count += 1
					end
					most = math.max(most, count)
					return { Verified = line ~= given.unverified, Line = line }
				end,
				RemoveBreakpoint = function(_: any, _: any, line: number): boolean
					local was = set[line] ~= nil
					set[line] = nil
					return was
				end,
			},
			ScriptProfilerService = {
				ServerStart = function() end,
				ServerStop = function() end,
				ClientStart = function() end,
				ClientStop = function() end,
				ServerRequestData = function()
					task.defer(requested :: any, nil, [[{"Version":2,"SessionStartTime":0,"SessionEndTime":100,
						"Categories":[{"Name":"Heartbeat","NodeId":1}],
						"Nodes":[{"TotalDuration":6000,"FunctionIds":[1],"NodeIds":[2]},{"TotalDuration":6000}],
						"Functions":[{"Source":"Shop","Name":"price","Line":2,"TotalDuration":6000}]}]])
				end,
				OnNewData = {
					Connect = function(_: any, listen: any): any
						requested = listen
						return { Disconnect = function() end }
					end,
				},
			},
		},
	})
	local shop = world.module("Shop", source or SHOP, if given.folder then world.module(given.folder, "") else nil)
	if given.isWatched then world.inGame("_G.__TART_Invokes = { calls = {}, total = 0, covered = {}, unseen = {} }") end
	task.delay(0.1, play, world, function(line: number)
		local breakpoint = set[line]
		assert(breakpoint and breakpoint.ContinueExecution, `nothing is set on line {line}`)
		assert(not world.inGame(`return {breakpoint.Condition}`), "a true condition would stop the game")
	end)
	arguments.observe = { seconds = if cancelAfter then 30 else 0.4 }
	local Deadline = world.plugin("Exec/Deadline")
	local deadline = Deadline.In(nil)
	if cancelAfter then task.delay(cancelAfter, Deadline.Cancel, deadline) end
	local reply = world.tool("ProfileScripts", arguments, deadline)
	assert(most > 0, `no breakpoint was set: {reply.content[1].text}`)
	assert(next(set) == nil, "breakpoints were left in the game")
	assert(shop.Source == (source or SHOP), "the script was changed")
	assert(world.inGame("return _G.__TART_Mark == nil"), "the hook was left in the game")
	return reply.content[1].text, reply, ever
end

Spec["a cancelled profile ends early, and its breakpoints go"] = function()
	local startedAt = os.clock()
	local body = profile({ autoSections = { "ServerScriptService.Shop" }, targets = { { label = "never", setup = "return print" } } }, function() end, nil, nil, 0.2)
	expectContains(body, "never and what follows didn't run")
	assert(os.clock() - startedAt < 5)
end

Spec["a plugin unloaded mid-profile takes its breakpoints with it"] = function()
	local world: any, set: { [number]: any } = nil, {}
	world = fakePlaytest({ pluginServices = { ScriptDebuggerService = {
		AddBreakpoint = function(_: any, _: any, wanted: Break): any
			set[wanted.Line] = wanted
			return { Verified = true, Line = wanted.Line }
		end,
		RemoveBreakpoint = function(_: any, _: any, line: number)
			set[line] = nil
		end,
	} } })
	world.module("Shop", SHOP)
	local caller = task.spawn(world.tool, "ProfileScripts", { observe = { seconds = 30 }, autoSections = { "ServerScriptService.Shop" } })
	while next(set) == nil do
		task.wait()
	end
	task.cancel(caller)
	world.plugin("Exec/Scope").CleanAll()
	assert(next(set) == nil, "breakpoints were left in the game")
end

Spec["the reply names the VM that can reopen the capture"] = function()
	local world = fakePlaytest()
	world.plugin("Lib/Profile").LastBuffer = buffer.create(1)
	local said = world.tool("ProfileScripts", { observe = { seconds = 0.1 } }).content[1].text
	local vm = string.match(said, 'run_luau with vm = "(%w+)"')
	local reply = world.tool("RunLuau", { code = "return tart.Profile.LastBuffer ~= nil", vm = vm })
	expectContains(reply.content[1].text, "returned: true")
end

Spec["autoSections joins counted calls with sampled time and names what never ran"] = function()
	local body = profile({ autoSections = { "ServerScriptService.Shop" } }, function(_, hit)
		for _ = 1, 3 do
			hit(3)
		end
	end)
	expectContains(body, "3  6.0  6.0  2.000  price:2")
	expectContains(body, "never called: Shop.Sell:6")
	expectContains(body, "no sample caught them: (anonymous):13")
end

Spec["a line that watches RemoteFunction calls is left alone, and the rest is still counted"] = function()
	local source = "local remote = script.Remote\nremote.OnServerInvoke = function(player, item)\n\tlocal cost = item.cost\n\treturn cost\nend\n"
		.. "local function sell()\n\tremote:Destroy()\nend\nsell()\n"
	for _, isWatched in { true, false } do
		local body, _, set = profile({ autoSections = { "ServerScriptService.Shop" } }, function() end, source, { isWatched = isWatched })
		assert((set[3] == nil) == isWatched and set[7] ~= nil, `watched {isWatched}: line 3 was {if set[3] then "set" else "left"}`)
		assert((string.find(body, "Remotes.Report has it", 1, true) ~= nil) == isWatched, body)
	end
end

Spec["sections are timed, and a run that never reaches the end is counted apart"] = function()
	local section = { script = "ServerScriptService.Shop", fromLine = 7, toLine = 9, label = "loop" }
	local body = profile({ sections = { section } }, function(_, hit)
		hit(7)
		hit(10)
		hit(7)
	end)
	expectContains(body, "loop: 1 runs, total ")
	expectContains(body, "1 more yielded or errored before the end")
end

Spec["a local function's range that never ends, or that no sample caught, may have been inlined"] = function()
	local source = "local function work()\n\tgo()\n\treturn 1\nend\nprint(work())"
	local body = profile({ autoSections = { "ServerScriptService.Shop" }, sections = { { script = "ServerScriptService.Shop", fromLine = 2, toLine = 2, label = "w" } } }, function(_, hit)
		hit(2)
	end, source)
	expectContains(body, "w: never ran to its end; 1 more yielded or errored before the end, untimed, or Luau inlined work into its caller")
	expectContains(body, "work:1 *")
end

Spec["a script that isn't there is an error before anything is set"] = function()
	local world = fakePlaytest()
	local reply = world.tool("ProfileScripts", { observe = {}, autoSections = { "ServerScriptService.Nope" } })
	assert(reply.isError)
	expectContains(reply.content[1].text, 'no instance at "ServerScriptService.Nope"')
end

local SHOP_PATH = "ServerScriptService.Shop"

Spec["a mark that slides within its function counts there, and one that slides past it isn't counted"] = function()
	local body = profile({ autoSections = { SHOP_PATH } }, function(_, hit)
		hit(4)
		hit(4)
	end, nil, { slides = { [3] = 4 } })
	expectContains(body, "  2  6.0  6.0  3.000  price:2")
	body = profile({ autoSections = { SHOP_PATH } }, function() end, nil, { slides = { [3] = 6 } })
	expectContains(body, "? (line 3 has no code a breakpoint can sit on)")
end

Spec["a mark that slides onto another gives that one its line back"] = function()
	local section = { script = SHOP_PATH, fromLine = 3, toLine = 3, label = "cost" }
	local body = profile({ autoSections = { SHOP_PATH }, sections = { section } }, function(_, hit)
		hit(7)
	end, nil, { slides = { [3] = 7 } })
	expectContains(body, "cost: not timed, line 3 has no code")
	expectContains(body, "  1  0.0  0.0  -  Shop.Sell:6")
end

Spec["on a client, a script under StarterPlayerScripts is marked in the player's own copy"] = function()
	local path = "game.StarterPlayer.StarterPlayerScripts.Ui.Shop"
	local body = profile({ autoSections = { path } }, function(_, hit)
		hit(3)
	end, nil, { isClient = true, folder = "Ui" })
	assert(string.find(body, "\n  1  [^\n]+  price:2"), body)
end

Spec["times add up by run and by frame, and each reading starts from nothing"] = function()
	local now, beat = 0, nil :: any
	local G: any = {}
	local marks = loadPlugin("Lib/Marks", { globals = {
		_G = G,
		os = { clock = function(): number
			return now
		end },
		game = { GetService = function(): any
			return { Heartbeat = { Connect = function(_: any, listen: any): any
				beat = listen
				return { Disconnect = function()
					beat = nil
				end }
			end } }
		end },
	} })
	local function run(ms: number)
		G.__TART_Mark(marks.Start(1))
		now += ms / 1000
		G.__TART_Mark(marks.Stop(1))
	end
	marks.Open(1)
	run(1)
	run(3)
	beat()
	run(2)
	G.__TART_Mark(marks.Start(1))
	beat()
	G.__TART_Mark(marks.Stop(1))
	local tally = marks.Take()[1]
	local function near(value: number, wanted: number)
		assert(math.abs(value - wanted) < 1e-6, `{value} isn't {wanted}`)
	end
	near(tally.total, 6)
	near(tally.max, 3)
	near(tally.worstFrame, 4)
	assert(tally.count == 3 and tally.unfinished == 1)
	local after = marks.Take()[1]
	assert(after.count == 0 and after.total == 0 and after.unfinished == 0)
	marks.Close()
	assert(G.__TART_Mark == nil and beat == nil)
end

Spec["a breakpoint of the user's that a mark replaced is named, and only then"] = function()
	local body = profile({ autoSections = { SHOP_PATH } }, function() end, nil, { theirs = 7 })
	expectContains(body, "The user's breakpoint(s) at Shop:7 are gone")
	body = profile({ autoSections = { SHOP_PATH } }, function() end)
	assert(not string.find(body, "are gone", 1, true), body)
	body = profile({ autoSections = { SHOP_PATH } }, function() end, nil, { slides = { [3] = 4 } })
	expectContains(body, "any the user had at Shop:4")
end

Spec["a mark Studio couldn't verify isn't left behind"] = function()
	local body = profile({ autoSections = { SHOP_PATH } }, function() end, nil, { unverified = 7 })
	expectContains(body, "no sample caught them: Shop.Sell:6")
end

Spec["a breakpoint Studio refuses with an error takes the others back and says why"] = function()
	local body, reply = profile({ autoSections = { SHOP_PATH } }, function() end, nil, { refuses = 7 })
	assert(reply.isError)
	expectContains(body, "couldn't set breakpoints: ")
	expectContains(body, "no such line")
end

Spec["a run that returned early is named by the line that can"] = function()
	local source = "local function f(x)\n\tif x then\n\t\treturn\n\tend\n\tg()\n\th()\nend"
	local section = { script = SHOP_PATH, fromLine = 2, toLine = 5, label = "early" }
	local body = profile({ sections = { section } }, function(_, hit)
		hit(2)
	end, source)
	expectContains(body, "1 more returned (line 3 can) or errored before the end")
end

return Spec
