--!strict

-- The one clock of a call. It is made where the call enters the plugin and handed to everything done for
-- it, so no layer can give up, or go on, on its own. A shorter limit inside a call is a part of that call's
-- deadline (Within), so cancelling the call ends it too.

local Deadline = {}

export type Deadline = {
	-- The seconds the caller asked for, to say so when they run out.
	limit: number,
	-- os.clock() time.
	endsAt: number,
	cancelled: boolean?,
	parent: Deadline?,
	listeners: { [() -> ()]: boolean }?,
}

-- What crosses to the other VM.
export type Sent = { limit: number?, left: number, cancelled: boolean? }

-- Nil seconds never run out.
function Deadline.In(seconds: number?): Deadline
	local limit: number = seconds or math.huge
	return { limit = limit, endsAt = os.clock() + limit }
end

function Deadline.Within(parent: Deadline, seconds: number?): Deadline
	local part = Deadline.In(seconds)
	part.parent = parent
	return part
end

-- Whichever runs out first: this one or one it is part of.
local function soonest(deadline: Deadline): Deadline
	local first: Deadline = deadline
	local outer: Deadline? = deadline.parent
	while outer do
		if outer.endsAt < first.endsAt then first = outer end
		outer = outer.parent
	end
	return first
end

function Deadline.Passed(deadline: Deadline): boolean
	return os.clock() >= soonest(deadline).endsAt
end

function Deadline.Cancelled(deadline: Deadline): boolean
	local at: Deadline? = deadline
	while at do
		if at.cancelled then return true end
		at = at.parent
	end
	return false
end

-- The caller has gone, so the time is over now.
function Deadline.Cancel(deadline: Deadline)
	deadline.cancelled = true
	deadline.endsAt = math.min(deadline.endsAt, os.clock())
	local listeners: { [() -> ()]: boolean } = deadline.listeners or {}
	for listener in table.clone(listeners) do
		task.spawn(listener)
	end
end

-- Ends a sentence about something the deadline cut short.
function Deadline.Spent(deadline: Deadline): string
	return if Deadline.Cancelled(deadline) then "when the call was cancelled" else `after {math.round(soonest(deadline).limit * 100) / 100}s`
end

-- Calls `fn` once, when the time is over or the call is cancelled. Returns a function that calls it off.
function Deadline.OnPassed(deadline: Deadline, fn: () -> ()): () -> ()
	local over: boolean = false
	local timer: thread? = nil
	local listener: () -> ()
	local function stop()
		if over then return end
		over = true
		-- Or it would keep `fn` and all it holds until the time is over.
		if timer and timer ~= coroutine.running() then task.cancel(timer) end
		local at: Deadline? = deadline
		while at do
			if at.listeners then at.listeners[listener] = nil end
			at = at.parent
		end
	end
	function listener()
		if over then return end
		stop()
		fn()
	end
	local at: Deadline? = deadline
	while at do
		local listeners: { [() -> ()]: boolean } = at.listeners or {}
		listeners[listener] = true
		at.listeners = listeners
		at = at.parent
	end
	local left: number = soonest(deadline).endsAt - os.clock()
	if left < math.huge then timer = task.delay(math.max(left, 0), listener) end
	return stop
end

export type Gate = { Open: () -> (), Wait: (deadline: Deadline) -> boolean }

-- Lets one waiting thread go on the moment something is done, where looking once a frame would cost it a frame.
-- `Wait` returns false when the deadline passes first.
function Deadline.Gate(): Gate
	local open: boolean = false
	local waiting: thread? = nil
	local function wake()
		local caller = waiting
		waiting = nil
		if caller and coroutine.status(caller) == "suspended" then task.spawn(caller) end
	end
	return {
		Open = function()
			open = true
			wake()
		end,
		Wait = function(deadline: Deadline): boolean
			if open or Deadline.Passed(deadline) then return open end
			local callOff = Deadline.OnPassed(deadline, wake)
			waiting = coroutine.running()
			coroutine.yield()
			callOff()
			return open
		end,
	}
end

function Deadline.Send(deadline: Deadline): Sent?
	local first: Deadline = soonest(deadline)
	-- JSON has no infinity.
	if first.endsAt == math.huge then return nil end
	local limit: number? = if first.limit == math.huge then nil else first.limit
	return { limit = limit, left = first.endsAt - os.clock(), cancelled = Deadline.Cancelled(deadline) }
end

function Deadline.Receive(sent: Sent?, parent: Deadline?): Deadline
	local received = Deadline.In(if sent then sent.left else nil)
	if sent then
		received.limit = sent.limit or received.limit
		received.cancelled = sent.cancelled
	end
	received.parent = parent
	return received
end

return Deadline
