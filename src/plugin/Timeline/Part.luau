--!strict

-- One DataModel's share of a timeline, in whichever VM this module was required from.

local Env = require(script.Parent.Parent.Env)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Failure = require(script.Parent.Parent.Exec.Failure)
local Inject = require(script.Parent.Parent.Exec.Inject)
local Libs = require(script.Parent.Parent.Exec.Libs)
local Runner = require(script.Parent.Parent.Exec.Runner)
local Runtime = require(script.Parent.Runtime)

local Scope = require(script.Parent.Parent.Exec.Scope)
local Serialize = require(script.Parent.Parent.Exec.Serialize)

local Part = {}

export type Request = { events: { Spec }, duration: number?, parts: number?, origin: string, prepare: Deadline.Sent? }

type Spec = { at: number, blocking: boolean?, label: string?, name: string?, code: string }

-- Returns whether every event ran clean, what to report, what events returned, by their names, and when all were over.
function Part.Run(request: Request): (boolean, string, { [string]: any }?, number?)
	-- Compiled up front, all of them, before the clock starts: an event that doesn't compile
	-- should stop the run rather than fire a hole in the middle of it.
	local prepare = Deadline.Receive(request.prepare, Scope.Deadline())
	local compiled: { Runtime.Event } = {}
	local returned: { [string]: any } = {}
	local ctx, send = Runtime.Context(request.origin)
	for index, spec in request.events do
		local run, problem = Inject.Compile(spec.code, true)
		if not run then
			return false, `{spec.label or `events[{index}]`} didn't compile: {problem}`
		end
		local stalled = Libs.Preload(spec.code, prepare)
		if stalled then
			return false, `{stalled}. No event ran.`
		end
		local function start(...: any)
			local step = if Runner.Record then Runner.Record(spec.code) else nil
			local ok: boolean, produced: any
			if step then
				ok, produced = pcall(step.Run, run, ...)
				step.Finish()
			else
				ok, produced = pcall(run, ...)
			end
			if ok then
				local converts, plain = pcall(Serialize.ToJsonValue, produced)
				if converts then returned[spec.name or `{index}`] = plain else ctx:Note(`what {spec.name} returned was lost: {plain}`) end
				return
			end
			local text: string = Failure.Text(produced)
			error(if step and step.note then `{text}. {step.note}` else text, 0)
		end
		table.insert(compiled, { at = spec.at, blocking = spec.blocking, label = spec.label, run = start })
	end

	local overAt: number? = nil
	local finished: boolean, succeeded: any = Runner.Run(function(): boolean
		local ending: Runtime.Ending = { duration = request.duration or 0, parts = request.parts, origin = request.origin, send = send }
		local isClean, over = Runtime.Run(compiled, ctx, Env.Proxy, ending, function(text: string): ()
			ctx:Note(text)
		end)
		overAt = over
		return isClean
	end, { deadline = Scope.Deadline(), what = "the timeline" })

	-- What the events did until then still counts.
	if not finished then
		send()
		return false, tostring(succeeded), returned
	end
	if not succeeded then return false, Runtime.EVENT_FAILED, returned, overAt end
	return true, `{request.origin} ran {#compiled} event(s)`, returned, overAt
end

return Part
