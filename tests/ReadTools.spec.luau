--!strict

local Roblox: any = require("@lune/roblox")
local serde = require("@lune/serde")
local Serialize = require("../src/plugin/Exec/Serialize")
local loadPlugin = require("./loadPlugin")

local Lint = loadPlugin("Lib/Lint", { modules = { LuauScan = loadPlugin("Lib/LuauScan", { modules = { LuauLexer = loadPlugin("Lib/LuauLexer") } }) } })

local Instance = Roblox.Instance

-- Lune has no selectors; the one the tools use names a class, which Studio matches the way IsA does.
Roblox.implementMethod("Instance", "QueryDescendants", function(self: any, selector: string): { any }
	local found: { any } = {}
	for _, descendant in self:GetDescendants() do
		if descendant:IsA(selector) then table.insert(found, descendant) end
	end
	return found
end)

-- What was typed in the editor and isn't in the script yet, by script, and which the tools asked for.
local typed: { [any]: string }, asked: { string } = {}, {}
Roblox.implementMethod("ScriptEditorService", "GetEditorSource", function(_: any, script: any): string
	table.insert(asked, script.Name)
	return typed[script] or script.Source
end)

local Spec = {}

local function textOf(reply: any): string
	return reply.content[1].text
end

local function expect(actual: string, expected: string)
	assert(actual == expected, `expected:\n{expected}\ngot:\n{actual}`)
end

local function make(className: string, name: string, parent: any?): any
	local instance: any = Instance.new(className)
	instance.Name = name
	instance.Parent = parent
	return instance
end

-- A place next to a service of Studio's own, whose contents no read should reach.
local function makePlace(): { game: any, shop: any }
	local place: any = Instance.new("DataModel")
	local scripts: any = place:GetService("ServerScriptService")
	local coreGui: any = place:GetService("CoreGui")
	make("Script", "StudioInternals", coreGui).Source = "local price = 1"
	local shop: any = make("Script", "Shop", scripts)
	return { game = place, shop = shop }
end

local function loadTool(name: string, place: any, modules: { [string]: any }?): any
	local stubs: { [string]: any } = modules or {}
	stubs.Bridge = stubs.Bridge or {}
	stubs.Path = {
		Names = function(instance: any): any return string.split(instance:GetFullName(), ".") end,
		Resolve = function(path: string): any
			return place.game:FindFirstChild(path, true)
		end,
	}
	stubs.Serialize = Serialize
	stubs.Query = loadPlugin("Lib/Query", { globals = { game = place.game, typeof = Roblox.typeof or typeof } })
	return loadPlugin(`Tools/{name}`, { modules = stubs, globals = { game = place.game } })
end

local Fold = loadPlugin("Log/Fold", { modules = { Buffer = {} } })
local Fnv = loadPlugin("Lib/Fnv")

local function readLogs(entries: { any }, arguments: any?): string
	local tool = loadPlugin("Tools/GetLogs", {
		modules = {
			Fold = Fold,
			Buffer = {
				id = "log",
				Since = function(): ({ any }, number)
					return entries, 0
				end,
			},
		},
	})
	return textOf(tool.Run(arguments or {}))
end

local function entry(time: number, severity: string, text: string): any
	return { time = time, severity = severity, text = text, cursor = 0 }
end

local NOON = 43_200 -- os.date follows this machine's zone, so times are matched and not spelled out

Spec["get_logs shows a time once per second and a level only when it isn't a print"] = function()
	local text: string = readLogs({ entry(NOON, "print", "loading"), entry(NOON, "warn", "slow"), entry(NOON + 1, "print", "ready") })
	assert(string.match(text, "^%d%d:%d%d:%d%d loading\n%[warn%] slow\n%d%d:%d%d:%d%d ready$"), text)
end

-- The tool on a log that Studio fills, and what logs one more line.
local function openLog(history: { any }): (any, (text: string, messageType: number?) -> ())
	local heard: any
	local Buffer = loadPlugin("Log/Buffer", { globals = {
		Enum = { MessageType = { MessageOutput = 1, MessageInfo = 2, MessageWarning = 3, MessageError = 4 } },
		os = { time = function(): number return NOON end },
		game = { GetService = function(): any
			return { GetLogHistory = function(): any return history end, MessageOut = { Connect = function(_: any, listener: any) heard = listener end } }
		end },
	} })
	Buffer.Start()
	return loadPlugin("Tools/GetLogs", { modules = { Buffer = Buffer, Fold = Fold } }), function(text: string, messageType: number?)
		heard(text, messageType or 1)
	end
end

Spec["get_logs with onlyNew shows what came after the read before, and all of a log that began anew"] = function()
	local tool, log = openLog({})
	log("old")
	log("boom", 4)
	for _, line in { "Stack Begin", "Script 'Shop', Line 3", "Stack End" } do
		log(line, 2)
	end
	local first: any = tool.Run({ onlyNew = true })
	assert(string.find(textOf(first), "old\n[error] boom\n  at Shop:3", 1, true), textOf(first))
	for index = 1, 3 do
		log(`new {index}`)
	end
	local second: any = tool.Run({ onlyNew = true, count = 2, _readTo = first.readTo })
	assert(string.find(textOf(second), "^%-%- the last 2 of 3 new lines\n%d%d:%d%d:%d%d new 2\nnew 3$"), textOf(second))
	expect(textOf(tool.Run({ onlyNew = true, _readTo = second.readTo })), "no log lines matched since your last get_logs")
	assert(string.find(textOf(tool.Run({ _readTo = second.readTo })), "old", 1, true), "a plain read left something out")

	-- The read before ended within the error's stack.
	local id: string = next(first.readTo)
	local text: string = textOf(tool.Run({ onlyNew = true, _readTo = { [id] = 3 } }))
	assert(string.find(text, "^%d%d:%d%d:%d%d %[error%] boom\n  at Shop:3\nnew 1"), text)

	local restarted, logThere = openLog({})
	logThere("a new playtest")
	assert(string.find(textOf(restarted.Run({ onlyNew = true, _readTo = second.readTo })), "a new playtest", 1, true), "it took another log's mark")

	for index = 1, 600 do
		log(`flood {index}`)
	end
	text = textOf(tool.Run({ onlyNew = true, count = 1, _readTo = second.readTo }))
	assert(string.find(text, "^%-%- the last 1 of 500 new lines, 100 older no longer held\n"), text)
	assert(tool.Run({ match = "%", onlyNew = true }).readTo == nil, "a call that failed counts as a read")
end

Spec["get_logs says how many older lines Studio logged that are gone"] = function()
	local history: { any } = {}
	for index = 1, 512 do
		history[index] = { message = `line {index}`, messageType = 1, timestamp = NOON }
	end
	local tool = openLog(history)
	local text: string = textOf(tool.Run({ count = 1, raw = true }))
	assert(string.find(text, "^%-%- the last 1 of 500 lines, 12 older no longer held\n.*line 512$"), text)
	text = textOf(tool.Run({ match = "^line 12$" }))
	assert(text == "no log lines matched; 12 older lines are no longer held", text)
end

Spec["get_logs folds an error's stack into one line, and raw keeps it whole"] = function()
	local entries = {
		entry(NOON, "error", "ServerScriptService.Shop:12: boom"),
		entry(NOON, "info", "Stack Begin"),
		entry(NOON, "info", "Script 'ServerScriptService.Shop', Line 12 - function buy"),
		entry(NOON, "info", "Script 'ServerScriptService.Main', Line 4"),
		entry(NOON, "info", "Stack End"),
	}
	local text: string = readLogs(entries)
	assert(string.find(text, "\n  at ServerScriptService.Shop:12 buy < ServerScriptService.Main:4", 1, true), text)
	assert(not string.find(text, "Stack", 1, true), text)
	assert(string.find(readLogs(entries, { raw = true }), "[info] Stack Begin", 1, true))
end

Spec["get_logs shows an error's variables once, under its stack"] = function()
	local function boom(time: number): any return entry(time, "error", "Shop:12: boom") end
	local first, second = boom(NOON), boom(NOON + 1)
	second.locals = "locals: hp = 7"
	local text: string = readLogs({ first, entry(NOON, "info", "Stack Begin"), entry(NOON, "info", "Script 'Shop', Line 12"), entry(NOON, "info", "Stack End"), second, boom(NOON + 2) })
	assert(string.find(text, "boom\n%d%d:%d%d:%d%d #2$") == nil and select(2, string.gsub(text, "locals", "")) == 1, text)
	assert(string.find(text, "boom\n  locals: hp = 7\n", 1, true), text)
	assert(string.find(readLogs({ second }, { raw = true }), "boom\n  locals: hp = 7", 1, true))
	assert(string.find(readLogs({ entry(NOON, "print", "  locals: fake") }), "[print]", 1, true))
end

Spec["get_tree lists the place's services, joins twins, and marks what depth cut off"] = function()
	local place = makePlace()
	local rig = make("Model", "Rig", place.shop)
	for _ = 1, 3 do
		make("Part", "Part", place.shop)
	end
	make("Part", "Head", rig)
	make("Part", "Torso", rig)
	place.game.Name = "Game"
	local text: string = textOf(loadTool("GetTree", place).Run({ depth = 2 }))
	expect(text, "Game (DataModel)\n  ServerScriptService\n    Shop (Script) +6")
	text = textOf(loadTool("GetTree", place).Run({ root = "Shop", depth = 1 }))
	expect(text, "Shop (Script)\n  Rig (Model) +2\n  Part x3")
end

local counts: number = 0
local function fake(name: string, className: string, children: { any }): any
	local function add(found: { any }): { any }
		for _, child in children do
			table.insert(found, child)
			child.add(found)
		end
		return found
	end
	return {
		Name = name,
		ClassName = className,
		add = add,
		GetChildren = function(): { any } return children end,
		GetDescendants = function(): { any }
			counts += 1
			return add({})
		end,
	}
end

Spec["get_tree counts a folder of plain parts once, not part by part"] = function()
	counts = 0
	local parts: { any } = {}
	for index = 1, 500 do
		parts[index] = fake(`Tile{index}`, "Part", {})
	end
	local floor = fake("Floor", "Folder", parts)
	local place = { game = { FindFirstChild = function(): any return floor end } }
	expect(
		textOf(loadTool("GetTree", place).Run({ root = "Floor" })),
		"Floor (Folder)\n  500 x Part: Tile1, Tile2, Tile3, Tile4, Tile5, +495 more names"
	)
	assert(counts == 1, `counted {counts} times`)
end

Spec["get_tree counts what is past maxNodes once for each root, not node by node"] = function()
	counts = 0
	local children: { any } = {}
	for index = 1, 8 do
		children[index] = fake(`Room{index}`, "Model", { fake("Door", "Part", {}), fake("Door", "Part", {}), fake("Lamp", "Part", {}) })
	end
	for index = 1, 12 do
		table.insert(children, fake(`Spot{index}`, "Decal", { fake("Mark", "Folder", {}) }))
	end
	local world = fake("World", "Folder", children)
	local place = { game = { FindFirstChild = function(): any return world end } }
	expect(
		textOf(loadTool("GetTree", place).Run({ roots = { "World", "World" }, maxNodes = 5 })),
		"World (Folder)\n  Room1 (Model)\n    Door (Part) x2\n    Lamp (Part)\n  Room2 (Model)\n\n-- World not listed\n\n"
			.. "-- 108 more instances past maxNodes 5; raise it or narrow the root"
	)
	assert(counts == 2, `counted {counts} times`)
end

Spec["search_scripts reads the place's own scripts and clips a minified line around the match"] = function()
	local place = makePlace()
	place.shop.Source = `\tlocal price = 5\nreturn \{{string.rep("x,", 400)}price,{string.rep("y,", 400)}}`
	local text: string = textOf(loadTool("SearchScripts", place).Run({ pattern = "price", contextLines = 0 }))
	local lines: { string } = string.split(text, "\n")
	assert(#lines == 3, text)
	expect(lines[2], "1: local price = 5")
	assert(#lines[3] < 300 and string.find(lines[3], "x,price,y", 1, true), lines[3])
end

-- Three small scripts, and a library that alone is more than anyone reads.
local function makeShops(): any
	local place = makePlace()
	place.shop.Source = "local Shop = {}\nfunction Shop.sell(fish)\n\treturn 1\nend\nreturn Shop\n"
	local folder = make("Folder", "Shared", place.game:GetService("ReplicatedStorage"))
	make("ModuleScript", "Pricing", folder).Source = "return { ten = '10%' }"
	make("ModuleScript", "Fish", folder).Source = "return { 'Cod' }"
	make("ModuleScript", "Library", folder).Source = string.rep("local x = 1 -- Cod\n", 1000)
	return place
end

Spec["search_scripts gives the few small scripts that match whole, and of more only the lines and the sizes"] = function()
	local place = makeShops()
	local function search(arguments: any): string return textOf(loadTool("SearchScripts", place).Run(arguments)) end
	expect(search({ query = "Shop%.sell" }), "=== ServerScriptService.Shop (Script, 67 characters)\nlocal Shop = {}\nfunction Shop.sell(fish)\n\treturn 1\nend\nreturn Shop")
	expect(search({ pattern = "Shop%.sell", contextLines = 0 }), "ServerScriptService.Shop (Script, 67 characters)\n2: function Shop.sell(fish)")
	expect(
		search({ query = "Cod", maxResults = 2 }),
		"ReplicatedStorage.Shared.Fish (ModuleScript, 16 characters)\n1: return { 'Cod' }\nReplicatedStorage.Shared.Library (ModuleScript, 19000 characters)\n1: local x = 1 -- Cod\n-- 2 of 1001 lines; narrow the query or the root"
	)
	local text: string = search({ query = "Cod" })
	assert(string.find(text, "=== ReplicatedStorage.Shared.Fish (ModuleScript, 16 characters)\nreturn { 'Cod' }\nReplicatedStorage.Shared.Library (ModuleScript, 19000 characters)\n1: local x = 1 -- Cod\n", 1, true), "a large script cut the small one")
	for index = 1, 4 do
		make("ModuleScript", `Long{index}`, place.game:FindFirstChild("Shared", true)).Source = string.rep("-- line\n", 100) .. "return 'Bass'"
	end
	assert(not string.find(search({ query = "Bass" }), "===", 1, true), "four scripts of 813 characters are more than a few small ones")
end

Spec["search_scripts reads what the editor holds, and of the scripts it names only those"] = function()
	local place = makeShops()
	typed[place.game:FindFirstChild("Fish", true)] = "return 'typed'"
	table.clear(asked)
	local text: string = textOf(loadTool("SearchScripts", place).Run({ scripts = { "Fish" } }))
	expect(text, "=== ReplicatedStorage.Shared.Fish (ModuleScript, 14 characters)\nreturn 'typed'")
	expect(table.concat(asked, " "), "Fish")
end

Spec["search_scripts reads the lines asked for of each script it names, numbered"] = function()
	local place = makeShops()
	local function search(scripts: { string }, more: any?): string
		local arguments: any = more or {}
		arguments.scripts = scripts
		return textOf(loadTool("SearchScripts", place).Run(arguments))
	end
	local shop, fish = "=== ServerScriptService.Shop (Script, 67 characters)", "=== ReplicatedStorage.Shared.Fish (ModuleScript, 16 characters)"
	expect(search({ "ServerScriptService.Shop:2-4" }), `{shop}, lines 2-4 of 5\n2: function Shop.sell(fish)\n3: \treturn 1\n4: end`)
	expect(
		search({ "Shop:1", "Fish:1", "Shop:4-" }),
		`{shop}, lines 1-1 of 5\n1: local Shop = \{}\n{shop}, lines 4-5 of 5\n4: end\n5: return Shop\n{fish}, lines 1-1 of 1\n1: return \{ 'Cod' }`
	)
	expect(search({ "Shop:4-99", "Fish:7-9" }), `{shop}, lines 4-5 of 5\n4: end\n5: return Shop\n{fish}: it has only 1 line(s)`)
	expect(search({ "Shop:3-", }, { query = "Shop", contextLines = 0 }), "ServerScriptService.Shop (Script, 67 characters)\n5: return Shop")
	expect(search({ "Fish:0" }), `{fish}, lines 1-1 of 1\n1: return \{ 'Cod' }`)
	expect(search({ "Shop:5-4" }), `{shop}, lines 4-5 of 5\n4: end\n5: return Shop`)
	expect(search({ "Fish:1", "Fish" }), `{fish}\nreturn \{ 'Cod' }`)
	make("Script", "Shop:2", place.shop).Source = "-- its own name"
	expect(search({ "Shop:2" }), "=== ServerScriptService.Shop.Shop:2 (Script, 15 characters)\n-- its own name")
	expect(search({ "Shop:9:1" }), "no script is called Shop:9:1, or is in something called that")
end

Spec["search_scripts with listOnly gives paths and sizes, of a small place too, and of what a query finds"] = function()
	local place = makeShops()
	local function list(arguments: any): string
		arguments.listOnly = true
		return textOf(loadTool("SearchScripts", place).Run(arguments))
	end
	local fish, library = "ReplicatedStorage.Shared.Fish (ModuleScript, 16 characters)", "ReplicatedStorage.Shared.Library (ModuleScript, 19000 characters)"
	expect(list({ root = "Shared" }), `ReplicatedStorage.Shared.Pricing (ModuleScript, 22 characters)\n{fish}\n{library}`)
	expect(list({ query = "Cod" }), `{fish}\n{library}`)
	expect(list({ query = "ReplicatedStorage.Shared.Fish" }), `no script under the place matched, but this is called that:\n{fish}`)
	expect(list({ scripts = { "Fish" } }), fish)
end

Spec["search_scripts past its lines names only so many of the scripts that match"] = function()
	local place = makePlace()
	for index = 1, 100 do
		make("Script", `More{index}`, place.shop).Source = "-- needle"
	end
	local text: string = textOf(loadTool("SearchScripts", place).Run({ query = "needle", maxResults = 5 }))
	local lines: { string } = string.split(text, "\n")
	assert(#lines == 5 * 2 + 80 + 2, text)
	expect(lines[#lines], "-- 15 more scripts matched")
end

Spec["search_scripts without a query reads the place, all but the huge scripts, and named ones whole"] = function()
	local place = makeShops()
	local tool = loadTool("SearchScripts", place)
	local text: string = textOf(tool.Run({}))
	for _, part in { "return { 'Cod' }", "function Shop.sell", "ten = '10%'", "\nReplicatedStorage.Shared.Library (ModuleScript, 19000 characters)\n-- only sizes" } do
		assert(string.find(text, part, 1, true), text)
	end
	assert(#text < 600, text)
	for _, name in { "Fish", "game.ReplicatedStorage.Shared.Fish", "Shared.Fish" } do
		expect(textOf(tool.Run({ scripts = { name } })), "=== ReplicatedStorage.Shared.Fish (ModuleScript, 16 characters)\nreturn { 'Cod' }")
	end
	assert(#textOf(tool.Run({ scripts = { "Library" } })) > 18000)
	assert(#string.split(textOf(tool.Run({ scripts = { "Shared" } })), "=== ") == 4)
	assert(tool.Run({ scripts = { "Fihs" } }).isError)
	for index = 1, 20 do
		make("Script", `More{index}`, place.shop).Source = string.rep("-- more\n", 100)
	end
	text = textOf(tool.Run({}))
	assert(string.find(text, "Shop.More20 (Script, 800 characters)", 1, true) and not string.find(text, "===", 1, true), text)
end

Spec["search_scripts takes a query the way that finds something, and says which that was"] = function()
	local place = makeShops()
	for query, expected in {
		["ten = '10%'"] = "-- found as plain text\n=== ReplicatedStorage.Shared.Pricing",
		["sell("] = "-- found as plain text\n=== ServerScriptService.Shop",
		["shop.SELL"] = "-- found as plain text in any case\n=== ServerScriptService.Shop",
		["nothing|shop.SELL"] = "-- found as plain text in any case\n=== ServerScriptService.Shop",
		["Shop%.sell|'10%'"] = "-- found either side of |\n=== ServerScriptService.Shop",
		["return 1\nend"] = "=== ServerScriptService.Shop",
		["gems"] = "no script under the place matched",
	} do
		local text: string = textOf(loadTool("SearchScripts", place).Run({ query = query }))
		assert(string.sub(text, 1, #expected) == expected, `{query}: {text}`)
	end
end

Spec["search_scripts keeps .* and its like within one line, unless the query holds a newline"] = function()
	local place = makePlace()
	place.shop.Source = `local RemoteEvent = script.Parent\n{string.rep("print(1)\n", 300)}Other:FireServer()`
	local function search(query: string): string return textOf(loadTool("SearchScripts", place).Run({ query = query, contextLines = 0 })) end
	for _, query in { "RemoteEvent.*FireServer", "Nothing|RemoteEvent.-FireServer" } do
		expect(search(query), "no script under the place matched")
	end
	local first = "1: local RemoteEvent = script.Parent"
	for query, line in { ["Other.*Server"] = "302: Other:FireServer()", [".+Parent"] = first, ["Parent\nprint.*FireServer"] = first, ["Parent%s+print"] = first,
		["script%.*Parent%s+print"] = first, ["Par[%w_.-]+%s+print"] = first, ["Par[]%].-ent]+%s+print"] = first, ["%f[s.-]script%.Parent%s+print"] = first } do
		expect(string.match(search(query), "[^\n]*$") :: string, line)
	end
	local missed = "no script under the place matched\n-- .* .+ .- stayed within one line; put a newline in the query to match across lines"
	for query, expected in { ["local.-Parent%s+print"] = missed, ["local.-Parent[^%w]print"] = missed, ["Nothing|local.-Parent%Wprint"] = missed, ["local.-Parent%f[%s]print"] = "no script under the place matched" } do
		expect(search(query), expected)
	end
	expect(string.match(search("local.-Parent\n%s*print"), "[^\n]*$") :: string, first)
end

Spec["search_scripts takes a query that no script has for the name of one"] = function()
	local place = makeShops()
	local function search(query: string, scripts: { string }?): string return textOf(loadTool("SearchScripts", place).Run({ query = query, scripts = scripts })) end
	expect(search("Library:2-3"), "no script under the place matched, but this is called that:\n=== ReplicatedStorage.Shared.Library (ModuleScript, 19000 characters), lines 2-3 of 1000\n2: local x = 1 -- Cod\n3: local x = 1 -- Cod")
	expect(search("Fish", { "Fish" }), "no script under the place matched")
	expect(search("ServerScriptService.Shop"), "no script under the place matched, but this is called that:\n=== ServerScriptService.Shop (Script, 67 characters)\nlocal Shop = {}\nfunction Shop.sell(fish)\n\treturn 1\nend\nreturn Shop")
	expect(search("Library"), "no script under the place matched, but this is called that:\nReplicatedStorage.Shared.Library (ModuleScript, 19000 characters)")
end

Spec["count_lines counts a per-frame connection once, and lines as tart.Rows does"] = function()
	local place = makePlace()
	place.shop.Source = "local Run = game:GetService('RunService')\nRun.RenderStepped:Connect(print)\n"
	local text: string = textOf(loadTool("CountLines", place).Run({}))
	assert(string.find(text, `2 2 Script {place.shop:GetFullName()} [1 per-frame, 1 connect]`, 1, true), text)
end

Spec["count_lines names its columns once"] = function()
	local place = makePlace()
	place.shop.Source = "-- why\nlocal a = 1\ngame.Changed:Connect(print)"
	local text: string = textOf(loadTool("CountLines", place).Run({}))
	expect(text, `1 script(s) under the place: 3 lines, 2 of them code\nlines code class path [hot]\n3 2 Script {place.shop:GetFullName()} [1 connect]`)
end

-- A script in every kind of place: a service nobody knows, one Studio owns, and one tagged to be left out.
local function makeWidePlace(): any
	local place = makePlace()
	place.shop.Source = "while true do end -- needle"
	for _, service in { "TestService", "Chat", "PathfindingService" } do
		make("Script", `In{service}`, place.game:GetService(service)).Source = "while true do end -- needle"
	end
	local storage: any = place.game:GetService("ServerStorage")
	make("Script", "Vendored", storage).Source = "while true do end -- needle"
	storage:AddTag("excludeLOC")
	return place
end

Spec["every tool means the same thing by the whole place"] = function()
	local place = makeWidePlace()
	local drifted: { string } = {}
	local bridge = {
		Request = function(_: string, params: any): (boolean, any)
			for _, script in params.scripts do
				table.insert(drifted, table.concat(script.path, "."))
			end
			return true, { drift = {} }
		end,
	}
	local replies: { [string]: string } = {
		search = textOf(loadTool("SearchScripts", place).Run({ pattern = "needle" })),
		tree = textOf(loadTool("GetTree", place).Run({ className = "Script" })),
		count = textOf(loadTool("CountLines", place).Run({})),
		lint = textOf(loadTool("LintHotpaths", place, { Lint = Lint }).Run({ minSeverity = "low" })),
	}
	loadTool("SearchScripts", place, { Bridge = bridge }).Run({ drift = true })
	replies.drift = table.concat(drifted, "\n")
	for name, reply in replies do
		for _, script in { "Shop", "InTestService", "InChat" } do
			assert(string.find(reply, script, 1, true), `{name} missed {script}:\n{reply}`)
		end
		assert(not string.find(reply, "StudioInternals", 1, true), `{name} read Studio's own:\n{reply}`)
		local leavesOutTagged: boolean = name == "count" or name == "lint"
		assert((string.find(reply, "Vendored", 1, true) == nil) == leavesOutTagged, `{name}:\n{reply}`)
		assert(not leavesOutTagged or string.find(reply, "1 script(s) tagged excludeLOC left out", 1, true), reply)
	end
end

Spec["drift is of what the editor has, and says how many scripts it left out"] = function()
	local place = makePlace()
	make("Script", "Own", place.shop.Parent).Source = "print(2)"
	place.shop.Source = "print(1)"
	typed[place.shop] = "print(3)"
	local sent: { [string]: number } = {}
	local answer: any = { drift = {}, projectPath = "game.project.json", skipped = 1 }
	local tool = loadTool("SearchScripts", place, { Bridge = { Request = function(_: string, params: any): (boolean, any)
		for _, script in params.scripts do
			sent[script.path[#script.path]] = script.hash
		end
		return true, answer
	end } })
	local text: string = textOf(tool.Run({ drift = true }))
	assert(sent.Shop == Fnv("print(3)") and sent.Own == Fnv("print(2)"), "hashed what is saved, not what is typed")
	expect(text, "Studio and game.project.json agree on all 1 script(s). Not compared: 1 more, which no script file of the project makes.")
	answer.drift = { { path = "ServerScriptService.Shop", problem = "differs", file = "Shop.luau" } }
	text = textOf(tool.Run({ drift = true }))
	assert(string.find(text, "^1 of 1 script%(s%) disagree with game%.project%.json:\n") and string.find(text, "Not compared: 1 more", 1, true), text)
	answer = { drift = {}, projectPath = "game.project.json", skipped = 0, notes = { "p.project.json couldn't be read.", "It has syncRules." } }
	expect(textOf(tool.Run({ drift = true })), "Studio and game.project.json agree on all 2 script(s).\np.project.json couldn't be read.\nIt has syncRules.")
	-- As a server from before the count answers.
	answer = { drift = {}, projectPath = "game.project.json" }
	expect(textOf(tool.Run({ drift = true })), "Studio and game.project.json agree on all 2 script(s).")
end

Spec["get_tree names a service that holds something and isn't known to be the place's"] = function()
	local text: string = textOf(loadTool("GetTree", makeWidePlace()).Run({ depth = 1 }))
	assert(string.find(text, "-- not read as part of the place: PathfindingService +1", 1, true), text)
	assert(not string.find(text, "CoreGui", 1, true), text)
end

Spec["a script or folder asked for by name is read whatever its own tag"] = function()
	local place = makeWidePlace()
	assert(string.find(textOf(loadTool("CountLines", place).Run({ root = "ServerStorage" })), "Vendored", 1, true))
	assert(string.find(textOf(loadTool("CountLines", place).Run({ root = "Vendored" })), "1 script(s) under", 1, true))
end

Spec["export_rbxm takes any service of the place and none of Studio's"] = function()
	local place = makeWidePlace()
	local services: any = {
		SerializationService = { SerializeInstancesAsync = function(): buffer return buffer.create(4) end },
		EncodingService = { Base64Encode = function(_: any, data: buffer): buffer return data end },
	}
	local game: any = {
		GetService = function(_: any, name: string): any return services[name] end,
		GetChildren = function(): any return place.game:GetChildren() end,
	}
	local tool = loadTool("ExportRbxm", { game = game })
	assert(not tool.Run({ name = "a", service = "TestService" }).isError)
	assert(tool.Run({ name = "a", service = "CoreGui" }).isError)
	assert(tool.Run({ name = "a", service = "Wrokspace" }).isError)
end

Spec["optimization_ledger answers a write with that entry alone, and a clear with whether it was there"] = function()
	local ledger = {
		["A.Shop"] = { status = "applied", summary = "pooled", saved = 3, frames = { before = 9 } },
		["B.Main"] = { status = "skipped" },
	}
	local existed: boolean = true
	local tool = loadPlugin("Tools/OptimizationLedger", {
		modules = {
			Bridge = {
				Request = function(): (boolean, any)
					return true, { entries = ledger, existed = existed }
				end,
			},
		},
		globals = {
			game = {
				GetService = function(): any
					return { JSONEncode = function(_: any, value: any): string return serde.encode("json", value) end }
				end,
			},
		},
	})
	local shop: string = 'applied A.Shop -- pooled (frames={"before":9}, saved=3)'
	expect(textOf(tool.Run({ action = "write", script = "A.Shop", entry = {} })), shop)
	expect(textOf(tool.Run({ action = "clear", script = "C.Gone" })), "cleared C.Gone")
	existed = false
	expect(textOf(tool.Run({ action = "clear", script = "C.Gnoe" })), "the ledger has no C.Gnoe")
	expect(textOf(tool.Run({ action = "read" })), `2 script(s) in the ledger, updatedAt left out:\n{shop}\nskipped B.Main`)
end

Spec["get_logs keeps the lines that match, and says what is wrong with a pattern that can't"] = function()
	local entries = { entry(NOON, "print", "coins 5"), entry(NOON, "print", "loading"), entry(NOON, "print", "coins 9") }
	local text: string = readLogs(entries, { match = "coins %d" })
	assert(string.match(text, "coins 5\ncoins 9$") and not string.find(text, "loading", 1, true), text)
	assert(readLogs(entries, { match = "gems" }) == "no log lines matched")
	local reply = loadPlugin("Tools/GetLogs", { modules = { Fold = Fold, Buffer = { id = "log", Since = function(): ({ any }, number)
		return entries, 0
	end } } }).Run({ match = "%" })
	assert(reply.isError and string.find(textOf(reply), "isn't a valid pattern", 1, true), textOf(reply))
end

Spec["a scan of a big place stops when its call is cancelled"] = function()
	local Deadline, Scope = loadPlugin("Exec/Deadline"), loadPlugin("Exec/Scope")
	local place = makePlace()
	local deadline = Deadline.In(nil)
	Deadline.Cancel(deadline)
	local bridge = { Request = function(): (boolean, any)
		return true, {}
	end }
	for name, arguments in { SearchScripts = { pattern = "x" }, CountLines = {}, LintHotpaths = {}, ["SearchScripts "] = { drift = true }, GetTree = {}, ["GetTree "] = { className = "Script" } } :: any do
		local scope = Scope.Root(deadline, 0)
		-- As if it had been working since the start.
		scope.breathedAt = -math.huge
		Scope.Adopt(scope)
		local ok, problem = pcall(loadTool((string.gsub(name, " ", "")), place, { Lint = Lint, Bridge = bridge }).Run, arguments)
		assert(not ok and string.find(problem, "stopped when the call was cancelled", 1, true), `{name}: {problem}`)
	end
end

return Spec
