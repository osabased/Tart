--!strict

-- Names what fills the network: which remotes arrive here, and in the server, which changes go out to every player. Roblox
-- counts only the total. Sizes are what others measured, https://github.com/Pyseph/RemotePacketSizeCounter, and close
-- enough to rank by.

local RunService = game:GetService("RunService")

local Blame = require(script.Parent.Blame)
local Names = require(script.Parent.Parent.Exec.Names)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Verdict = require(script.Parent.Verdict)

export type Heard = {
	-- What arrived here by remotes: in a client from the server, and in the server from the player that sent most.
	heard: { Verdict.Arrival },
	-- What the server's scripts changed, which every player is sent.
	changes: { Verdict.Culprit },
	jerky: { Verdict.Culprit },
	note: string?,
}

local KB = 1024
local CALL_BYTES = 9
-- Going through every table that arrives would slow a game that sends many. The first is always sized.
local SIZE_EVERY = 5
-- Measured in Studio 0.751 by changing 300 to 500 parts each frame.
local CHANGE_BYTES: { [string]: number } = { CFrame = 36 }
local OTHER_CHANGE_BYTES = 16
local NEW_BYTES = 60
local BYTES: { [string]: number } = {
	["nil"] = 1, boolean = 2, number = 9, Vector3 = 13, Vector2 = 9, Color3 = 13, CFrame = 20, EnumItem = 5, Instance = 5,
}
local OTHER_BYTES = 9
local DEEPEST = 8
-- These change along with CFrame or Color, which is what is sent.
local DERIVED: { [string]: boolean } = {
	Position = true, Orientation = true, Rotation = true, AssemblyCenterOfMass = true, BrickColor = true, DistributedGameTime = true,
}
-- Fewer than this is a door opening, not a motion.
local MOTION_RATE = 3
local MOST_NAMED = 2
local SERVER_ONLY: { [string]: boolean } = { ServerStorage = true, ServerScriptService = true }

local Traffic = {}

function Traffic.Size(value: any, depth: number?): number
	local kind = typeof(value)
	if kind == "string" then return #value + 2 end
	if kind == "buffer" then return buffer.len(value) + 2 end
	if kind ~= "table" then return BYTES[kind] or OTHER_BYTES end
	local size, deep = 2, depth or 0
	if deep > DEEPEST then return size end
	local isList = #value > 0
	for key, item in value do
		size += Traffic.Size(item, deep + 1) + (if isList then 0 else Traffic.Size(key, deep + 1))
	end
	return size
end

local function isSent(instance: Instance, homes: Blame.Homes): boolean
	local at: Instance? = instance
	while at do
		if SERVER_ONLY[at.ClassName] then return false end
		at = homes[at]
	end
	return true
end

type Row = { path: string, calls: number, sized: number, bytes: number, frames: number, lastFrame: number }

-- By who sent it, and which remotes had events waiting for a listener.
local function hearRemotes(connections: { RBXScriptConnection }): ({ [any]: { [Instance]: Row } }, { string })
	local senders: { [any]: { [Instance]: Row } } = {}
	local waiting: { string } = {}
	local isServer = RunService:IsServer()
	local isStarting = true
	for _, remote: any in game:QueryDescendants("RemoteEvent, UnreliableRemoteEvent") do
		local early = 0
		local function count(sender: any, ...: any)
			-- What waited for a first listener comes at once.
			if isStarting then
				early += 1
				if early == 2 then table.insert(waiting, remote:GetFullName()) end
				return
			end
			local rows = senders[sender] or {}
			senders[sender] = rows
			local row = rows[remote]
			if not row then
				row = { path = remote:GetFullName(), calls = 0, sized = 0, bytes = 0, frames = 0, lastFrame = 0 }
				rows[remote] = row
			end
			if row.calls % SIZE_EVERY == 0 then
				row.sized += 1
				row.bytes += CALL_BYTES
				for index = 1, select("#", ...) do
					row.bytes += Traffic.Size((select(index, ...)))
				end
			end
			row.calls += 1
			if row.lastFrame ~= workspace.DistributedGameTime then
				row.lastFrame = workspace.DistributedGameTime
				row.frames += 1
			end
		end
		table.insert(connections, if isServer
			then remote.OnServerEvent:Connect(count)
			else remote.OnClientEvent:Connect(function(...)
				count("server", ...)
			end))
	end
	RunService.Heartbeat:Wait()
	isStarting = false
	return senders, waiting
end

-- Of the sender that sent most.
local function arrivalsOf(senders: { [any]: { [Instance]: Row } }, seconds: number): { Verdict.Arrival }
	local most: { Verdict.Arrival }, mostKb = {}, 0
	for _, rows in senders do
		local arrivals: { Verdict.Arrival } = {}
		local all = 0
		for _, row in rows do
			local size = row.bytes / row.sized
			local kb = size * row.calls / seconds / KB
			all += kb
			table.insert(arrivals, {
				name = row.path,
				amount = `fired {Verdict.Count(row.calls / seconds)} times/s with about {Verdict.Count(size)} bytes`,
				weight = kb,
				pace = row.frames / seconds,
			})
		end
		if all > mostKb then most, mostKb = arrivals, all end
	end
	return most
end

type Costs = { [string]: { [Instance]: number } }

local function hearChanges(connections: { RBXScriptConnection }): (Costs, Blame.Homes)
	local changes: Costs = {}
	local homes: Blame.Homes = {}
	local function count(instance: Instance, what: string)
		local costs = changes[what] or {}
		changes[what] = costs
		if not homes[instance] then Blame.Remember(homes, instance) end
		costs[instance] = (costs[instance] or 0) + 1
	end
	table.insert(connections, (game :: any).ItemChanged:Connect(function(instance: Instance, property: string)
		if not DERIVED[property] then count(instance, property) end
	end))
	for _, root in { workspace, game:GetService("ReplicatedStorage"), game:GetService("Players") } :: { Instance } do
		table.insert(connections, root.DescendantAdded:Connect(function(new)
			if new.Parent then count(new.Parent, `new {new.ClassName}`) end
		end))
		-- ItemChanged doesn't tell of attributes.
		for _, instance in root:GetDescendants() do
			if next(instance:GetAttributes()) == nil then continue end
			table.insert(connections, instance.AttributeChanged:Connect(function(name)
				count(instance, `attribute {name}`)
			end))
		end
	end
	return changes, homes
end

local function culpritsOf(changes: Costs, homes: Blame.Homes, seconds: number): { Verdict.Culprit }
	local all: { Verdict.Culprit } = {}
	for what, costs in changes do
		local sent, count = {} :: { [Instance]: number }, 0
		for instance, times in costs do
			if not isSent(instance, homes) then continue end
			sent[instance] = times
			count += times
		end
		if count == 0 then continue end
		local isNew = string.find(what, "^new ") ~= nil
		local rate = count / seconds
		local kb = rate * (CHANGE_BYTES[what] or if isNew then NEW_BYTES else OTHER_CHANGE_BYTES) / KB
		for _, place in Blame.Places(sent, homes) do
			local times = `{Verdict.Count(rate * place.share)} times/s`
			local amount = if isNew then `{what} {times}` elseif what == "CFrame" then `moved {times}` else `{what} changed {times}`
			table.insert(all, { name = place.name, amount = amount, weight = kb * place.share })
		end
	end
	return all
end

local function jerkyOf(changes: Costs, seconds: number): { Verdict.Culprit }
	local moved: { [Instance]: number } = {}
	for instance, times in changes.CFrame or {} do
		if times / seconds >= MOTION_RATE and instance:IsA("BasePart") and instance:IsDescendantOf(workspace) then moved[instance] = times end
	end
	return Blame.Culprits(moved, "")
end

local function noteOf(waiting: { string }): string?
	if #waiting == 0 then return nil end
	table.sort(waiting)
	return `used up the events queued on {Names.Some(waiting, MOST_NAMED)}`
end

-- Listens until the returned function is called.
function Traffic.Watch(): () -> Heard
	local connections: { RBXScriptConnection } = {}
	local stop = Scope.Owe(function()
		for _, connection in connections do
			connection:Disconnect()
		end
	end)
	local senders, waiting = hearRemotes(connections)
	local changes: Costs, homes: Blame.Homes = {}, {}
	if RunService:IsServer() then changes, homes = hearChanges(connections) end
	local startedAt = os.clock()
	return function()
		local took = os.clock() - startedAt
		stop()
		return {
			heard = arrivalsOf(senders, took),
			changes = Verdict.Worst(culpritsOf(changes, homes, took)),
			jerky = jerkyOf(changes, took),
			note = noteOf(waiting),
		}
	end
end

return Traffic
