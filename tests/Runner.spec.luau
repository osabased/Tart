--!strict

local task = require("@lune/task")

local loadPlugin = require("./loadPlugin")

local Spec = {}

local Deadline = loadPlugin("Exec/Deadline")

-- `cancel` stands in for a thread the engine won't cancel, such as one waiting on a yielding method.
local function load(cancel: any?): any
	local scheduler: any = table.clone(task)
	scheduler.cancel = cancel or task.cancel
	return loadPlugin("Exec/Runner", { modules = { Deadline = Deadline }, globals = { task = scheduler } })
end

local function refuse()
	error("cannot cancel thread")
end

Spec["a snippet past its deadline is stopped, and one that can't be is said to go on"] = function()
	local ticks = 0
	local function forever()
		while true do
			ticks += 1
			task.wait()
		end
	end
	local ok, problem = load().Run(forever, { deadline = Deadline.In(0.05) })
	assert(not ok and string.find(problem, "after 0.05s and was stopped", 1, true), problem)
	local ticksThen = ticks
	task.wait(0.05)
	assert(ticks == ticksThen, "it went on running")

	local _, stuck = load(refuse).Run(function()
		task.wait(0.15)
	end, { deadline = Deadline.In(0.05) })
	assert(string.find(stuck, "couldn't be stopped", 1, true), stuck)
end

Spec["what a chunk registered is undone whether it returns or is stopped"] = function()
	local cleaned = 0
	local Runner = loadPlugin("Exec/Runner")
	for _, seconds in { 0, 1 } do
		Runner.Run(function()
			loadPlugin("Exec/Scope").OnEnd(function()
				cleaned += 1
			end)
			task.wait(seconds)
		end, { deadline = Deadline.In(0.1) })
	end
	assert(cleaned == 2, tostring(cleaned))
end

Spec["code reported as not run never runs, even when its wait can't be cancelled"] = function()
	local ran = false
	local ok, problem = load(refuse).Run(function()
		ran = true
	end, {
		deadline = Deadline.In(0.05),
		waitUntil = function(): boolean
			task.wait(0.1)
			return true
		end,
	})
	assert(not ok and string.find(problem, "Code did not run", 1, true), problem)
	task.wait(0.15)
	assert(not ran)

	local late = Deadline.In(0)
	assert(not load().Run(function()
		ran = true
	end, { deadline = late }) and not ran, "it started after the deadline")
end

Spec["a deadline crosses to another clock with the time that is left"] = function()
	local received = Deadline.Receive(Deadline.Send({ limit = 10, endsAt = os.clock() + 2 }))
	local left = received.endsAt - os.clock()
	assert(received.limit == 10 and left > 1.9 and left <= 2)
	assert(Deadline.Send(Deadline.In(nil)) == nil and not Deadline.Passed(Deadline.Receive(nil)))
end

Spec["a waitUntil that never comes true is told what it gave last"] = function()
	local function waitFor(waitUntil: () -> ...any): string
		return select(2, load().Run(function() end, { deadline = Deadline.In(0.05), waitUntil = waitUntil }))
	end
	assert(string.find(waitFor(function() end), "it never returned anything, so check that it says 'return'", 1, true))
	assert(string.find(waitFor(function() return nil end), "it last returned nil.", 1, true))
	assert(string.find(waitFor(function() return false, "doors shut" end), 'it last returned false, "doors shut".', 1, true))
end

Spec["a chunk that returned more than the one value it gives back says so, unless nothing is lost"] = function()
	local function note(...: any): string?
		local given = table.pack(...)
		local ok, value, note = load().Run(function() return table.unpack(given, 1, given.n) end, { deadline = Deadline.In(1) })
		assert(ok and value == given[1])
		return note
	end
	assert(note(false, "boom") == "first of 2 values; return a table for all", note(false, "boom"))
	assert(note(nil, "no such item", 3) == "first of 3 values; return a table for all")
	assert(note(2, 5) ~= nil and note(true, 5) ~= nil)
	assert(note() == nil and note(5) == nil and note(5, nil) == nil)
	assert(note((string.gsub("a b", " ", ""))) == nil and note(string.gsub("a b", " ", "")) == nil, "a gsub's count is nobody's answer")
end

return Spec
