--!strict

-- Whether one side of a playtest can be played, as far as that shows from outside: the game has loaded, the player has a
-- character, and the game has stopped building. A game that builds its world or interface at the start keeps growing or
-- takes long frames, on one side and then the other, so the server asks both until neither has. Adding alone says
-- nothing: bullets and effects come and go for as long as a game runs.

local CoreGui = game:GetService("CoreGui")
local Players = game:GetService("Players")
local PluginGuiService = game:GetService("PluginGuiService")
local RunService = game:GetService("RunService")

local Scope = require(script.Parent.Parent.Exec.Scope)

-- Longer than the pauses between batches in the games measured, 0.1 to 0.4 s.
local QUIET_SECONDS = 0.5
local LONG_FRAME_SECONDS = 0.25
-- Within QUIET_SECONDS. A character walking and shooting adds fewer.
local MANY_INSTANCES = 20
-- What a game holds again after it had held as much this many QUIET_SECONDS ago isn't growth.
local PEAKS_KEPT = 4
-- Counting costs a little for each instance the game adds, so it ends soon after the last question.
local UNASKED_SECONDS = 2

type Watch = { busyAt: number, why: string, askedAt: number }

local Ready = {}

local watch: Watch? = nil

local function begin(): Watch
	local now = os.clock()
	local made: Watch = { busyAt = now, why = "it has only just connected", askedAt = now }
	local held, top, countedFrom, lastFrame = 0, 0, now, now
	local peaks: { number } = table.create(PEAKS_KEPT, 0)
	local slot, high = 1, 0
	local connections: { RBXScriptConnection } = {}
	local function count(root: Instance, each: number)
		table.insert(connections, root.DescendantAdded:Connect(function()
			held += each
		end))
		table.insert(connections, root.DescendantRemoving:Connect(function()
			held -= each
		end))
	end
	count(game, 1)
	-- Taken off again: Roblox's own interface and the windows of plugins aren't the game's, and go on building after it.
	count(CoreGui, -1)
	count(PluginGuiService, -1)
	local frames: RBXScriptConnection
	frames = RunService.Heartbeat:Connect(function()
		now = os.clock()
		local took = now - lastFrame
		lastFrame = now
		if took > LONG_FRAME_SECONDS then
			made.busyAt, made.why = now, string.format("a frame took %.1fs", took)
		end
		top = math.max(top, held)
		if held >= high + MANY_INSTANCES then
			made.busyAt, made.why = now, "still adding instances"
			high, peaks[slot], countedFrom = held, held, now
		elseif now - countedFrom >= QUIET_SECONDS then
			peaks[slot] = top
			high = math.max(table.unpack(peaks))
			slot = slot % PEAKS_KEPT + 1
			top, countedFrom = held, now
		end
		if now - made.askedAt > UNASKED_SECONDS then
			for _, connection in connections do
				connection:Disconnect()
			end
			frames:Disconnect()
			if watch == made then watch = nil end
		end
	end)
	return made
end

local function missing(): string?
	local player = Players.LocalPlayer
	-- A server's game never says it has loaded.
	if not player then return nil end
	if not game:IsLoaded() then return "it hasn't loaded" end
	return if player.Character or not Players.CharacterAutoLoads then nil else "its player has no character"
end

-- Waits up to `seconds` until this side is playable. Returns whether it had to wait, then what kept it when time ran out.
function Ready.Settle(seconds: number): (boolean, string?)
	local own = watch or begin()
	watch = own
	local began = os.clock()
	local waited = false
	while true do
		local now = os.clock()
		own.askedAt = now
		local why = missing() or (if now - own.busyAt < QUIET_SECONDS then own.why else nil)
		if not why then return waited, nil end
		if now - began >= seconds then return true, why end
		waited = true
		Scope.Task.wait()
	end
end

return Ready
