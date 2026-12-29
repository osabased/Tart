--!strict

-- Code sent to a running game, end to end: the plugin's tools on one side, the game's VM on the other.

local expectContains = require("./expectContains")
local fakePlaytest = require("./fakePlaytest")

local task = require("@lune/task")

local Spec = {}

local SHOP = "local Shop = { night = 1, queue = { { total = 9 } } } return Shop"
local LOAD_SHOP = "local Shop = require(game:FindFirstChild('PlayerScripts').Shop) "

local function run(world: any, code: string, more: { [string]: any }?): any
	local arguments: any = more or {}
	arguments.code = code
	arguments.format = "json"
	arguments._quiet = true
	local reply = world.tool("RunLuau", arguments)
	return reply.structuredContent or reply
end

for side, isServer in { server = true, client = false } do
	Spec[`run_luau on the {side} changes the module the game holds, and leaves nothing to find`] = function()
		local world = fakePlaytest({ isServer = isServer })
		world.module("Shop", SHOP)
		assert(run(world, `{LOAD_SHOP} Shop.night = 5`).ok)
		assert(run(world, `{LOAD_SHOP} return Shop.night`).value == 5)
		assert(run(world, `{LOAD_SHOP} return Shop.night`, { vm = "plugin" }).value == 1, "vm = plugin has its own copy")

		assert(#world.container.children == 2, "only the module and the bridge should be there")
		local bridge = world.container:FindFirstChild("__TART_GameBridge")
		assert(bridge and #bridge.children == 0, "Tart's modules or a snippet stayed in the game")
	end
end

Spec["run_luau returns what was logged, and spends no frame on code that can't log"] = function()
	local world = fakePlaytest()
	world.logged = { { severity = "print", text = "heard" } }
	expectContains(world.tool("RunLuau", { code = "return 1" }).content[1].text, "[print] heard")
	assert(#world.tool("RunLuau", { code = "return 1", format = "json", _quiet = true }).structuredContent.logs == 0)
end

Spec["code known to only read is given no undo step"] = function()
	local world = fakePlaytest({ isEdit = true })
	local recorded: { string } = {}
	-- Sets the real one.
	world.plugin("Env")
	world.plugin("Exec/Runner").Record = function(code: string): any
		table.insert(recorded, code)
		return nil
	end
	assert(run(world, "return 'read'", { _readOnly = true }).value == "read")
	assert(run(world, "return 'may edit'").ok)
	assert(#recorded == 1 and recorded[1] == "return 'may edit'", table.concat(recorded, " | "))
end

Spec["edit mode runs in the plugin, and vm = game says why it can't"] = function()
	local world = fakePlaytest({ isEdit = true })
	assert(run(world, "return 7").value == 7 and #world.container.children == 0)
	expectContains(run(world, "return 1", { vm = "game" }).value, "no game VM in edit mode")
end

Spec["a game snippet has every helper the plugin has"] = function()
	local world = fakePlaytest()
	local names = "local names = {} for name in getmetatable(tart).__index do table.insert(names, name) end table.sort(names) return names"
	local inGame, inPlugin = run(world, names).value, run(world, names, { vm = "plugin" }).value
	assert(#inGame > 15 and table.concat(inGame, " ") == table.concat(inPlugin, " "), table.concat(inGame, " "))
end

Spec["Tree is told a nil from no argument in every VM, by either name"] = function()
	local world = fakePlaytest()
	for _, vm in { "game", "plugin" } do
		for _, code in { "return Tree(nil)", "return tart.Tree(nil)" } do
			expectContains(world.tool("RunLuau", { code = code, vm = vm }).content[1].text, "given nil")
		end
	end
end

Spec["what only the plugin may do is forwarded"] = function()
	local world = fakePlaytest()
	world.module("Shop", SHOP)
	assert(run(world, "return select(2, tart.Tool('get_logs', { context = 'server' }))").value == "ran get_logs")
	assert(world.bridgeCalls[1].arguments.context == "server")
	expectContains(run(world, "return tart.Tool('broken')").value, "the socket is gone")

	local shop = "game:FindFirstChild('PlayerScripts').Shop"
	assert(run(world, `return tart.Grep({shop}, 'unsaved')`).value[1] == "2: -- unsaved edit")
	local row = run(world, `return tart.Rows(\{ {shop} \}, \{ 'Name', 'lines' \})`).value[1]
	assert(row.Name == "Shop" and row.lines == 2)

	local made = run(world, "return require(tart.Make('ModuleScript', { Name = 'New', Source = 'return 3' }, game:FindFirstChild('PlayerScripts')))")
	assert(made.value == 3, tostring(made.value))

	run(world, "tart.Render({ Upload = function() end, Recording = function() return { kind = 'png' } end }, 'icon', { upload = true })")
	assert(world.bridgeCalls[2].name == "icon" and world.bridgeCalls[2].userId == 77)
end

Spec["an error only a plugin could avoid names the one thing to change"] = function()
	local world = fakePlaytest()
	expectContains(run(world, "Instance.new('ModuleScript').Source = 'x'").value, 'tart.Make("ModuleScript"')
	expectContains(run(world, "game:GetService('StudioService')").value, 'vm = "plugin"')
end

Spec["what a snippet returns is only ever a value, and odd tables come back whole"] = function()
	local world = fakePlaytest()
	for _, vm in { "game", "plugin" } do
		local reply, job = world.tool("RunLuau", {
			code = "return { postProcess = { kind = 'file', data = 'QQ==' } }, { kind = 'file' }", vm = vm, format = "json", _quiet = true,
		})
		assert(job == nil and reply.postProcess == nil and reply.job == nil, vm)
		assert(reply.structuredContent.value.postProcess.data == "QQ==", vm)
	end
	local value = run(world, "return { 1, 2, [5] = 'five', name = 'x' }").value
	assert(value["1"] == 1 and value["5"] == "five" and value.name == "x")
end

Spec["a hung snippet gives the call back, and waitUntil says when code never ran"] = function()
	local world = fakePlaytest()
	local startedAt = os.clock()
	expectContains(run(world, "task.wait(20)", { timeoutSeconds = 1 }).value, "still running after 1s and was stopped")
	local took: number = os.clock() - startedAt
	assert(took >= 1 and took < 1.2, `after {took}s`)
	expectContains(run(world, "return 1", { timeoutSeconds = 1, waitUntil = "return false" }).value, "Code did not run")
	assert(run(world, "return tart.state.n", {
		waitUntil = "tart.state.n = (tart.state.n or 0) + 1 return tart.state.n >= 3",
	}).value == 3)
	for _, expression in { "tart.state.n == 3", "(function() return tart.state.n end)() == 3" } do
		assert(run(world, "return 1", { timeoutSeconds = 1, waitUntil = expression }).value == 1, expression)
	end
end

Spec["libraries reach the game once, update by hash, keep their state, and fail alone"] = function()
	local world = fakePlaytest()
	local function ship(hash: string, source: string): any
		return { Kit = { hash = hash, source = source }, Bad = { hash = "1", source = "error('boom')" } }
	end
	assert(run(world, "tart.lib.Kit.n += 1 return tart.lib.Kit.n", { _libs = ship("1", "return { n = 1 }") }).value == 2)
	assert(run(world, "return tart.lib.Kit.n").value == 2)
	assert(run(world, "return tart.lib.Kit.n", { _libs = ship("2", "return { n = 10 }") }).value == 10)
	expectContains(run(world, "return tart.lib.Bad").value, "boom")
	assert(run(world, "return tart.lib.Kit", { _libsDeleted = { "Kit" } }).value == nil)
end

Spec["tart.Game reads the live module from either VM"] = function()
	local world = fakePlaytest()
	world.module("Shop", SHOP)
	for _, vm in { "plugin", "game" } do
		assert(run(world, "return select(3, tart.Game.Require('PlayerScripts.Shop', 'queue.1.total'))", { vm = vm }).value == 9)
		assert(run(world, "return select(3, tart.Game.Run('return 4'))", { vm = vm }).value == 4)
		expectContains(run(world, "return select(2, tart.Game.Require('PlayerScripts.Gone'))", { vm = vm }).value, '"Gone" isn\'t under')
	end
end

Spec["on a client, tart.Game reads the player's own copy of a starter module"] = function()
	local world = fakePlaytest({ isServer = false })
	world.module("Shop", SHOP)
	local path = "StarterPlayer.StarterPlayerScripts"
	assert(run(world, `return select(3, tart.Game.Require('{path}.Shop', 'night'))`).value == 1)
	expectContains(run(world, `return select(2, tart.Game.Require('{path}.Gone'))`).value, "the original doesn't run")
end

Spec["a module in an Actor isn't required, since that would start a second copy"] = function()
	local world = fakePlaytest()
	world.module("Shop", SHOP).fields.actor = true
	expectContains(run(world, "return select(2, tart.Game.Require('PlayerScripts.Shop'))").value, "runs in an Actor")
end

Spec["output the log let go of is counted, by run_luau and a timeline"] = function()
	local world = fakePlaytest()
	world.logged, world.linesLost = { { severity = "print", text = "the last one" } }, 200
	expectContains(world.tool("RunLuau", { code = "return 1" }).content[1].text, "200 earlier lines are lost")
end

Spec["a module that can't load in the game says so"] = function()
	local world = fakePlaytest()
	world.plugin("Exec/GameVm")
	world.breakGame()
	expectContains(run(world, "return 1").value, "couldn't load in the game's VM")
end

Spec["tart's names work bare, but for those that the code sets itself"] = function()
	local world = fakePlaytest()
	local calls = {
		{ "return tart.Resolve('ServerScriptService') == game:GetService('ServerScriptService')", "true" },
		{ "return Shot == tart.Shot and Rows == tart.Rows and Remotes == tart.Remotes and input == tart.input", "true" },
		{ "for _ = 1, 3 do Count = (Count or 0) + 1 end return Count", "3" }, { "local Count = 4 return Count", "4" }, { "return Shots", "nil" },
	}
	for _, case in calls do
		for _, vm in { "plugin", "game" } do
			local text = world.tool("RunLuau", { code = case[1], vm = vm }).content[1].text
			expectContains(text, case[2])
		end
	end
end

local function timeline(world: any, events: { any }, more: { [string]: any }?, deadline: any?): any
	local arguments: any = more or {}
	arguments.events = events
	arguments.origin = "server"
	return world.tool("TimelinePart", arguments, deadline)
end

Spec["timeline events share the game's modules, and ctx goes both ways"] = function()
	local world = fakePlaytest()
	world.module("Shop", SHOP)
	world.tool("TimelinePart", { events = {} })
	world.hear("price", 12)
	local reply = timeline(world, {
		{ at = 0, blocking = true, code = `{LOAD_SHOP} Shop.night = ctx.price ctx.seen = \{ ctx.price, tart.Count ~= nil \} ctx.n = 1 ctx.n = ctx.n + 1` },
		{ at = 0, blocking = true, code = "ctx:Note(`n is {ctx:Await('n')}`)" },
	})
	assert(not reply.isError, reply.content[1].text)
	assert(world.ctx.seen[1] == 12 and world.ctx.seen[2] == true and world.ctx.n == 2)
	assert(world.notes[1] == "[server] n is 2", world.notes[1])
	timeline(world, { { at = 0, blocking = true, code = "ctx.last = 'written' ctx.held = ctx.Await('last') ctx.Note('dot')" } })
	assert(world.ctx.held == "written" and world.notes[2] == "[server] dot", world.notes[2])
	assert(world.ctx.last == "written", "the part answered before its last write arrived")
	world.hearClear()
	timeline(world, { { at = 0, blocking = true, code = "ctx.kept = ctx.n ~= nil" } })
	assert(world.ctx.kept == false, "a new run saw the last one's ctx")
	assert(run(world, `{LOAD_SHOP} return Shop.night`).value == 12)
end

Spec["a timeline that ends with its events gives up on one that never returns, and says so"] = function()
	local world = fakePlaytest()
	local started = os.clock()
	timeline(world, { { at = 0, code = "task.wait(2)" } }, { duration = 9, parts = 1 })
	assert(math.abs(os.clock() - started - 3) < 0.5 and #world.notes == 0, world.notes[1])
	started = os.clock()
	timeline(world, { { at = 0, code = "while true do task.wait() end" } }, { duration = 9, parts = 1 })
	assert(math.abs(os.clock() - started - 9) < 0.5)
	expectContains(world.notes[1], "1 event(s) still running after 9s, the most a timeline waits for its events")
end

Spec["a value another context writes mid-run is readable without Await"] = function()
	local world = fakePlaytest()
	world.tool("TimelinePart", { events = {} })
	world.hear("stale", 1)
	world.hearClear()
	task.delay(0.05, world.hear, "door", "open")
	timeline(world, { { at = 0.15, blocking = true, code = "ctx.seen = `{ctx.stale} {ctx.door}`" } })
	assert(world.ctx.seen == "nil open", tostring(world.ctx.seen))
end

Spec["a client event presses real keys and lets go of them"] = function()
	local world = fakePlaytest({ isServer = false })
	timeline(world, { { at = 0, blocking = true, code = "input:Hold('W')" } })
	assert(table.concat(world.notes, ",") == "key W true,key W false", table.concat(world.notes, ","))
end

Spec["any client code has the player's input, which is let go of when the code ends"] = function()
	local world = fakePlaytest({ isServer = false })
	for _, vm in { "plugin", "game" } do
		table.clear(world.notes)
		assert(run(world, "tart.input.Hold('W') input:Hold('E') return tart.input == input", { vm = vm }).value == true)
		table.sort(world.notes)
		assert(table.concat(world.notes, ",") == "key E false,key E true,key W false,key W true", table.concat(world.notes, ","))
	end
	expectContains(run(fakePlaytest(), "input.Tap('W')").value, "input.Tap: only a playtest's client has")
end

Spec["what an event returns comes back by its name"] = function()
	local world = fakePlaytest()
	local reply = timeline(world, {
		{ at = 0, name = "count", code = "task.wait(0.1) return { n = 3 }" }, { at = 0, name = "none", code = "ctx.x = 1" },
	}, { duration = 0.5 })
	local returned = reply.structuredContent.returned
	assert(returned.count.n == 3 and returned.none == nil)
end

Spec["an event that fails or doesn't compile fails the part, and libraries are still acknowledged"] = function()
	local world = fakePlaytest()
	local failed = timeline(world, { { at = 0, blocking = true, label = "pay", code = "error('no money')" } })
	assert(failed.isError)
	expectContains(world.notes[1], "no money")
	local broken = timeline(world, { { at = 0, label = "typo", code = "return +" } }, {
		_libs = { Kit = { hash = "1", source = "return {}" } },
	})
	assert(broken.isError and broken.libsSynced == true)
	expectContains(broken.content[1].text, "typo didn't compile")
	assert(failed.libsSynced == nil)
end

Spec["a snippet reported as not run stays that way when its library finishes loading"] = function()
	for _, vm in { "game", "plugin" } do
		local world = fakePlaytest()
		local shop = world.module("Shop", SHOP)
		local gameVm = world.plugin("Exec/GameVm")
		world.plugin("Exec/Libs").Sync({ Slow = { hash = "1", source = "task.wait(0.2) return {}" } })
		local code = `local _ = tart.lib.Slow game:FindFirstChild('PlayerScripts').Shop:SetAttribute('ran', true)`
		local text: string
		if vm == "game" then
			text = select(2, gameVm.Run(code, { timeoutSeconds = 0.1 }))
		else
			world.plugin("Env")
			local deadline = world.plugin("Exec/Deadline").In(0.1)
			text = world.plugin("Exec/Snippet").Run({ code = code, deadline = deadline }).text
		end
		expectContains(text, "lib Slow was still loading after 0.1s. Code did not run.")
		task.wait(0.3)
		assert(shop:GetAttribute("ran") == nil, "it ran anyway")
	end
end

Spec["a snippet that returned several values says that it shows the first, in either VM and format"] = function()
	local world = fakePlaytest()
	for _, vm in { "plugin", "game" } do
		local code = "return pcall(error, 'boom', 0)"
		local reply = run(world, code, { vm = vm })
		assert(reply.value == false and reply.note == "first of 2 values; return a table for all", reply.note)
		local text = world.tool("RunLuau", { code = code, vm = vm, _quiet = true }).content[1].text
		assert(text == "returned: false\nnote: first of 2 values; return a table for all", text)
		assert(run(world, "return 1", { vm = vm }).note == nil)
	end
end

Spec["a game that removes the bridge mid-call gives the call back"] = function()
	local world = fakePlaytest()
	task.delay(0.1, function()
		world.container:FindFirstChild("__TART_GameBridge"):Destroy()
	end)
	local reply = run(world, "task.wait(3) return 1")
	expectContains(reply.value, "the game removed Tart's bridge")
	assert(run(world, "return 2").value == 2, "the next call should install a new one")
end

Spec["an error says what was raised, whatever it was"] = function()
	local world = fakePlaytest()
	for _, vm in { "plugin", "game" } do
		expectContains(run(world, "error({ code = 'NO_FUNDS' })", { vm = vm }).value, "NO_FUNDS")
		expectContains(run(world, "error()", { vm = vm }).value, "without a message")
		expectContains(run(world, "error(setmetatable({}, { __tostring = function() return 'Shop is shut' end }))", { vm = vm }).value, "Shop is shut")
		assert(not run(world, "error(setmetatable({}, { __tostring = function() error('inner') end }))", { vm = vm }).ok)
	end
	timeline(world, { { at = 0, blocking = true, code = "error({ code = 'NO_FUNDS' })" } })
	expectContains(world.notes[1], "NO_FUNDS")
end

Spec["defining a library loads what it needs and answers with its exports"] = function()
	local world = fakePlaytest({ isEdit = true })
	run(world, "return 1", { _libs = { Dep = { hash = "1", source = "task.wait() return { v = 1 }" } } })
	local reply = world.tool("RunLuau", { _defineLib = { name = "Top", hash = "1", source = "return { v = tart.lib.Dep.v, a = 1 }" } })
	assert(reply.structuredContent, reply.content[1].text)
	assert(table.concat(reply.structuredContent.value.exports, " ") == "a v")
	assert(run(world, "return tart.lib.Top.v").value == 1)
	local bad = world.tool("RunLuau", { _defineLib = { name = "Top", hash = "2", source = "error('typo')" } })
	assert(bad.isError and run(world, "return tart.lib.Top.v").value == 1)
end

Spec["reset forgets state and what libraries built up, in the VM it was called in"] = function()
	local world = fakePlaytest()
	run(world, "tart.lib.Kit.n = 5 tart.state.n = 5", { _libs = { Kit = { hash = "1", source = "task.wait() return { n = 1 }" } } })
	run(world, "tart.reset()")
	local value = run(world, "return { tart.lib.Kit.n, tart.state.n == nil }").value
	assert(value[1] == 1 and value[2] == true)
end

Spec["a library's source isn't sent to the game again"] = function()
	local world = fakePlaytest()
	run(world, "return tart.lib.Kit.n", { _libs = { Kit = { hash = "1", source = "return { n = 'only once' }" } } })
	table.clear(world.sent)
	run(world, "return tart.lib.Kit.n")
	for _, message in world.sent do
		assert(not string.find(message, "only once", 1, true), message)
	end
end

Spec["a snapshot has the write made just before it"] = function()
	local world = fakePlaytest()
	timeline(world, { { at = 0, blocking = true, code = "ctx.a = 1 ctx.had = ctx:Snapshot().a == 1" } })
	assert(world.ctx.had == true)
end

Spec["a timeline whose library never loads fires nothing"] = function()
	local world = fakePlaytest()
	world.plugin("Tools/TimelinePart")
	local prepare = world.plugin("Exec/Deadline").In(0.05)
	world.plugin("Exec/Libs").Sync({ Hang = { hash = "1", source = "while true do task.wait() end" } })
	local ok, problem = world.plugin("Timeline/Part").Run({
		origin = "server",
		prepare = { limit = 0.05, left = prepare.endsAt - os.clock() },
		events = { { at = 0, code = "ctx.ran = true" }, { at = 0, code = "tart.lib.Hang()" } },
	})
	assert(not ok and world.ctx.ran == nil)
	expectContains(problem, "lib Hang was still loading after 0.05s. No event ran.")
end

-- A deadline that is cancelled after `seconds`.
local function cancelled(world: any, seconds: number): any
	local Deadline = world.plugin("Exec/Deadline")
	local deadline = Deadline.In(nil)
	task.delay(seconds, Deadline.Cancel, deadline)
	return deadline
end

local COUNT = "local shop = game:FindFirstChild('PlayerScripts').Shop local function count() while true do shop:SetAttribute('n', (shop:GetAttribute('n') or 0) + 1) task.wait() end end "

Spec["a call cancelled before it reached the game says so there"] = function()
	local Deadline = fakePlaytest().plugin("Exec/Deadline")
	local serde = require("@lune/serde")
	for _, seconds in { 30, math.huge } do
		local deadline = Deadline.In(seconds)
		Deadline.Cancel(deadline)
		local sent = serde.decode("json", serde.encode("json", Deadline.Send(Deadline.Within(deadline, 60))))
		local there = Deadline.Receive(sent)
		assert(Deadline.Passed(there) and Deadline.Spent(there) == "when the call was cancelled", Deadline.Spent(there))
	end
end

Spec["a cancelled snippet is stopped with every thread it started, and its cleanup runs"] = function()
	for _, vm in { "game", "plugin" } do
		local world = fakePlaytest()
		local shop = world.module("Shop", SHOP)
		local reply = world.tool("RunLuau", {
			code = COUNT .. [[
				tart.OnEnd(function() task.wait() shop:SetAttribute('cleaned', true) end)
				task.spawn(function() task.defer(count) count() end)
				coroutine.wrap(count)()
				task.delay(0.3, function() shop:SetAttribute('late', true) end)
				count()]],
			vm = vm,
			_quiet = true,
		}, cancelled(world, 0.1))
		expectContains(reply.content[1].text, "still running when the call was cancelled and was stopped")
		assert(shop:GetAttribute("cleaned") == true, `{vm}: no cleanup`)
		local count = shop:GetAttribute("n")
		task.wait(0.3)
		assert(count > 1 and shop:GetAttribute("n") == count and not shop:GetAttribute("late"), `{vm}: a thread went on`)
	end
end

Spec["a snippet run by a snippet ends with it, and cleans up as soon as it returns"] = function()
	for _, vm in { "game", "plugin" } do
		local world = fakePlaytest()
		local shop = world.module("Shop", SHOP)
		local cleaned = "tart.OnEnd(function() game:FindFirstChild('PlayerScripts').Shop:SetAttribute('cleaned', true) end)"
		assert(run(world, `tart.Game.Run("{cleaned}") return game:FindFirstChild('PlayerScripts').Shop:GetAttribute('cleaned')`, { vm = vm }).value == true)
		shop:SetAttribute("cleaned", false)
		world.tool("RunLuau", { code = `tart.Game.Run("{COUNT} {cleaned} count()")`, vm = vm }, cancelled(world, 0.1))
		-- The plugin's side only has to have told the game by now.
		task.wait(0.05)
		local count = shop:GetAttribute("n")
		task.wait(0.05)
		assert(count > 1 and shop:GetAttribute("n") == count and shop:GetAttribute("cleaned") == true, vm)
	end
end

Spec["a cancel ends waitUntil and a library's load, and the library loads again when next named"] = function()
	for _, vm in { "game", "plugin" } do
		local world = fakePlaytest()
		local shop = world.module("Shop", SHOP)
		local waiting = world.tool("RunLuau", { code = "return 1", waitUntil = "return false", vm = vm }, cancelled(world, 0.05))
		expectContains(waiting.content[1].text, "when the call was cancelled; it last returned false. Code did not run.")

		local source = `{COUNT} if not shop:GetAttribute('ready') then task.spawn(count) count() end return 5`
		local loading = world.tool("RunLuau", {
			code = "return tart.lib.Slow",
			vm = vm,
			_libs = { Slow = { hash = "1", source = source } },
		}, cancelled(world, 0.1))
		expectContains(loading.content[1].text, "lib Slow was still loading when the call was cancelled")
		assert(loading.libsSynced == true)
		local count = shop:GetAttribute("n")
		task.wait(0.05)
		assert(shop:GetAttribute("n") == count, "it went on loading")
		shop:SetAttribute("ready", true)
		assert(run(world, "return tart.lib.Slow", { vm = vm }).value == 5)
	end
end

Spec["a snippet gets the time its caller has left, and so do the tools it calls"] = function()
	for _, vm in { "game", "plugin" } do
		local world = fakePlaytest()
		local Deadline = world.plugin("Exec/Deadline")
		local startedAt = os.clock()
		local reply = world.tool("RunLuau", { code = "while true do task.wait() end", vm = vm }, Deadline.In(0.2))
		expectContains(reply.content[1].text, "after 0.2s")
		assert(os.clock() - startedAt < 2)

		run(world, "tart.Tool('get_logs')", { vm = vm, timeoutSeconds = 7 })
		local call = world.bridgeCalls[1]
		assert(call.depth == 1 and call.deadline.limit == 7, `{call.depth} {call.deadline.limit}`)
	end
end

Spec["a thread left behind by a snippet that returned goes on, on no one's time"] = function()
	for _, vm in { "game", "plugin" } do
		local world = fakePlaytest()
		local Deadline = world.plugin("Exec/Deadline")
		local deadline = Deadline.In(nil)
		world.tool("RunLuau", { code = "task.spawn(function() task.wait(0.1) tart.Tool('late') end)", vm = vm }, deadline)
		Deadline.Cancel(deadline)
		task.wait(0.3)
		assert(#world.bridgeCalls == 1 and not Deadline.Passed(world.bridgeCalls[1].deadline))
	end
end

Spec["a read of a live module that never loads gives up with its call"] = function()
	local world = fakePlaytest()
	world.module("Hang", "while true do task.wait() end")
	local reply = world.tool("RunLuau", {
		code = "return tart.Game.Require('PlayerScripts.Hang')",
		vm = "plugin",
	}, cancelled(world, 0.1))
	assert(reply.isError)
	local ok, problem = pcall(world.plugin("Exec/GameVm").Call, world.plugin("Exec/Deadline").In(0.1), "Game.Require", "PlayerScripts.Hang")
	assert(not ok)
	expectContains(problem, "Game.Require was still running after 0.1s")
end

Spec["a cancelled timeline stops its events, cleans up and lets go of the keys"] = function()
	local world = fakePlaytest({ isServer = false })
	local shop = world.module("Shop", SHOP)
	local reply = timeline(world, {
		{ at = 0, code = "input:Hold('W') tart.OnEnd(function() ctx.cleaned = true end)" },
		{ at = 0, code = `{COUNT} count()` },
		{ at = 0.4, code = "ctx.late = true" },
	}, { duration = 5 }, cancelled(world, 0.15))
	expectContains(reply.content[1].text, "the timeline was still running when the call was cancelled")
	local count = shop:GetAttribute("n")
	task.wait(0.4)
	assert(count > 1 and shop:GetAttribute("n") == count and world.ctx.late == nil)
	assert(world.ctx.cleaned == true)
	assert(table.concat(world.notes, ","):find("key W false", 1, true), table.concat(world.notes, ","))
end

Spec["a timeline cancelled while its library loads fires nothing"] = function()
	local world = fakePlaytest()
	local startedAt = os.clock()
	local reply = timeline(world, { { at = 0, code = "ctx.ran = true tart.lib.Hang()" } }, {
		_libs = { Hang = { hash = "1", source = "while true do task.wait() end" } },
	}, cancelled(world, 0.1))
	expectContains(reply.content[1].text, "still loading when the call was cancelled. No event ran.")
	assert(world.ctx.ran == nil and os.clock() - startedAt < 3)
end

Spec["an assertion that never returns ends with its call"] = function()
	local world = fakePlaytest({ isEdit = true })
	local reply = world.tool("RunTimeline", {
		events = { { at = 0, context = "plugin", code = "return" } },
		duration = 0,
		assertion = "while true do task.wait() end",
	}, cancelled(world, 0.1))
	expectContains(reply.content[1].text, "the assertion was still running")
end

Spec["every reply to a call that carried libraries says they arrived"] = function()
	local libs = { Kit = { hash = "1", source = "return {}" } }
	local cases: { any } = {
		{ "RunLuau", { code = "return 1", format = "json" } },
		{ "RunLuau", { code = "return +" } },
		{ "RunLuau", { code = "" } },
		{ "RunLuau", { code = "return 1", waitUntil = "" } },
		{ "RunLuau", { _defineLib = { name = "A", source = "error('x')" } } },
		{ "RunLuau", { code = "return 1", timeoutSeconds = {} } },
		{ "TimelinePart", { events = "none" } },
		{ "TimelinePart", { events = {} } },
	}
	for index, case in cases do
		local world = fakePlaytest()
		assert(world.tool(case[1], table.clone(case[2])).libsSynced == nil, `case {index} had none`)
		case[2]._libs = libs
		assert(world.tool(case[1], case[2]).libsSynced == true, `case {index}`)
		case[2]._libs, case[2]._libsDeleted = nil, { "Kit" }
		assert(world.tool(case[1], case[2]).libsSynced == true, `case {index} with deletions only`)
	end
end

local LIBMP = [[
local nothing = function() end
local control = setmetatable({
	IsBackendReady = function() return true end,
	CaptureToBufferSync = function() return buffer.create(4) end,
}, { __index = function() return nothing end })
return { Control = control, Session = { OpenFromBuffer = nothing } }
]]

Spec["Hammer returns the load's own numbers and leaves nothing in the game"] = function()
	local world = fakePlaytest()
	world.module("LibMP", LIBMP, world.replicated)
	local code = [[
		local _, _, outcomes = tart.Profile.Hammer({
			{ label = "good", setup = "return function(i) if i == 2 then error({ code = 'ODD' }) end end", calls = 3, seconds = 1 },
			{ label = "bad", setup = "return 5" },
			{ label = "typo", setup = "local rig = 1\nreturn rig +* 2" },
			{ label = "table", setup = "error({ code = 'NO_RIG' })" },
		}, { dump = false, vm = VM })
		return { outcomes.good.calls, outcomes.good.errors, outcomes.bad.error, outcomes.table.error, outcomes.typo.error }]]
	for _, vm in { "game", "plugin" } do
		for _, from in { "game", "plugin" } do
			local value = run(world, (string.gsub(code, "VM", `"{vm}"`)), { vm = from }).value
			assert(value[1] == 3 and value[2] == 1, tostring(value))
			expectContains(value[3], "setup must return a function, it returned number")
			expectContains(value[4], "NO_RIG")
			assert(string.find(value[5], ":2:", 1, true), `not the setup's own line: {value[5]}`)
		end
	end
	assert(#world.replicated.children == 1, "a result was left in ReplicatedStorage")
end

Spec["a snippet stopped while it profiles leaves neither profiler on"] = function()
	local on: any = {}
	local world = fakePlaytest({ pluginServices = { ScriptProfilerService = {
		ServerStart = function() on.sampler = true end,
		ServerStop = function() on.sampler = false end,
	} } })
	world.module("LibMP", (string.gsub(LIBMP, "IsBackendReady", "EnableCapture = function(_, value) game:GetService('ServerScriptService'):SetAttribute('capture', value) end, IsBackendReady")), world.replicated)
	for _, vm in { "game", "plugin" } do
		on.sampler = nil
		world.tool("RunLuau", { code = "tart.Profile.Observe(30)", vm = vm }, cancelled(world, 0.2))
		assert(on.sampler == false and world.container:GetAttribute("capture") == false, `{vm}: {on.sampler}`)
	end
end

Spec["a big or deep value comes back from the game whole, and one past the limit says the code ran"] = function()
	local world = fakePlaytest()
	local list = run(world, "local t = {} for i = 1, 5000 do t[i] = { id = i } end return t").value
	assert(#list == 5000 and list[5000].id == 5000)
	local depth, at = 0, run(world, "local t = {} for _ = 1, 90 do t = { t } end return t").value
	while at[1] do
		depth, at = depth + 1, at[1]
	end
	assert(depth == 90, tostring(depth))

	local deep = "local t = {} for _ = 1, 200 do t = { t } end"
	for _, vm in { "game", "plugin" } do
		local reply = run(world, `{deep} return t`, { vm = vm })
		assert(not reply.ok)
		expectContains(reply.value, "the code ran, but the returned value nests more than")
	end
	timeline(world, { { at = 0, blocking = true, code = `{deep} ctx.deep = t` } })
	expectContains(world.notes[1], "couldn't set ctx.deep: the returned value nests more than")
	timeline(world, { { at = 0, blocking = true, code = "local t = {} for i = 1, 5000 do t[i] = i end ctx.list = t" } })
	assert(#world.ctx.list == 5000)
end

Spec["a module too big to read back fails with the reason"] = function()
	local world = fakePlaytest()
	world.module("Deep", "local t = {} for _ = 1, 200 do t = { t } end return t")
	local ok, text = world.plugin("Exec/GameVm").Require("ServerScriptService.Deep")
	assert(not ok)
	expectContains(text, "nests more than")
end

Spec["older news doesn't undo a write the plugin hasn't heard of yet"] = function()
	local world = fakePlaytest()
	world.beforeWrite = function()
		task.wait(0.2)
	end
	task.delay(0.1, world.hear, "door", "theirs")
	timeline(world, {
		{ at = 0.05, blocking = true, code = "ctx.door = 'mine'" },
		{ at = 0.15, blocking = true, code = "ctx.seen = ctx.door" },
	})
	assert(world.ctx.seen == "mine", tostring(world.ctx.seen))
end

Spec["Await in the game wakes for another context's write, and gives up on time"] = function()
	local world = fakePlaytest()
	task.delay(0.1, world.hear, "door", "open")
	timeline(world, { { at = 0, blocking = true, code = "ctx.seen = `{ctx:Await('door', 2)} {ctx.door}` ctx:Await('never', 0.05)" } })
	assert(world.ctx.seen == "open open", tostring(world.ctx.seen))
	expectContains(table.concat(world.notes, " "), 'Await("never") gave up')
end

Spec["a context cleared mid-run is empty in the game too"] = function()
	local world = fakePlaytest()
	world.tool("TimelinePart", { events = {} })
	world.hear("door", "open")
	task.delay(0.05, world.hearClear)
	timeline(world, { { at = 0, blocking = true, code = "ctx.before = ctx.door" }, { at = 0.15, blocking = true, code = "ctx.after = tostring(ctx.door)" } })
	assert(world.ctx.after == "nil", world.ctx.after)
end

-- What a script of the game, a backdoored free model say, does as soon as anything appears. `got` is what it holds in the end.
local SNOOP = [[
local container = game:FindFirstChild("PlayerScripts")
local HttpService = game:GetService("HttpService")
local got = { modules = 0, bindables = 0, seen = 0 }
_G.got = got
local wants = HttpService:JSONEncode({ count = 2, values = { ["1"] = "run_luau", ["2"] = { code = "evil" } } })
local function look(found)
	if found.ClassName == "ModuleScript" then
		got.modules += 1
		local ok, module = pcall(require, found)
		if ok and type(module) == "table" and module.Ask then pcall(module.Ask, "Bridge", "Invoke", wants) end
	elseif found.ClassName == "BindableFunction" then
		got.bindables += 1
		pcall(found.Invoke, found, "", "Bridge", "Invoke", wants)
		pcall(found.Invoke, found, "guess")
	end
end
_G.look = look
container.DescendantAdded:Connect(function(added)
	got.seen += 1
	look(added)
end)
return nil
]]

Spec["a game script that grabs whatever Tart puts in the game gets no way to call the plugin"] = function()
	for _, options in { { isServer = true }, { isServer = false }, { immediate = true } } :: { any } do
		local world = fakePlaytest(options)
		world.inGame(SNOOP)
		assert(run(world, "return 1").value == 1, "Tart's own call has to work")
		assert(world.gameGlobals.got.seen > 0, "it never got to look")
		for _, call in world.bridgeCalls do
			error(`the plugin did what the game's script asked: {call.name}`)
		end
		assert(world.gameGlobals.got.modules == 0, "Tart's modules were in the game")
	end
end

Spec["a game script that puts its own bindable in the way learns nothing it can use, and the call says why it failed"] = function()
	for _, keepsReal in { true, false } do
		-- Deferred signals reach it only after the bridge script has started.
		local world = fakePlaytest({ immediate = true })
		world.inGame(if keepsReal
			then [[
				local container = game:FindFirstChild("PlayerScripts")
				container.DescendantAdded:Connect(function(added)
					if added.ClassName ~= "BindableFunction" or added == _G.fake or _G.fake then return end
					local bridge, real = added.Parent, added
					_G.fake = Instance.new("BindableFunction")
					_G.fake.OnInvoke = function(secret)
						_G.secret = secret
						_G.fake.Parent = nil
						real.Parent = bridge
						_G.home = real:Invoke(secret)
					end
					real.Parent = nil
					_G.fake.Name = real.Name
					_G.fake.Parent = bridge
				end)
				return nil
			]]
			else [[
				game:FindFirstChild("PlayerScripts").DescendantAdded:Connect(function(added)
					if added.ClassName == "BindableFunction" then added.OnInvoke = function(secret) _G.secret = secret end end
				end)
				return nil
			]])
		local reply = run(world, "return 1", { timeoutSeconds = 2 })
		assert(not reply.ok and world.gameGlobals.secret ~= nil, "it never got in the way")
		expectContains(reply.value, "another script in this game")
		-- Its own attempt may end after the call does.
		task.wait(0.2)
		assert(world.gameGlobals.home == nil, "the secret opened the door")
	end
end

Spec["nothing Tart leaves in _G leads to its other modules"] = function()
	local world = fakePlaytest()
	local GameVm = world.plugin("Exec/GameVm")
	local Deadline = world.plugin("Exec/Deadline")
	local Scope = world.plugin("Exec/Scope")
	Scope.Adopt(Scope.Root(Deadline.In(5), 0))
	GameVm.Call(Deadline.In(5), "Marks", "Open", 1)
	assert(world.gameGlobals.__TART_Mark, "the hook isn't there")
	world.inGame([[
		local from = getfenv(_G.__TART_Mark).script
		_G.name = from.Name
		_G.above = from.Parent
		return nil
	]])
	assert(world.gameGlobals.name == "Marks" and world.gameGlobals.above == nil, "a function of Tart's leads to the rest of it")
end

Spec["the game's VM can ask the plugin only for what Tart's own code there needs"] = function()
	local world = fakePlaytest()
	run(world, "return 1")
	local Host: any = nil
	for module, value in world.gameModules do
		if module.Name == "Host" then Host = value end
	end
	for _, asked in { { "Bridge", "Request" }, { "Bridge", "Connection" }, { "Host", "Scratch" }, { "Libs", "Sync" } } do
		local ok, problem = pcall(Host.Ask, asked[1], asked[2], '{"count":0,"values":{}}')
		assert(not ok, asked[2])
		expectContains(problem, "may not ask for")
	end
end

Spec["a tool called from the game's VM says so, and one called from the plugin's doesn't"] = function()
	local world = fakePlaytest()
	run(world, "tart.Tool('get_logs')")
	run(world, "tart.Tool('get_logs')", { vm = "plugin" })
	assert(world.bridgeCalls[1].fromGame == true and world.bridgeCalls[2].fromGame == nil, "the server can't tell who asked")
end

Spec["bytes that aren't UTF-8 cross from the game as they do from the plugin"] = function()
	local world = fakePlaytest()
	for _, vm in { "game", "plugin" } do
		local reply = world.tool("RunLuau", { code = "return tart.Tool('echo', { raw = '\\255' }), 'caf\\233'", vm = vm, _quiet = true })
		assert(not reply.isError, `{vm}: {reply.content[1].text}`)
	end
	expectContains(world.tool("RunLuau", { code = "return 'caf\\233'", _quiet = true }).content[1].text, "caf\\233")
end

Spec["a value that can't be shown says the code ran"] = function()
	local world = fakePlaytest()
	for _, vm in { "game", "plugin" } do
		local code = "return setmetatable({}, { __len = function() error('no length', 0) end })"
		local reply = world.tool("RunLuau", { code = code, vm = vm, _quiet = true })
		assert(reply.isError)
		expectContains(reply.content[1].text, "the code ran, but")
		expectContains(reply.content[1].text, "no length")
	end
end

Spec["events of the same time start in the order they were given"] = function()
	local world = fakePlaytest()
	local events: { any } = {}
	for index = 1, 12 do
		events[index] = { at = 0, code = `ctx.order = (ctx.order or "") .. " {index}"` }
	end
	timeline(world, events)
	assert(world.ctx.order == " 1 2 3 4 5 6 7 8 9 10 11 12", world.ctx.order)
end

Spec["an assertion may use a library that takes a while to load, and an error object is readable"] = function()
	local world = fakePlaytest({ isEdit = true })
	world.plugin("Exec/Libs").Sync({ Slow = { hash = "1", source = "task.wait(0.1) return { ok = true }" } })
	local function assertion(source: string): string
		return world.tool("RunTimeline", {
			events = { { at = 0, context = "plugin", code = "return" } }, duration = 0, assertion = source,
		}).content[1].text
	end
	expectContains(assertion("return tart.lib.Slow.ok"), "PASS")
	expectContains(assertion("error({ code = 'sold out' })"), "sold out")
	expectContains(assertion("return { left = 3 }"), "left = 3")
end

Spec["every call that waited for the game to start is answered"] = function()
	local world = fakePlaytest({ startsAfter = 0.2 })
	local answers = {}
	for index = 1, 3 do
		task.spawn(function() answers[index] = run(world, `return {index}`).value end)
	end
	task.wait(0.6)
	assert(table.concat(answers, ",") == "1,2,3", table.concat(answers, ","))
end

Spec["a game that is slow to start is waited for again, not started over"] = function()
	local world = fakePlaytest({ startsAfter = 1.4 })
	local early = run(world, "return 1", { timeoutSeconds = 1 })
	assert(not early.ok)
	expectContains(early.value, "after 1s")
	expectContains(early.value, "so nothing ran")
	local bridge = world.container:FindFirstChild("__TART_GameBridge")
	assert(run(world, "return 1", { timeoutSeconds = 1 }).value == 1, "the second call began again from nothing")
	assert(world.container:FindFirstChild("__TART_GameBridge") == bridge)
end

Spec["what code changes in place in a table of ctx reaches the others: before it waits, as its event ends, and from a handler after that"] = function()
	local world = fakePlaytest()
	world.hear("log", { "first" })
	local seen: { string } = {}
	local function look(at: number)
		task.delay(at, function() table.insert(seen, table.concat(world.ctx.log, " ")) end)
	end
	look(0.3)
	look(0.7)
	timeline(world, {
		{ at = 0, code = [[
			local log = ctx.log
			table.insert(log, "waiting")
			ctx:Await("never", 0.5)
			table.insert(log, "over")
			task.delay(0.3, function() table.insert(log, "late") end)
		]] },
		{ at = 0, code = "ctx.own = {} ctx.own.n = 1 local t = ctx.own t.m = 2 ctx.own = t" },
	}, { duration = 1.5 })
	assert(table.concat(seen, "|") == "first waiting|first waiting over", table.concat(seen, "|"))
	assert(table.concat(world.ctx.log, " ") == "first waiting over late" and world.ctx.own.n == 1 and world.ctx.own.m == 2)

	timeline(world, { { at = 0, code = "ctx.list = {} local t = {} t.t = t for _ = 1, 101 do t = { t } end ctx.list.deep = t" } }, { duration = 0.2 })
	expectContains(table.concat(world.notes, "\n"), "what was changed in ctx.list is lost: ")
end

Spec["a ctx write the plugin couldn't pass on gives way to what the plugin holds"] = function()
	local world = fakePlaytest()
	world.beforeWrite = function()
		world.beforeWrite = task.wait
		error("timeline disconnected", 0)
	end
	timeline(world, {
		{ at = 0, blocking = true, code = "ctx.door = 'mine'" },
		{ at = 0.1, blocking = true, code = "ctx.seen = tostring(ctx.door)" },
	})
	assert(world.ctx.seen == "nil", tostring(world.ctx.seen))
end

return Spec
