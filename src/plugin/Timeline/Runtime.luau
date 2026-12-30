--!strict

-- The two halves of running a timeline inside one DataModel: the shared context, and the clock.
--
-- plain reads use the latest broadcast. Await synchronizes with a write from another peer

local Bridge = require(script.Parent.Parent.Bridge)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local EitherWay = require(script.Parent.Parent.Exec.EitherWay)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Tables = require(script.Parent.Tables)

local Runtime = {
	-- What a part reports when an event has noted what went wrong.
	EVENT_FAILED = "event failed",
}

export type Event = {
	at: number,
	blocking: boolean?,
	label: string?,
	run: (ctx: any, tart: any) -> (),
}

local DEFAULT_AWAIT = 5

-- `where` names this context in the write log: "plugin", "server", "client 2". The second result sends what code changed
-- in place in the tables it holds. An assignment and each method do that first, so others hear of things in their order.
function Runtime.Context(where: string, snapshot: { [string]: any }?): (any, () -> ())
	local methods = {}
	local tables = Tables.New(function(key: string, value: any, was: any)
		Bridge.CtxSet(key, value, where, was)
	end, function(key: string, problem: any)
		Bridge.CtxNote(`[{where}] what was changed in ctx.{key} is lost: {problem}`)
	end)

	-- Blocks until another context sets `key`. This is what turns a racy read into something the
	-- payload declares rather than a coin flip, and a miss is recorded -- so an assertion that fails
	-- because the value never arrived says so, instead of quietly reading nil.
	function methods.Await(key: string, timeout: number?): any
		tables.Send()
		local limit = timeout or DEFAULT_AWAIT
		local value = Bridge.CtxAwait(key, limit)
		if value ~= nil then
			tables.Hold(key, value)
			return value
		end
		Bridge.CtxNote(`[{where}] Await("{key}") gave up after {limit}s`)
		return nil
	end

	function methods.Note(text: string)
		tables.Send()
		Bridge.CtxNote(`[{where}] {text}`)
	end

	function methods.Snapshot(): { [string]: any }
		tables.Send()
		local held = Bridge.CtxSnapshot()
		return if held then held.values else {}
	end

	local callable: { [string]: any } = {}
	local ctx: any = setmetatable({}, {
		__index = function(_: any, key: string): any
			if callable[key] then return callable[key] end
			if snapshot then return snapshot[key] end
			local value = Bridge.CtxRead(key)
			tables.Hold(key, value)
			return value
		end,
		__newindex = function(_: any, key: string, value: any)
			if snapshot then
				Bridge.CtxSet(key, value, where)
				snapshot[key] = value
				return
			end
			local isHeld = type(value) == "table" and tables.Has(key, value)
			tables.Send()
			-- `table.insert(t, x) ctx.list = t` is one change of the list, not a new one that takes the others' away.
			if isHeld and Bridge.CtxRead(key) == value then return end
			Bridge.CtxSet(key, value, where)
			tables.Hold(key, value)
		end,
	})
	EitherWay(ctx, methods, callable)
	return ctx, tables.Send
end

-- How late an event may fire before it's worth mentioning. A frame of slop is normal; a tenth of
-- a second means something before it ran long.
local OVERRUN = 0.1

-- What an event set off gets this long to show.
local TRAILING_SECONDS = 1

-- How often tables that code still holds are looked at, for what handlers change in them after their event. Looking may
-- take this share of the time.
local LOOK_SECONDS = 0.1
local LOOK_SHARE = 0.02

-- What is left of the time for a blocking event that never returns, to still give back what the others did.
local ENDING_SECONDS = 5

export type Ending = {
	-- From the start. Without `parts` the run lasts exactly this long, with them at most.
	duration: number,
	-- How many contexts this timeline has, when it ends once every event in all of them has returned.
	parts: number?,
	origin: string,
	-- Sends what events changed in place in ctx.
	send: () -> (),
}

-- Fires each event when its time comes, then holds until its ending so trailing effects land. A
-- yielding event never delays the next one unless it asked to with `blocking`, which is what a
-- setup step wants. Running late is recorded rather than silently shifting everything after it. The second result is when
-- the last event was over, from the start, and nil if one wasn't.
function Runtime.Run(events: { Event }, ctx: any, tart: any, ending: Ending, note: (string) -> ()): (boolean, number?)
	local succeeded: boolean = true
	-- table.sort may swap equals, and events of one time go in the order given.
	local place: { [Event]: number } = {}
	for index, event in events do
		place[event] = index
	end
	table.sort(events, function(a, b)
		return if a.at ~= b.at then a.at < b.at else place[a] < place[b]
	end)

	local started = os.clock()
	local overAt = 0
	local unfinished = 0
	local function fire(event: Event)
		unfinished += 1
		local ok, err = pcall(event.run, ctx, tart)
		ending.send()
		unfinished -= 1
		overAt = os.clock() - started
		if not ok then
			succeeded = false
			local label = if event.label then ` ({event.label})` else ""
			note(`event at {event.at}s{label} failed: {err}`)
		end
	end

	local function left(): number
		return ending.duration - (os.clock() - started)
	end
	local allowed = Deadline.Send(Scope.Deadline())
	local lastAt = if allowed then started + allowed.left - ENDING_SECONDS else math.huge
	local looking = Scope.Task.spawn(function()
		while true do
			local before = os.clock()
			ending.send()
			task.wait(math.max(LOOK_SECONDS, (os.clock() - before) / LOOK_SHARE))
		end
	end)

	for index, event in events do
		if started + event.at > lastAt then
			note(`{#events - index + 1} event(s) from {event.at}s on never started: the call's time was over`)
			succeeded = false
			break
		end
		local elapsed = os.clock() - started
		if event.at > elapsed then
			task.wait(event.at - elapsed)
		elseif elapsed - event.at > OVERRUN then
			note(`event at {event.at}s fired {string.format("%.2f", elapsed - event.at)}s late`)
		end

		local thread = Scope.Task.spawn(fire, event)
		if not event.blocking then continue end
		while coroutine.status(thread) ~= "dead" and os.clock() < lastAt do
			task.wait()
		end
		if coroutine.status(thread) ~= "dead" and index < #events then
			note(`the blocking event at {event.at}s never returned, so {#events - index} event(s) after it never started`)
			succeeded = false
			break
		end
	end

	if ending.parts then
		while unfinished > 0 and left() > 0 do
			task.wait()
		end
		local isAlone = ending.parts == 1
		if unfinished == 0 and (isAlone or Bridge.CtxMeet(ending.origin, ending.parts, math.max(left(), 0))) then
			task.wait(TRAILING_SECONDS)
		end
	elseif left() > 0 then
		task.wait(left())
	end
	if unfinished > 0 then
		local advice = if ending.parts
			then `after {math.floor(ending.duration)}s, the most a timeline waits for its events, so what they do next isn't here`
			else "at the end, so what they do next isn't here; raise duration, or leave it out to wait for them"
		note(`{unfinished} event(s) still running {advice}`)
	end
	task.cancel(looking)
	ending.send()
	return succeeded, if unfinished == 0 then overAt else nil
end

return Runtime
