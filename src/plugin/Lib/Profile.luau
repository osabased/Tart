--!strict
--!optimize 2

-- MicroProfiler captures through LibMP (github.com/Roblox/libmp), and the reading of them.
--
-- LibMP is the user's module, not ours: it's a few hundred KB of Luau wrapping a WASM blob, so it
-- lives in the place (ReplicatedStorage.LibMP by convention) and this just finds and requires it.
-- The MicroProfiler is per process, so a capture sees every DataModel in that process -- run the
-- capture in the context whose scripts you're loading and the load shows up.
--
-- The last capture stays in `Profile.LastBuffer` so a run_luau snippet in the same context can
-- open it again with `tart.Profile.Session()` and dig deeper than the summary went.

local CollectionService = game:GetService("CollectionService")
local EncodingService = game:GetService("EncodingService")
local InsertService = game:GetService("InsertService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")

local Bridge = require(script.Parent.Parent.Bridge)
local CaptureLog = require(script.Parent.CaptureLog)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Failure = require(script.Parent.Parent.Exec.Failure)
local GameVm = require(script.Parent.Parent.Exec.GameVm)
local Sampler = require(script.Parent.Sampler)
local Samples = require(script.Parent.Samples)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Snippet = require(script.Parent.Parent.Exec.Snippet)

local Profile = {}

-- The Creator Store asset LibMP's README points at.
local LIBMP_ASSET_ID = 109009378620272
local MAX_FRAME_LIMIT = 256
local DEFAULT_TOP = 15
local DEFAULT_CALLS = 500
local DEFAULT_SECONDS = 2
local DEFAULT_WARMUP = 5
-- On top of a target's own seconds, for its setup, its warmup and one slow last call.
local SETUP_SECONDS = 30
local DEFAULT_FRAME_LIMIT = 128

Profile.LastBuffer = nil :: buffer?
-- How many of LastBuffer's newest frames belong to its window; older ones are an earlier window's.
Profile.LastFrames = nil :: number?
-- The Luau functions sampled during the last window, which needs no LibMP.
Profile.LastSamples = nil :: Samples.Samples?

export type TimerRow = {
	timerId: number,
	name: string,
	group: string,
	selfMs: number,
	inclusiveMs: number,
	count: number,
	maxMs: number,
	worstFrameMs: number,
	worstFrameId: number,
	worstFrameAbsoluteId: number,
}

export type FrameRow = {
	frameId: number,
	absoluteId: number,
	cpuMs: number,
	top: { { name: string, selfMs: number } },
}

export type Target = {
	label: string,
	setup: string,
	calls: number?,
	seconds: number?,
	perFrame: number?,
	warmup: number?,
}

export type HammerOptions = {
	vm: string?,
	-- What a plugin-VM setup sees as `tart`. Ignored for the game VM.
	env: any?,
	frameLimit: number?,
	top: number?,
	dump: boolean?,
	name: string?,
	-- Extra scope names to report alongside the targets' own labels.
	labels: { string }?,
	marker: Marker?,
}

-- Counts and timings taken during a window by something else (Lib/Marker.luau).
export type Marker = {
	Begin: () -> (),
	End: () -> (),
	Render: (samples: Samples.Samples?) -> string,
	Remove: () -> (),
	Notice: () -> string?,
}

-- One target's outcome: the load line's facts plus the capture's report.
export type Outcome = {
	label: string,
	calls: number,
	errors: number,
	seconds: number,
	allocatedKbPerCall: number,
	report: Report?,
	error: string?,
}

export type Report = {
	frames: number,
	spanMs: number,
	frameMeanMs: number,
	frameP95Ms: number,
	frameMaxMs: number,
	frameMaxId: number,
	frameMaxAbsoluteId: number,
	heapStartMb: number?,
	heapEndMb: number?,
	labels: { TimerRow },
	top: { TimerRow },
	spikes: { FrameRow },
	samples: Samples.Samples?,
}

local cached: any = nil

-- The LibMP ModuleScript in this place, if there is one.
function Profile.Find(): ModuleScript?
	local direct = ReplicatedStorage:FindFirstChild("LibMP")
	if direct and direct:IsA("ModuleScript") then
		return direct
	end
	return game:QueryDescendants("ModuleScript#LibMP")[1] :: ModuleScript?
end

-- Requires LibMP, once. Returns the module table or the reason there isn't one.
function Profile.LibMP(): (any?, string?)
	if cached then
		return cached, nil
	end
	local module = Profile.Find()
	if not module then
		return nil,
			"LibMP isn't in this place. Put the LibMP ModuleScript in ReplicatedStorage (Creator Store "
				.. `asset {LIBMP_ASSET_ID}, or github.com/Roblox/libmp/releases), or pass installLibMP = true.`
	end
	local ok, lib = pcall(require, module)
	if not ok then
		return nil, `LibMP failed to load: {lib}`
	end
	if type(lib) ~= "table" or type(lib.Control) ~= "table" then
		return nil, `{module:GetFullName()} loaded but doesn't look like LibMP`
	end
	if not lib.Control:IsBackendReady() then
		return nil,
			"LibMP loaded but the MicroProfiler backend isn't reachable from here (version mismatch, "
				.. "or this build of Studio doesn't expose it)"
	end
	cached = lib
	return lib, nil
end

-- Edit mode only: pulls the module off the Creator Store into ReplicatedStorage. Tagged excludeLOC
-- so count_lines doesn't report LibMP as the biggest script in the game.
function Profile.Install(): (ModuleScript?, string?)
	local existing = Profile.Find()
	if existing then
		return existing, nil
	end
	local ok, container = pcall(InsertService.LoadAsset, InsertService, LIBMP_ASSET_ID)
	if not ok then
		return nil, `couldn't insert LibMP from the Creator Store: {container}`
	end
	local module = container:FindFirstChildWhichIsA("ModuleScript", true)
	if not module then
		container:Destroy()
		return nil, "the LibMP asset didn't contain a ModuleScript"
	end
	module.Name = "LibMP"
	module.Parent = ReplicatedStorage
	CollectionService:AddTag(module, "excludeLOC")
	container:Destroy()
	cached = nil
	return module, nil
end

-- Turns the profiler on, runs `load`, and snapshots the last `frameLimit` frames. The buffer is
-- what everything else reads; the live session is never touched after this. Without LibMP there's no
-- buffer, but the load still runs and its functions are still sampled.
function Profile.Capture(frameLimit: number?, load: () -> ()): (buffer?, string?)
	Profile.LastSamples = nil
	local unsampled: string? = nil
	local function sampled(): (boolean, any)
		unsampled = Sampler.Start()
		-- A snippet can be stopped in the middle of this.
		local stop = if unsampled then nil else Scope.Owe(Sampler.Stop)
		local ran, problem = pcall(load :: any)
		if stop then stop() end
		return ran, problem
	end
	local function readSamples()
		Profile.LastSamples = if unsampled then Samples.Failed(unsampled) else Sampler.Read()
	end

	local lib, why = Profile.LibMP()
	if not lib then
		local ran, problem = sampled()
		readSamples()
		return nil, if ran then why else `the load errored: {problem}`
	end
	local control = lib.Control
	local limit = math.clamp(frameLimit or 128, 8, MAX_FRAME_LIMIT)

	control:EnableProfiler(true)
	control:SetFrameLimit(limit)
	control:EnableCapture(true)
	local frames = 0
	local frameCounter = RunService.Heartbeat:Connect(function()
		frames += 1
	end)
	-- Recording costs every frame it's on, and nothing reads it until the next window.
	local stop = Scope.Owe(function()
		frameCounter:Disconnect()
		control:EnableCapture(false)
	end)
	-- Two frames so the first frame of the load isn't also the frame the profiler woke up in.
	RunService.Heartbeat:Wait()
	RunService.Heartbeat:Wait()

	local ok, failure = sampled()

	-- The last call's scope closes in the frame after it ran.
	RunService.Heartbeat:Wait()
	stop()
	local captured, buf = pcall(function()
		return control:CaptureToBufferSync()
	end)
	readSamples()
	if not ok then
		return nil, `the load errored: {failure}`
	end
	if not captured or typeof(buf) ~= "buffer" then
		return nil, `CaptureToBufferSync failed: {buf}`
	end
	Profile.LastBuffer = buf
	Profile.LastFrames = math.min(frames, limit)
	return buf, nil
end

-- A fresh session over the last capture (or a buffer you pass). Dispose it when you're done.
function Profile.Session(buf: buffer?): (any?, string?)
	local lib, why = Profile.LibMP()
	if not lib then
		return nil, why
	end
	local source = buf or Profile.LastBuffer
	if not source then
		return nil, "nothing captured yet -- run profile_scripts first"
	end
	local session = lib.Session.OpenFromBuffer(source)
	if not session or not session:IsValid() then
		if session then
			session:Dispose()
		end
		return nil, "LibMP couldn't open the capture"
	end
	return session, nil
end

local function percentile(sorted: { number }, fraction: number): number
	if #sorted == 0 then
		return 0
	end
	return sorted[math.clamp(math.ceil(fraction * #sorted), 1, #sorted)]
end

-- Walks every CPU thread's log frame by frame and attributes each scope's time to the frame it ran
-- in -- the frame-local iteration from LibMP's own SKILL.md, plus a self-time pass on top, because
-- inclusive time makes every parent scope look as expensive as its slowest child.
-- `frames` reads only the newest N; defaults to LastFrames when `buf` is LastBuffer.
type AnalyzeOptions = { labels: { string }?, top: number?, frames: number? }

local function read(session: any, buf: buffer, settings: AnalyzeOptions): (Report?, string?)
	local tickToMs = session:FetchGlobalDesc().TickToMsCpu
	local frameMin = session:GetFrameIdMin()
	local frameMax = session:GetFrameIdMax()
	if frameMin == 0 and frameMax == 0 then
		if buf == Profile.LastBuffer then Profile.LastBuffer = nil end
		return nil, "the MicroProfiler recorded no frames (is Studio drawing, and the display on?)"
	end
	local windowFrames = settings.frames or (if buf == Profile.LastBuffer then Profile.LastFrames else nil)
	if windowFrames then
		frameMin = math.max(frameMin, frameMax - windowFrames + 1)
	end

	local frameDescs: { [number]: any } = {}
	local frameTimes: { number } = {}
	local spanMs = 0
	for id = frameMin, frameMax do
		local desc = session:FetchFrameDesc(id)
		frameDescs[id] = desc
		local ms = (desc.TickEndCpu - desc.TickStartCpu) * tickToMs
		table.insert(frameTimes, ms)
		spanMs += ms
	end

	-- Per timer totals, and per frame per timer so spikes can say what filled them.
	local rows: { [number]: TimerRow } = {}
	local selfByFrame: { [number]: { [number]: number } } = {}
	local inclByFrame: { [number]: { [number]: number } } = {}
	-- childAcc[thread][level] is how much of the scope currently open at that level went to its
	-- children, so self = inclusive - children when it closes.
	local childAcc: { [number]: { [number]: number } } = {}

	local function rowFor(timerId: number): TimerRow
		local known = rows[timerId]
		if known then
			return known
		end
		local desc = session:FetchTimerDesc(timerId)
		local groupOk, group = pcall(function()
			return session:FetchGroupDesc(desc.GroupId).GroupName
		end)
		local row: TimerRow = {
			timerId = timerId,
			name = desc.TimerName,
			group = if groupOk then group else "?",
			selfMs = 0,
			inclusiveMs = 0,
			count = 0,
			maxMs = 0,
			worstFrameMs = 0,
			worstFrameId = 0,
			worstFrameAbsoluteId = 0,
		}
		rows[timerId] = row
		return row
	end

	local function account(
		frameId: number,
		threadId: number,
		level: number,
		timerId: number,
		ms: number,
		closed: boolean
	)
		local acc = childAcc[threadId]
		if not acc then
			acc = {}
			childAcc[threadId] = acc
		end
		local children = acc[level + 1] or 0
		acc[level + 1] = 0
		acc[level] = (acc[level] or 0) + ms
		local selfMs = math.max(ms - children, 0)

		local row = rowFor(timerId)
		row.inclusiveMs += ms
		row.selfMs += selfMs
		if closed then
			row.count += 1
			if ms > row.maxMs then
				row.maxMs = ms
			end
		end

		local frameSelf = selfByFrame[frameId]
		if not frameSelf then
			frameSelf = {}
			selfByFrame[frameId] = frameSelf
			inclByFrame[frameId] = {}
		end
		frameSelf[timerId] = (frameSelf[timerId] or 0) + selfMs
		local frameIncl = inclByFrame[frameId]
		frameIncl[timerId] = (frameIncl[timerId] or 0) + ms
	end

	CaptureLog.Walk(session, buf, frameDescs, frameMin, frameMax, {
		Scope = function(frameId, threadId, level, timerId, ticks, isClosed)
			account(frameId, threadId, level, timerId, ticks * tickToMs, isClosed)
		end,
		ThreadEnd = function(threadId)
			-- Whatever is still open starts the next frame with no children counted against it.
			childAcc[threadId] = nil
		end,
	})

	-- Worst single frame for every timer, by inclusive time -- that's the number that maps to a
	-- hitch a player felt.
	for frameId, perTimer in inclByFrame do
		local desc = frameDescs[frameId]
		for timerId, ms in perTimer do
			local row = rows[timerId]
			if ms > row.worstFrameMs then
				row.worstFrameMs = ms
				row.worstFrameId = frameId
				row.worstFrameAbsoluteId = desc.FrameAbsoluteId
			end
		end
	end

	local all: { TimerRow } = {}
	for _, row in rows do
		table.insert(all, row)
	end
	table.sort(all, function(a, b)
		return a.selfMs > b.selfMs
	end)

	local wanted: { [string]: boolean } = {}
	for _, label in settings.labels or ({} :: { string }) do
		wanted[label] = true
	end
	-- The engine files debug.profilebegin scopes under "::label".
	local labels: { TimerRow } = {}
	for _, row in all do
		if wanted[row.name] or wanted[string.gsub(row.name, "^::", "")] then
			table.insert(labels, row)
		end
	end

	local top: { TimerRow } = {}
	for index = 1, math.min(settings.top or DEFAULT_TOP, #all) do
		top[index] = all[index]
	end

	-- The three slowest frames and what filled them.
	local order = {}
	for id = frameMin, frameMax do
		table.insert(order, id)
	end
	table.sort(order, function(a, b)
		return frameTimes[a - frameMin + 1] > frameTimes[b - frameMin + 1]
	end)
	local spikes: { FrameRow } = {}
	for index = 1, math.min(3, #order) do
		local frameId = order[index]
		local perTimer = selfByFrame[frameId] or ({} :: { [number]: number })
		local filled = {}
		for timerId, ms in perTimer do
			table.insert(filled, { name = rows[timerId].name, selfMs = ms })
		end
		table.sort(filled, function(a, b)
			return a.selfMs > b.selfMs
		end)
		for trim = #filled, 5, -1 do
			filled[trim] = nil
		end
		table.insert(spikes, {
			frameId = frameId,
			absoluteId = frameDescs[frameId].FrameAbsoluteId,
			cpuMs = frameTimes[frameId - frameMin + 1],
			top = filled,
		})
	end

	local heapStart, heapEnd
	local heapId = session:FindCounterId("**/Luau/heap", false)
	if heapId ~= 0 then
		local samples = session:FetchCounterSamples(heapId)
		if #samples > 0 then
			heapStart = samples[1].Value / (1024 * 1024)
			heapEnd = samples[#samples].Value / (1024 * 1024)
		end
	end

	local sorted = table.clone(frameTimes)
	table.sort(sorted)
	local worst = order[1]

	return {
		frames = #frameTimes,
		spanMs = spanMs,
		frameMeanMs = spanMs / #frameTimes,
		frameP95Ms = percentile(sorted, 0.95),
		frameMaxMs = frameTimes[worst - frameMin + 1],
		frameMaxId = worst,
		frameMaxAbsoluteId = frameDescs[worst].FrameAbsoluteId,
		heapStartMb = heapStart,
		heapEndMb = heapEnd,
		labels = labels,
		top = top,
		spikes = spikes,
		samples = if buf == Profile.LastBuffer then Profile.LastSamples else nil,
	},
		nil
end

function Profile.Analyze(buf: buffer, options: AnalyzeOptions?): (Report?, string?)
	local session, why = Profile.Session(buf)
	if not session then
		return nil, why
	end
	local ok: boolean, report: any, problem: string? = pcall(read, session, buf, options or {})
	session:Dispose()
	if not ok then
		error(report, 0)
	end
	return report, problem
end

function Profile.Summarise(report: Report): string
	local lines = {
		string.format(
			"capture: %d frames over %.0fms -- CPU frame mean %.2fms, p95 %.2fms, max %.2fms (frame %d, which Studio's MicroProfiler calls %d)",
			report.frames,
			report.spanMs,
			report.frameMeanMs,
			report.frameP95Ms,
			report.frameMaxMs,
			report.frameMaxId,
			report.frameMaxAbsoluteId
		),
	}
	if report.heapStartMb and report.heapEndMb then
		table.insert(
			lines,
			string.format("Luau heap: %.1f MB -> %.1f MB (%+.1f)", report.heapStartMb, report.heapEndMb, report.heapEndMb - report.heapStartMb)
		)
	end

	-- Each list says once what its numbers are.
	if #report.labels > 0 then
		table.insert(lines, "\nyour labels, with what they call, in ms: total (runs, average, longest), most in one frame")
		for _, row in report.labels do
			local average = if row.count > 0 then row.inclusiveMs / row.count else 0
			table.insert(
				lines,
				string.format("  %s: %.2f (%d, %.3f, %.2f), %.2f in frame %d", row.name, row.inclusiveMs, row.count, average, row.maxMs, row.worstFrameMs, row.worstFrameId)
			)
		end
	end

	table.insert(lines, `\ntop {#report.top} scopes by self time, all CPU threads, in ms: self (with what they call, runs, longest)`)
	for _, row in report.top do
		table.insert(lines, string.format("  %.2f (%.2f, %d, %.2f) %s [%s]", row.selfMs, row.inclusiveMs, row.count, row.maxMs, row.name, row.group))
	end

	table.insert(lines, "\nslowest frames and what filled them, self time in ms")
	for _, frame in report.spikes do
		local parts = {}
		for _, entry in frame.top do
			table.insert(parts, string.format("%s %.2f", entry.name, entry.selfMs))
		end
		table.insert(lines, string.format("  frame %d: %.2f -- %s", frame.frameId, frame.cpuMs, table.concat(parts, ", ")))
	end

	if report.samples then
		table.insert(lines, "")
		table.insert(lines, Samples.Render(report.samples))
	end
	return table.concat(lines, "\n")
end

-- The load loop as source, so it runs in whichever VM the setup asks for. The setup starts on line 1, so an error
-- in it names its own line.
local function loadSource(target: Target): string
	local calls = target.calls or DEFAULT_CALLS
	local seconds = target.seconds or DEFAULT_SECONDS
	local perFrame = target.perFrame or math.max(1, math.ceil(calls / (seconds * 60)))
	local warmup = target.warmup or DEFAULT_WARMUP
	return string.format(
		[[local function setup() %s
end
local RunService = game:GetService("RunService")
local label = %q
local fn = setup()
if type(fn) ~= "function" then
	error("setup must return a function, it returned " .. typeof(fn), 0)
end
for _ = 1, %d do
	pcall(fn, 0)
end
local made, errors, firstError = 0, 0, nil
local allocatedKb = 0
local inFrame = 0
local started = os.clock()
local deadline = started + %s
while made < %d and os.clock() < deadline do
	made += 1
	local heapBefore = collectgarbage("count")
	debug.setmemorycategory(label)
	debug.profilebegin(label)
	local passed, failure = pcall(fn, made)
	debug.profileend()
	debug.resetmemorycategory()
	local grew = collectgarbage("count") - heapBefore
	if grew > 0 then
		allocatedKb += grew
	end
	if not passed then
		errors += 1
		if errors == 1 then
			firstError = failure
		end
	end
	inFrame += 1
	if inFrame >= %d then
		inFrame = 0
		RunService.Heartbeat:Wait()
	end
end
return {
	calls = made,
	errors = errors,
	firstError = firstError,
	seconds = os.clock() - started,
	allocatedKbPerCall = if made > 0 then allocatedKb / made else 0,
}
]],
		target.setup,
		target.label,
		warmup,
		tostring(seconds),
		calls,
		perFrame
	)
end

local function runLoad(target: Target, vm: string?, env: any?): (any?, string?)
	local source = loadSource(target)
	local limit = (target.seconds or DEFAULT_SECONDS) + SETUP_SECONDS
	local request: Snippet.Request = { code = source, deadline = Deadline.Within(Scope.Deadline(), limit), format = "json" }
	local outcome: Snippet.Outcome
	if vm == "plugin" then
		request.env = env
		outcome = Snippet.Run(request)
	else
		outcome = GameVm.Snippet(request)
	end
	if not outcome.ok then
		return nil, outcome.text
	end
	local data: any = outcome.data
	if data.errors > 0 then
		data.firstError = Failure.Text(data.firstError)
	end
	return data, nil
end

local function safeName(name: string): string
	return (string.gsub(name, "[^%w_%-]", "_"):sub(1, 48))
end

-- Has the server write the capture to disk. Returns the line to report.
local function postDump(capture: buffer, name: string): string
	local posted, outcome = Bridge.Post({
		kind = "gprx",
		name = name,
		data = buffer.tostring(EncodingService:Base64Encode(capture)),
	})
	return if posted then outcome else `dump failed: {outcome} (a lower frameLimit makes it smaller)`
end

local function marked(marker: Marker?, load: () -> ()): () -> ()
	return function()
		if marker then marker.Begin() end
		load()
		if marker then marker.End() end
	end
end

-- What a window without a MicroProfiler capture still says.
local function withoutCapture(why: string?): (string, boolean)
	local samples = Profile.LastSamples
	local text = `no MicroProfiler capture: {why}`
	if not samples then return text, false end
	return `{text}\n{Samples.Render(samples)}`, samples.problem == nil
end

-- Runs every target under its own capture, one after another, and hands back the report text for
-- all of them. This is what profile_scripts does in the playtest; a timeline `server` event calls
-- it directly as tart.Profile.Hammer so old-vs-new plus the output check fit in one run.
function Profile.Hammer(targets: { Target }, options: HammerOptions?): (string, boolean, { [string]: Outcome })
	local settings: HammerOptions = options or {}
	local outcomes: { [string]: Outcome } = {}
	local labels: { string } = {}
	for _, target in targets do
		table.insert(labels, target.label)
	end
	for _, label in settings.labels or ({} :: { string }) do
		table.insert(labels, label)
	end

	local prefix = safeName(settings.name or os.date("%Y%m%d-%H%M%S"))
	local parts = {}
	local failed = false

	for _, target in targets do
		if Deadline.Cancelled(Scope.Deadline()) then
			table.insert(parts, `{target.label} and what follows didn't run: the call was cancelled`)
			return table.concat(parts, "\n\n"), true, outcomes
		end
		local loadResult: any = nil
		local loadProblem: string? = nil
		local buf, why = Profile.Capture(settings.frameLimit or DEFAULT_FRAME_LIMIT, marked(settings.marker, function()
			loadResult, loadProblem = runLoad(target, settings.vm, settings.env)
		end))
		if not loadResult and not loadProblem then loadProblem = why end

		local outcome: Outcome = {
			label = target.label,
			calls = 0,
			errors = 0,
			seconds = 0,
			allocatedKbPerCall = 0,
		}
		outcomes[target.label] = outcome

		local header = { `== {target.label} ==` }
		if loadProblem then
			outcome.error = `load failed: {loadProblem}`
			table.insert(header, outcome.error :: string)
			failed = true
		else
			outcome.calls = loadResult.calls
			outcome.errors = loadResult.errors
			outcome.seconds = loadResult.seconds
			outcome.allocatedKbPerCall = loadResult.allocatedKbPerCall
			local line = string.format(
				"%d calls in %.2fs, ~%.1f KB allocated per call",
				loadResult.calls,
				loadResult.seconds,
				outcome.allocatedKbPerCall
			)
			if loadResult.errors > 0 then
				line ..= ` -- {loadResult.errors} errored, first: {loadResult.firstError}`
			end
			table.insert(header, line)
		end

		if settings.marker and not loadProblem then
			table.insert(header, settings.marker.Render(Profile.LastSamples))
		end
		if not buf then
			local text, sampled = withoutCapture(why)
			table.insert(header, text)
			table.insert(parts, table.concat(header, "\n"))
			failed = failed or not sampled
			continue
		end

		local report, analyzeProblem = Profile.Analyze(buf, { labels = labels, top = settings.top })
		if report then
			outcome.report = report
			table.insert(header, Profile.Summarise(report))
			if settings.dump ~= false then table.insert(header, postDump(buf, `{prefix}-{safeName(target.label)}`)) end
		else
			local text, sampled = withoutCapture(analyzeProblem)
			table.insert(header, text)
			failed = failed or not sampled
		end

		table.insert(parts, table.concat(header, "\n"))
	end

	return table.concat(parts, "\n\n"), failed, outcomes
end

-- The label's own row in a report, with or without the engine's "::" prefix.
local function labelRow(report: Report, label: string): TimerRow?
	for _, row in report.labels do
		if row.name == label or row.name == `::{label}` then
			return row
		end
	end
	return nil
end

export type Delta = {
	-- Fractions: 0.4 means "new is 40% of old", so under 1 is faster/smaller.
	perCall: number?,
	worstFrame: number?,
	frameP95: number,
	heap: number?,
	allocation: number?,
	text: string,
	-- True when nothing got worse, failures included, and something got meaningfully better.
	better: boolean,
}

local function ratio(after: number, before: number): number?
	if before <= 0 then
		return nil
	end
	return after / before
end

local function pct(fraction: number?): string
	if not fraction then
		return "n/a"
	end
	return string.format("%+.0f%%", (fraction - 1) * 100)
end

-- Two outcomes from the same Hammer call, old against new. Everything is a ratio so a timeline
-- assertion can say `ctx.delta.worstFrame < 0.8` and mean it.
function Profile.Compare(old: Outcome, new: Outcome): Delta
	local oldReport, newReport = old.report, new.report
	local oldRow = if oldReport then labelRow(oldReport, old.label) else nil
	local newRow = if newReport then labelRow(newReport, new.label) else nil

	local perCall
	if oldRow and newRow and oldRow.count > 0 and newRow.count > 0 then
		perCall = ratio(newRow.inclusiveMs / newRow.count, oldRow.inclusiveMs / oldRow.count)
	end
	local worstFrame = if oldRow and newRow then ratio(newRow.worstFrameMs, oldRow.worstFrameMs) else nil
	local frameP95 = if oldReport and newReport then ratio(newReport.frameP95Ms, oldReport.frameP95Ms) else nil
	local heap
	if oldReport and newReport and oldReport.heapStartMb and newReport.heapStartMb then
		local oldGrowth = (oldReport.heapEndMb :: number) - oldReport.heapStartMb
		local newGrowth = (newReport.heapEndMb :: number) - newReport.heapStartMb
		heap = if oldGrowth > 0.05 then newGrowth / oldGrowth else nil
	end
	local allocation = ratio(new.allocatedKbPerCall, old.allocatedKbPerCall)

	-- Code that stopped early did less, which every number here would call an improvement.
	local function failure(outcome: Outcome): string?
		if outcome.error then return `{outcome.label} didn't run: {outcome.error}` end
		return if outcome.errors > 0 then `{outcome.label}: {outcome.errors} of {outcome.calls} calls errored` else nil
	end
	local failures: { string } = {}
	for _, outcome in { old, new } do
		local failed = failure(outcome)
		if failed then table.insert(failures, failed) end
	end

	local worse = (perCall or 1) > 1.05 or (worstFrame or 1) > 1.1 or (allocation or 1) > 1.25
	local gained = (perCall or 1) < 0.85 or (worstFrame or 1) < 0.85 or (allocation or 1) < 0.75
	local lines = {
		`{old.label} -> {new.label}:`,
		`  per call    {pct(perCall)}` .. (if oldRow and newRow
			then string.format(
				"  (%.3fms -> %.3fms)",
				oldRow.inclusiveMs / math.max(oldRow.count, 1),
				newRow.inclusiveMs / math.max(newRow.count, 1)
			)
			else ""),
		`  worst frame {pct(worstFrame)}` .. (if oldRow and newRow
			then string.format("  (%.2fms -> %.2fms)", oldRow.worstFrameMs, newRow.worstFrameMs)
			else ""),
		`  frame p95   {pct(frameP95)}`,
		`  allocation  {pct(allocation)}`
			.. string.format("  (%.1f KB -> %.1f KB per call)", old.allocatedKbPerCall, new.allocatedKbPerCall),
		`  heap growth {pct(heap)}`,
		if #failures > 0
			then `  verdict: none, the two didn't do the same work. {table.concat(failures, "; ")}`
			elseif worse then "  verdict: REGRESSION on at least one axis"
			elseif gained then "  verdict: better"
			elseif not perCall then "  verdict: none, since time wasn't measured (that needs a MicroProfiler capture of both)"
			else "  verdict: no meaningful change",
	}
	return {
		perCall = perCall,
		worstFrame = worstFrame,
		frameP95 = frameP95 or 1,
		heap = heap,
		allocation = allocation,
		text = table.concat(lines, "\n"),
		better = gained and not worse and #failures == 0,
	}
end

-- A capture of whatever the game is doing on its own for `seconds` -- the real-load baseline.
-- Nothing is hammered; whatever drives the game (the user, a client timeline event walking and
-- firing remotes) is the load. Returns the report text and the report.
export type ObserveOptions = {
	frameLimit: number?,
	top: number?,
	labels: { string }?,
	dump: boolean?,
	name: string?,
	marker: Marker?,
}

function Profile.Observe(seconds: number?, options: ObserveOptions?): (string, Report?)
	local settings: ObserveOptions = options or {}
	local hold = math.max(seconds or 3, 0.1)
	local held = false
	local buf, why = Profile.Capture(settings.frameLimit or MAX_FRAME_LIMIT, marked(settings.marker, function()
		Scope.Wait(hold)
		held = true
	end))
	local title = `== observed {string.format("%.1f", hold)}s of the game as it runs ==\n`
	if held and settings.marker then title ..= `{settings.marker.Render(Profile.LastSamples)}\n\n` end
	if not buf then
		return title .. withoutCapture(why), nil
	end
	local report, problem = Profile.Analyze(buf, { labels = settings.labels, top = settings.top or 25 })
	if not report then
		return title .. withoutCapture(problem), nil
	end
	local text = title .. Profile.Summarise(report)
	if settings.dump then
		text ..= "\n" .. postDump(buf, `{safeName(settings.name or os.date("%Y%m%d-%H%M%S"))}-observe`)
	end
	return text, report
end

return Profile
