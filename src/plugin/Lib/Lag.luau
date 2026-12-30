--!strict

-- Measures one side of a playtest for Lib/Verdict.luau, which says what is wrong with it.

local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local Stats: any = game:GetService("Stats")

local Blame = require(script.Parent.Blame)
local Drawing = require(script.Parent.Drawing)
local Failure = require(script.Parent.Parent.Exec.Failure)
local Memory = require(script.Parent.Memory)
local percentile = require(script.Parent.Percentile)
local Sampler = require(script.Parent.Sampler)
local Samples = require(script.Parent.Samples)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Traffic = require(script.Parent.Traffic)
local Verdict = require(script.Parent.Verdict)

-- Under this it is settling, not moving.
local MOVING_SPEED = 0.1
local SETTLE_SECONDS = 0.2
local INVOKE = "InvokeServer"
local FIRES: { [string]: boolean } = { FireServer = true, [INVOKE] = true }

local Lag = {}

-- An engine call is the doing of the script function that makes it.
local function scriptsOf(samples: Samples.Samples, frames: number, spentBy: (Samples.Function) -> number): { Verdict.Culprit }
	local spent: { [string]: number } = {}
	local calls: { [string]: { name: string, ms: number } } = {}
	for _, row in samples.functions do
		local where = if row.script or not row.caller then Samples.Where(row) else row.caller
		local ms = spentBy(row)
		spent[where] = (spent[where] or 0) + ms
		if not row.script and ms > (if calls[where] then calls[where].ms else 0) then
			calls[where] = { name = row.name, ms = ms }
		end
	end
	local all: { Verdict.Culprit } = {}
	for where, ms in spent do
		local call = calls[where]
		local mostly = if call and call.ms > ms / 2 and call.name ~= where then `, mostly {call.name}` else ""
		table.insert(all, { name = where, amount = string.format("%.1f ms%s", ms / frames, mostly), weight = ms })
	end
	return Verdict.Worst(all)
end

local function interfacesNow(): { Verdict.Culprit }
	local shown: { [Instance]: number } = {}
	local function show(parent: Instance)
		for _, element: any in parent:GetChildren() do
			if element:IsA("GuiObject") then
				if not element.Visible then continue end
				shown[element] = 1
			elseif element:IsA("LayerCollector") and not (element:IsA("ScreenGui") and element.Enabled) then
				continue
			end
			show(element)
		end
	end
	show((Players.LocalPlayer :: any).PlayerGui)
	return Blame.Culprits(shown, "(most elements)")
end

local function moversNow(): { Verdict.Culprit }
	local moving: { [Instance]: number } = {}
	for _, part: any in workspace:QueryDescendants("BasePart") do
		if part.Anchored or part.AssemblyLinearVelocity.Magnitude + part.AssemblyAngularVelocity.Magnitude < MOVING_SPEED then continue end
		moving[part] = 1
	end
	return Blame.Culprits(moving, "moving")
end

-- A game that is slow in every frame is slow, not freezing.
local function freezesOf(gaps: { number }): { count: number, worstMs: number, totalMs: number }
	local freezes = { count = 0, worstMs = 0, totalMs = 0 }
	if #gaps == 0 then return freezes end
	local sorted = table.clone(gaps)
	table.sort(sorted)
	local least = math.max(Verdict.FREEZE_MS, 2 * percentile(sorted, 0.5))
	for _, gap in gaps do
		if gap < least then continue end
		freezes.count += 1
		freezes.totalMs += gap
		freezes.worstMs = math.max(freezes.worstMs, gap)
	end
	return freezes
end

type Watch = {
	-- For what isn't the game's doing: frames from now on don't count, until a moment after Resume.
	Pause: () -> (),
	Resume: () -> (),
	Stop: () -> { [string]: number },
	gaps: { number },
}

local function watchFrames(): Watch
	local watch = { gaps = {} } :: Watch
	local sums = { frames = 0, draws = 0, physics = 0, received = 0, sent = 0, triangles = 0, drawCalls = 0, interfaceCalls = 0 }
	local pausedUntil = os.clock() + SETTLE_SECONDS
	local lastAt: number? = nil
	local connections = { RunService.Heartbeat:Connect(function()
		local now = os.clock()
		if now < pausedUntil then
			lastAt = nil
			return
		end
		if lastAt then table.insert(watch.gaps, (now - lastAt) * 1000) end
		lastAt = now
		local triangles, drawCalls = Drawing.Count()
		sums.frames += 1
		sums.physics += Stats.PhysicsStepTimeMs
		sums.received += Stats.DataReceiveKbps + Stats.PhysicsReceiveKbps
		sums.sent += Stats.DataSendKbps + Stats.PhysicsSendKbps
		sums.triangles += triangles
		sums.drawCalls += drawCalls
		sums.interfaceCalls += Stats.UI2DDrawcallCount
	end) }
	if RunService:IsClient() then
		table.insert(connections, RunService.PreRender:Connect(function()
			if os.clock() >= pausedUntil then sums.draws += 1 end
		end))
	end
	local stop = Scope.Owe(function()
		for _, connection in connections do
			connection:Disconnect()
		end
	end)
	function watch.Pause() pausedUntil = math.huge end
	function watch.Resume() pausedUntil = os.clock() + SETTLE_SECONDS end
	function watch.Stop(): { [string]: number }
		stop()
		return sums
	end
	return watch
end

-- `startsAt` has the other side pause and start at the same time, as reading the memory holds up both.
function Lag.Measure(seconds: number, startsAt: number?): Verdict.Side
	local readings: { Memory.Reading } = {}
	local notes: { string } = {}
	local unread: string? = nil
	local function readMemory()
		local ok, reading: any = pcall(Memory.Read)
		if ok then table.insert(readings, reading) else unread = `memory not read: {Failure.Text(reading)}` end
	end

	readMemory()
	local hear = Traffic.Watch()
	if startsAt then Scope.Wait((startsAt - DateTime.now().UnixTimestampMillis) / 1000) end
	local unsampled = Sampler.Start()
	local stopSampling = Scope.Owe(Sampler.Stop)
	local startedAt = os.clock()
	local watch = watchFrames()
	Scope.Wait(seconds / 2)
	watch.Pause()
	readMemory()
	watch.Resume()
	Scope.Wait(startedAt + seconds - os.clock())
	local sums = watch.Stop()
	stopSampling()
	local took = os.clock() - startedAt
	local traffic = hear()
	readMemory()
	local samples = if unsampled then Samples.Failed(unsampled) else Sampler.Read()
	if traffic.note then table.insert(notes, traffic.note) end
	if unread then table.insert(notes, unread) end
	if samples.problem then table.insert(notes, `scripts not sampled: {samples.problem}`) end

	local watchedMs = 0
	for _, gap in watch.gaps do
		watchedMs += gap
	end
	local frames = math.max(sums.frames, 1)
	local framesPerMs = if watchedMs > 0 then #watch.gaps / watchedMs else 0
	-- Sampling went on while the frames weren't watched.
	local sampledFrames = math.max(framesPerMs * samples.windowMs, 1)
	-- Studio draws a window without focus 15 times a second, so what scripts do for each picture costs a player more.
	local undrawn = if sums.draws > 0 then math.max(frames / sums.draws, 1) else 1
	local function spentBy(row: Samples.Function): number
		return row.ownMs + row.drawnMs * (undrawn - 1)
	end
	local luauMs, firingMs, firingDrawnMs = 0, 0, 0
	local invokers: { Verdict.Culprit } = {}
	for _, row in samples.functions do
		luauMs += spentBy(row)
		local call = string.match(row.name, "%w+$") or ""
		if row.script or not FIRES[call] then continue end
		if call == INVOKE and row.caller then table.insert(invokers, { name = row.caller, amount = "", weight = row.ownMs }) end
		firingMs += row.ownMs
		firingDrawnMs += row.drawnMs
	end

	local remoteFunctions: { string } = {}
	for _, remote in game:QueryDescendants("RemoteFunction") do
		table.insert(remoteFunctions, remote:GetFullName())
	end

	local side: Verdict.Side = {
		seconds = math.round(took),
		scriptMs = luauMs / sampledFrames,
		physicsMs = sums.physics / frames,
		freezes = freezesOf(watch.gaps),
		scripts = scriptsOf(samples, sampledFrames, spentBy),
		movers = {},
		received = sums.received / frames,
		sent = sums.sent / frames,
		heard = traffic.heard,
		remoteFunctions = remoteFunctions,
		invokers = Verdict.Worst(invokers),
		draws = sums.draws * framesPerMs * 1000 / frames,
		undrawn = undrawn,
		maySendDrawn = firingMs == 0 or firingDrawnMs > 0,
		changes = traffic.changes,
		jerky = traffic.jerky,
		triangles = sums.triangles / frames,
		drawCalls = sums.drawCalls / frames,
		drawers = {},
		interfaceCalls = sums.interfaceCalls / frames,
		interfaces = {},
		growing = if #readings == 3 then Memory.Steady(readings) else {},
		notes = notes,
	}
	if side.physicsMs >= Verdict.PHYSICS_MS then side.movers = moversNow() end
	if side.draws > 0 and Verdict.Drawn(side.triangles, side.drawCalls) >= 1 then side.drawers = Drawing.Places(Verdict.Drawn) end
	if side.draws > 0 and side.interfaceCalls >= Verdict.INTERFACE_CALLS then side.interfaces = interfacesNow() end
	return side
end

return Lag
