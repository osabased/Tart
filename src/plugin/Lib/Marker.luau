--!strict

-- Counts calls and times line ranges in the running game without changing or restarting it: a breakpoint on
-- each line that never stops, whose condition reports to Lib/Marks.luau. Sampling can't count, so this does.

local Deadline = require(script.Parent.Parent.Exec.Deadline)
local GameVm = require(script.Parent.Parent.Exec.GameVm)
local Names = require(script.Parent.Parent.Exec.Names)
local Breakpoints = require(script.Parent.Parent.Playtest.Breakpoints)
local InvokePoints = require(script.Parent.Parent.Playtest.InvokePoints)
local MarkLines = require(script.Parent.MarkLines)
local Marks = require(script.Parent.Marks)
local Path = require(script.Parent.Parent.Path)
local Profile = require(script.Parent.Profile)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Samples = require(script.Parent.Samples)

export type Section = { script: string, fromLine: number, toLine: number, label: string }

type Watched = { path: string, instance: Instance, entries: { { entry: MarkLines.Entry, id: number? } } }
type Timed = { label: string, id: number?, why: string?, returnsAt: number?, inlines: string? }
type Spot = { line: number, last: number, op: number, failed: (why: string) -> () }

local GAME_SECONDS = 10
local MAX_MARKS = 300
local MAX_IDLE_NAMES = 12

local Marker = {}

local function inGame(method: string, ...: any): any
	return GameVm.Call(Deadline.In(GAME_SECONDS), "Marks", method, ...)
end

local function read(path: string): (any, string)
	local instance: any, why = Path.ResolveRunning(path)
	if not instance then error(why, 0) end
	if not instance:IsA("LuaSourceContainer") then error(`{path} is a {instance.ClassName}, not a script`, 0) end
	if instance:GetActor() then error(`{path} runs in an Actor, whose VM Tart can't count in; its functions are still sampled`, 0) end
	return instance, instance.Source
end

-- As the script profiler names it, which writes [LocalPlayer] for the player.
local function sampledName(name: string): string
	return (string.gsub(name, "^Players%.[^%.]+%.", "Players.[LocalPlayer]."))
end

-- One breakpoint fits on a line, so everything on it shares that one.
-- `taken` lines have a logpoint that watches RemoteFunction calls, which a breakpoint there would replace.
local function place(points: Breakpoints.Breakpoints, instance: Instance, spots: { Spot }, taken: { [number]: boolean })
	local ops: { [number]: { number } } = {}
	local function set(line: number): any
		return points.Set(instance, {
			Line = line,
			Condition = string.format(Marks.Condition, table.concat(ops[line] :: any, ", ")),
			ContinueExecution = true,
		})
	end
	for _, spot in spots do
		local line = spot.line
		local isTaken = false
		for candidate = line, spot.last do
			isTaken = isTaken or taken[candidate] == true
		end
		if isTaken then
			spot.failed("Remotes.Playtest watches a call there, and Remotes.Report has it")
			continue
		end
		ops[line] = ops[line] or {}
		table.insert(ops[line], spot.op)
		local result = set(line)
		if result.Verified and result.Line == line then continue end

		table.remove(ops[line])
		local moved: number? = if result.Verified and result.Line > line and result.Line <= spot.last then result.Line else nil
		points.Remove(instance, result.Line or line)
		if #ops[line] == 0 then ops[line] = nil :: any end
		if moved then
			ops[moved] = ops[moved] or {}
			table.insert(ops[moved], spot.op)
			set(moved)
		else
			-- The slide may have replaced a mark that was already there.
			if ops[result.Line] then set(result.Line) end
			spot.failed(result.Message or `line {line} has no code a breakpoint can sit on`)
		end
	end
end

local function listNames(lines: { string }, what: string, names: { string })
	if #names > 0 then table.insert(lines, `  {what}: {Names.Some(names, MAX_IDLE_NAMES)}`) end
end

local function renderFunctions(script: Watched, tallies: { Marks.Tally }, samples: Samples.Samples?): string
	local name = sampledName(script.instance:GetFullName())
	local sampled: { [number]: Samples.Function } = {}
	local rowsOf: { Samples.Function } = if samples then samples.functions else {}
	for _, row in rowsOf do
		if row.script and sampledName(row.script) == name then sampled[row.line :: number] = row end
	end

	local rows: { { calls: number?, total: number, text: string } } = {}
	local idle: { string } = {}
	local uncounted: { string } = {}
	local hasUnseen = false
	for _, item in script.entries do
		local entry = item.entry
		local calls: number? = if item.id then tallies[item.id].count else nil
		local row = sampled[entry.line]
		if not row and (calls or 0) == 0 then
			table.insert(if calls then idle else uncounted, `{entry.name}:{entry.line}`)
			continue
		end
		local total = if row then row.totalMs else 0
		local each = if calls and calls > 0 and row then string.format("%.3f", total / calls) else "-"
		-- Time without calls means the breakpoint didn't work, or a call that was already running.
		local isUnseen = samples ~= nil and not samples.problem and not row and entry.isLocal == true
		hasUnseen = hasUnseen or isUnseen
		local counted = if calls then tostring(calls) else `? ({entry.why})`
		table.insert(rows, {
			calls = calls,
			total = total,
			text = string.format("  %s  %.1f  %.1f  %s  %s:%d", counted, total, if row then row.ownMs else 0, each, entry.name, entry.line) .. (if isUnseen then " *" else ""),
		})
	end
	table.sort(rows, function(a, b)
		if a.total ~= b.total then return a.total > b.total end
		return (a.calls or 0) > (b.calls or 0)
	end)

	local lines = { `{script.path}: calls (counted), ms with calls and own ms (sampled), ms per call` }
	for _, row in rows do
		table.insert(lines, row.text)
	end
	if hasUnseen then table.insert(lines, "  * never sampled: too quick, or Luau inlined it, and then its caller's time includes it") end
	listNames(lines, "never called", idle)
	listNames(lines, "can't be counted, and no sample caught them", uncounted)
	return table.concat(lines, "\n")
end

local function renderSection(timed: Timed, tallies: { Marks.Tally }): string
	if not timed.id then return `  {timed.label}: not timed, {timed.why}` end
	local tally = tallies[timed.id]
	local line = if tally.count > 0
		then string.format(
			"  %s: %d runs, total %.2fms, avg %.3fms, max %.2fms, worst frame %.2fms",
			timed.label,
			tally.count,
			tally.total,
			tally.total / tally.count,
			tally.max,
			tally.worstFrame
		)
		else `  {timed.label}: never ran to its end`
	if tally.unfinished > 0 then
		local early = if timed.returnsAt then `returned (line {timed.returnsAt} can)` else "yielded"
		line ..= `; {tally.unfinished} more {early} or errored before the end, untimed`
		if tally.count == 0 and timed.inlines then line ..= `, or Luau inlined {timed.inlines} into its caller, where that end can't be seen` end
	end
	return line
end

-- Places the marks. Raises when a script or a range can't be found; Remove takes everything back out.
function Marker.Place(scripts: { string }, sections: { Section }): Profile.Marker
	local points = Breakpoints.new()
	local count = 0
	local watched: { Watched } = {}
	local timedSections: { Timed } = {}
	local spots: { [Instance]: { Spot } } = {}

	local function add(instance: Instance, spot: Spot)
		spots[instance] = spots[instance] or {}
		table.insert(spots[instance], spot)
	end

	for _, path in scripts do
		local instance, source = read(path)
		local script: Watched = { path = path, instance = instance, entries = {} }
		table.insert(watched, script)
		for _, entry in MarkLines.Functions(source) do
			local item: { entry: MarkLines.Entry, id: number? } = { entry = entry }
			table.insert(script.entries, item)
			if not entry.at then continue end
			if count >= MAX_MARKS then
				entry.why = `past the first {MAX_MARKS} marks`
				continue
			end
			count += 1
			item.id = count
			add(instance, {
				line = entry.at,
				last = entry.last :: number,
				op = Marks.Count(count),
				failed = function(why)
					item.id = nil
					entry.why = why
				end,
			})
		end
	end

	for _, section in sections do
		local instance, source = read(section.script)
		local range, why = MarkLines.Section(source, section.fromLine, section.toLine)
		local timed: Timed = { label = section.label, why = why }
		table.insert(timedSections, timed)
		if not range then continue end
		count += 1
		timed.id = count
		timed.returnsAt = range.returnsAt
		timed.inlines = range.inlines
		local function failed(reason: string)
			timed.id = nil
			timed.why = reason
		end
		add(instance, { line = range.from, last = range.from, op = Marks.Start(count), failed = failed })
		add(instance, { line = range.stop, last = range.stopLast, op = Marks.Stop(count), failed = failed })
		for _, line in range.afterCalls do
			add(instance, { line = line, last = line, op = Marks.Stop(count), failed = function() end })
		end
	end

	local tallies: { Marks.Tally } = {}
	local marker = { Notice = points.Notice }

	marker.Remove = Scope.Owe(function()
		points.Clear()
		pcall(inGame, "Close")
	end)

	function marker.Begin()
		inGame("Take")
	end

	function marker.End()
		tallies = inGame("Take")
	end

	function marker.Render(samples: Samples.Samples?): string
		local parts: { string } = {}
		if #timedSections > 0 then
			local lines = { "your sections, timed from breakpoint to breakpoint:" }
			for _, timed in timedSections do
				table.insert(lines, renderSection(timed, tallies))
			end
			table.insert(parts, table.concat(lines, "\n"))
		end
		for _, script in watched do
			table.insert(parts, renderFunctions(script, tallies, samples))
		end
		return table.concat(parts, "\n\n")
	end

	local isWatched = inGame("Open", count)
	local ok, problem = pcall(function()
		for instance, wanted in spots do
			local taken: { [number]: boolean } = {}
			local source = if isWatched then (instance :: any).Source else ""
			if InvokePoints.Mentions(source) then
				for _, point in InvokePoints.Plan(source, "").points do
					taken[point.line] = true
				end
			end
			place(points, instance, wanted, taken)
		end
	end)
	if not ok then
		marker.Remove()
		error(`couldn't set breakpoints: {problem}`, 0)
	end
	return marker
end

return Marker
