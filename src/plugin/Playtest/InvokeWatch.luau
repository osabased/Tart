--!strict

-- Starts a playtest that records RemoteFunction calls, from the edit window.
--
-- It works by logpoints set just before the start: they run from the game's first line, long before a plugin
-- loads there, and no script's text is ever touched. They stay until the test ends, because taking one back in
-- the edit window takes it out of the running test too.

local RunService = game:GetService("RunService")

local Breakpoints = require(script.Parent.Breakpoints)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local InvokePoints = require(script.Parent.InvokePoints)
local Query = require(script.Parent.Parent.Lib.Query)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Session = require(script.Parent.Session)
local Source = require(script.Parent.Parent.Exec.Source)

local InvokeWatch = {}

local MAX_NAMED = 10
-- What these hold is copied before it runs, and a breakpoint stays with the original.
local COPIED: { string } = { "StarterGui", "StarterPack", "StarterPlayer" }

local placed: Breakpoints.Breakpoints? = nil

local function some(items: { string }): string
	local shown = table.concat(items, "\n  ", 1, math.min(#items, MAX_NAMED))
	return if #items > MAX_NAMED then `{shown}\n  and {#items - MAX_NAMED} more` else shown
end

-- Takes back every logpoint still set. Safe to call at any time.
function InvokeWatch.Remove()
	if placed then placed.Clear() end
	placed = nil
end

local function whyUnreachable(instance: Instance): string?
	if instance:GetActor() then return "it runs in an Actor, where the debugger's behaviour is undefined" end
	for _, name in COPIED do
		if instance:IsDescendantOf(game:GetService(name :: any)) then return `{name} runs copies of its scripts, which a breakpoint doesn't reach` end
	end
	if instance:IsA("BaseScript") and instance:IsDescendantOf(game:GetService("ServerStorage")) then
		return "only copies of it can run, which a breakpoint doesn't reach"
	end
	return nil
end

-- Returns why not when the debugger didn't put it exactly there.
local function place(points: Breakpoints.Breakpoints, instance: Instance, point: InvokePoints.Point): string?
	local ok, result = pcall(points.Set, instance, { Line = point.line, LogMessage = point.message, ContinueExecution = true })
	if not ok then return tostring(result) end
	local line = result.Line or point.line
	if result.Verified == false then return result.Message or "Studio refused it" end
	return if line ~= point.line then `Studio moved it to line {line}` else nil
end

type Set = { onServer: number, onClient: number, notWatched: { string }, lines: number }

local function setAll(points: Breakpoints.Breakpoints): Set
	local set: Set = { onServer = 0, onClient = 0, notWatched = {}, lines = 0 }
	for _, instance in Query.Find(nil, "LuaSourceContainer") do
		local path = instance:GetFullName()
		local source = Source.Read(instance)
		if not source then
			table.insert(set.notWatched, `{path}: its source can't be read`)
			continue
		end
		local asset = string.match(source, "require%s*%(?%s*(%d%d%d+)")
		if asset then table.insert(set.notWatched, `{path}: any handler in the module it loads from asset {asset}`) end
		if not InvokePoints.Mentions(source) then continue end

		local plan = InvokePoints.Plan(source, path)
		local unreachable = if #plan.points > 0 then whyUnreachable(instance) else nil
		if unreachable then
			table.insert(set.notWatched, `{path}: {unreachable}`)
			continue
		end
		table.move(plan.notWatched, 1, #plan.notWatched, #set.notWatched + 1, set.notWatched)

		-- All or nothing for a script: a handler seen to start but not to return would mislead.
		local problem: string? = nil
		for _, point in plan.points do
			problem = place(points, instance, point)
			if problem then
				table.insert(set.notWatched, `{path}:{point.line}: the logpoint couldn't be set, so nothing in this script is watched: {problem}`)
				break
			end
		end
		if problem then
			points.Clear(instance)
			continue
		end
		set.onServer += plan.onServer
		set.onClient += plan.onClient
		set.lines += #plan.points
	end
	return set
end

local function start(points: Breakpoints.Breakpoints, players: number?, ready: boolean?, over: () -> ()): string
	local launch = Session.Like({ players = players, ready = ready, over = over })
	local failure = Session.Stop()
	if failure then error(failure, 0) end
	InvokeWatch.Remove()
	local stale: string? = Session.Refresh()
	if stale then error(stale, 0) end
	launch.refreshed = true

	placed = points
	local set = setAll(points)
	local notice = points.Notice()
	local missed = (if #set.notWatched > 0 then `\nNot watched:\n  {some(set.notWatched)}` else "") .. (if notice then `\n{notice}` else "")
	if set.lines == 0 then error(`no RemoteFunction handler here can be watched, so no playtest was started{missed}`, 0) end

	local launched = Session.Launch(launch)
	if launched.problem then error(launched.problem, 0) end
	return `Playtest running, with {set.onServer} OnServerInvoke and {set.onClient} OnClientInvoke handler(s) watched. `
		.. "tart.Remotes.Report() on the server or a client lists the calls. Of an inline handler only the parameters "
		.. "it declares are visible, and its result only where a return is plain names and constants. Copies made while "
		.. `the game runs aren't watched.{missed}`
end

-- `ready` as in Session.Launch.
export type Options = { ready: boolean? }

function InvokeWatch.Playtest(players: number?, options: Options?): string
	if not RunService:IsEdit() then error("this starts a playtest, so call it from edit", 0) end
	local ok, answer, done = false, nil :: any, false
	local scope = Scope.Current()
	-- Its own thread, so a caller that gives up or is cancelled can't leave the logpoints behind.
	task.spawn(function()
		local own = Scope.Root(Deadline.In(nil), 0)
		Scope.Adopt(own)
		-- Its own points, since the next watched test may have set others by the time this one is over.
		local points = Breakpoints.new()
		Scope.Cleanup(points.Clear)
		-- Shares its deadline, so a cancel still ends the wait.
		local inner: Scope.Scope? = nil
		if scope then
			Scope.Adopt(scope)
			-- What the caller does next isn't about this playtest.
			inner = Scope.Inner(scope.deadline)
			Scope.Adopt(inner :: Scope.Scope)
		end
		ok, answer = pcall(start, points, players, if options then options.ready else nil, function()
			Scope.Clean(own)
		end)
		if inner then Scope.Clean(inner) end
		if not ok then Scope.Clean(own) end
		done = true
	end)
	while not done do
		task.wait()
	end
	if not ok then error(answer, 0) end
	return answer
end

return InvokeWatch
