--!strict

local task = require("@lune/task")

local loadPlugin = require("./loadPlugin")

local FRAME = 1 / 60

type Side = { [string]: any }

-- One side of a playtest. `frame` runs before each of its frames, and may add instances or take long.
local function side(frame: ((world: Side, seconds: number) -> ())?): Side
	local world: Side = { loaded = true, player = { Character = {} }, autoLoads = true, listening = 0 }
	local outside: { [string]: Side } = {}
	local function signal(name: string, of: Side): any
		return { Connect = function(_: any, listen: () -> ()): any
			of[name] = listen
			world.listening += 1
			return { Disconnect = function()
				of[name] = nil
				world.listening -= 1
			end }
		end }
	end
	world.add = function(count: number)
		for _ = 1, count do
			if world.adding then world.adding() end
		end
	end
	world.remove = function(count: number)
		for _ = 1, count do
			if world.removing then world.removing() end
		end
	end
	-- To a plugin's window, or to Roblox's own interface.
	world.addOutside = function(name: string, count: number)
		world.add(count)
		for _ = 1, count do
			if outside[name].adding then outside[name].adding() end
		end
	end
	local began = os.clock()
	task.spawn(function()
		while not world.over do
			task.wait(FRAME)
			if frame then frame(world, os.clock() - began) end
			if world.beat then world.beat() end
		end
	end)
	world.Ready = loadPlugin("Playtest/Ready", { globals = { game = {
		DescendantAdded = signal("adding", world),
		DescendantRemoving = signal("removing", world),
		IsLoaded = function() return world.loaded end,
		GetService = function(_: any, name: string): any
			if name == "RunService" then return { Heartbeat = signal("beat", world) } end
			if name ~= "Players" then
				outside[name] = {}
				return { DescendantAdded = signal("adding", outside[name]), DescendantRemoving = signal("removing", outside[name]) }
			end
			return setmetatable({}, { __index = function(_: any, key: string): any
				return if key == "LocalPlayer" then world.player else world.autoLoads
			end })
		end,
	} } })
	return world
end

local function settle(world: Side, seconds: number?): (number, boolean, string?)
	local began = os.clock()
	local waited, why = world.Ready.Settle(seconds or 10)
	return os.clock() - began, waited, why
end

local Spec: { [string]: () -> () } = {}

Spec["a quiet game is playable after half a second, and at once when asked again"] = function()
	local world = side()
	local took, waited, why = settle(world)
	assert(took > 0.45 and took < 0.6 and waited and why == nil, took)
	took, waited = settle(world)
	assert(took < 0.05 and not waited, took)
	task.wait(3)
	assert(world.listening == 0, "it still counts with nobody asking")
	assert(select(2, settle(world)), "what happened unseen can't count as quiet")
	world.over = true
end

Spec["a game that builds in batches is waited for until the last"] = function()
	local world = side(function(world, seconds)
		if seconds < 3 and seconds % 0.4 < FRAME then world.add(50) end
	end)
	local took = settle(world)
	assert(took > 3 and took < 3.8, took)
	world.over = true
end

Spec["what plugins and Roblox's own interface build is no part of the game"] = function()
	local world = side(function(world)
		world.addOutside("PluginGuiService", 40)
		world.addOutside("CoreGui", 40)
	end)
	local took, _, why = settle(world)
	assert(took < 0.6 and why == nil, took)
	world.over = true
end

Spec["what comes and goes isn't building, however much of it there is"] = function()
	local fired: { number } = {}
	local shooting = side(function(world, seconds)
		world.add(4)
		table.insert(fired, seconds)
		while seconds - fired[1] > 1 do
			table.remove(fired, 1)
			world.remove(4)
		end
	end)
	local took, _, why = settle(shooting)
	assert(took > 1 and took < 2.2 and why == nil, took)
	shooting.over = true

	local isUp = false
	local rebuilding = side(function(world, seconds)
		if isUp == (seconds % 0.8 < 0.5) then return end
		isUp = not isUp
		if isUp then world.add(600) else world.remove(600) end
	end)
	took, _, why = settle(rebuilding)
	assert(took < 1.6 and why == nil, took)
	rebuilding.over = true
end

Spec["a world built where another was taken down is waited for"] = function()
	local isDown = false
	local world = side(function(world, seconds)
		if not isDown then
			isDown = true
			world.add(100)
			world.remove(100)
		end
		if seconds < 4 and seconds % 0.4 < FRAME then world.add(50) end
	end)
	local took = settle(world)
	assert(took > 4 and took < 4.8, took)
	world.over = true
end

Spec["long frames are a game still at work, and a few instances aren't"] = function()
	local world = side(function(world, seconds)
		world.add(if seconds % 0.1 < FRAME then 1 else 0)
		if seconds < 2 then task.wait(0.4) end
	end)
	local took = settle(world)
	assert(took > 2 and took < 3, took)
	world.over = true
end

Spec["what is missing is waited for, and named when time runs out"] = function()
	local world = side()
	world.player = {}
	local took, _, why = settle(world, 1)
	assert(took < 1.1 and why == "its player has no character", why)
	world.autoLoads = false
	assert(select(3, settle(world, 1)) == nil, "a game that makes its own characters")
	world.loaded = false
	assert(select(3, settle(world, 0)) == "it hasn't loaded")
	world.player = nil
	assert(select(3, settle(world, 1)) == nil, "a server never says it has loaded")
	world.over = true

	local busy = side(function(world) world.add(2) end)
	why = select(3, settle(busy, 2))
	assert(why == "still adding instances", why)
	busy.over = true
end

return Spec
