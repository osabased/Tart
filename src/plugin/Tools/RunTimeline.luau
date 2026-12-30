--!strict

local Arguments = require(script.Parent.Parent.Exec.Arguments)
local Bridge = require(script.Parent.Parent.Bridge)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Dispatch = require(script.Parent.Parent.Bridge.Dispatch)
local Failure = require(script.Parent.Parent.Exec.Failure)
local Inject = require(script.Parent.Parent.Exec.Inject)
local Libs = require(script.Parent.Parent.Exec.Libs)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Runner = require(script.Parent.Parent.Exec.Runner)
local Runtime = require(script.Parent.Parent.Timeline.Runtime)
local Session = require(script.Parent.Parent.Playtest.Session)
local Report = require(script.Parent.Parent.Timeline.Report)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Serialize = require(script.Parent.Parent.Exec.Serialize)

local MAX_PLAYERS = 8
local MAX_DURATION = 300
local MAX_EVENTS = 200
-- What a part may take beyond its duration: reaching the game, and a blocking event that shifts the rest.
local PART_SECONDS = 60
-- Of the call's time, for reading the outcome, judging it and stopping the playtest.
local ENDING_SECONDS = 25
-- What a part cut short needs to hand over what it has.
local PART_ENDING_SECONDS = 10
-- Shorter than this, a run held open by its duration is just looking at what its events set off.
local IDLE_SECONDS = 3
local EVENT_FIELDS = { "at", "context", "player", "code", "blocking", "label" }

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "run_timeline",
	description = "Runs a batched test: one list of Luau snippets, each with a time and a context, "
		.. "fired on a shared clock across Studio itself, a real server and real clients, ending in "
		.. "an assertion. Contexts share ctx -- write ctx.thing = 1 anywhere and read ctx.thing "
		.. 'anywhere else, or ctx:Await("thing", 2) to wait for it rather than hope. Every event '
		.. "also gets tart: tart.Tool calls other Tart tools (from the game, only to read or run_luau in the game), tart.Game.Require "
		.. "reads a live module's real state, tart.Remotes watches remote traffic, tart.Exploit "
		.. "replays the game's own remote traffic with its arguments broken and abuses remotes you flag, tart.Bench times a "
		.. "function under load, tart.input presses a client's real keys and clicks. What an event returns comes back "
		.. "in data.returned, by its label or as \"client 1 at 0.5s\". Starts its own playtest if one isn't already open.",
	inputSchema = {
		type = "object",
		properties = {
			events = {
				type = "array",
				description = "What happens and when.",
				items = {
					type = "object",
					properties = {
						at = { type = "number", description = "Seconds after the start.", minimum = 0 },
						context = {
							type = "string",
							description = "plugin is Studio's edit session; server and client are the live game.",
							enum = { "plugin", "server", "client" },
						},
						player = {
							type = "integer",
							description = "Which client, 1-based. Client events only; defaults to 1.",
							minimum = 1,
							maximum = MAX_PLAYERS,
						},
						code = {
							type = "string",
							description = "Luau. Runs as a function body with ctx and tart in scope, and what it returns comes back.",
						},
						blocking = {
							type = "boolean",
							description = "Hold the schedule until this finishes. For setup steps.",
						},
						label = { type = "string", description = "Name for the log and for what it returns." },
					},
					required = { "at", "context", "code" },
				},
			},
			duration = {
				type = "number",
				description = "Seconds to keep running after the last event starts. Left out, it runs until every event "
					.. "has returned, up to 300 s, and 1 s more for trailing effects.",
				minimum = 0,
				maximum = MAX_DURATION,
			},
			players = {
				type = "integer",
				description = "Test clients to launch, if a playtest isn't already open. Defaults to 1.",
				minimum = 1,
				maximum = MAX_PLAYERS,
			},
			assertion = {
				type = "string",
				description = "Luau run in Studio at the end, with ctx in scope. true passes; false, nil or an error fails. "
					.. "Any other value is given back as data.value, unjudged. ctx is in data.ctx.",
			},
			keepOpen = {
				type = "boolean",
				description = "Leave the playtest running afterwards instead of stopping it.",
			},
			ready = Arguments.ready,
		},
		required = { "events" },
	},
	tags = { title = "Run Timeline", destructive = true },
	timeoutMs = 300000,
}

local function validate(events: any): (number, string?)
	if type(events) ~= "table" or #events == 0 then
		return 0, "events must be a non-empty array"
	end
	if #events > MAX_EVENTS then
		return 0, `that's {#events} events; the cap is {MAX_EVENTS}`
	end

	local longest = 0
	for index, event in events do
		if type(event) ~= "table" then
			return 0, `events[{index}] must be an object`
		end
		for field in event do
			if table.find(EVENT_FIELDS, field) then continue end
			return 0, `events[{index}] can't take {field}; an event has {table.concat(EVENT_FIELDS, ", ")}`
		end
		if type(event.at) ~= "number" or event.at < 0 then
			return 0, `events[{index}].at must be a number of seconds`
		end
		local context = event.context
		if context ~= "plugin" and context ~= "server" and context ~= "client" then
			return 0, `events[{index}].context must be plugin, server or client`
		end
		if type(event.code) ~= "string" or event.code == "" then
			return 0, `events[{index}].code must be a non-empty string`
		end
		longest = math.max(longest, event.at)
	end
	return longest, nil
end

type Bundle = { context: string, player: number?, origin: string, events: { any } }

-- One bundle per DataModel. A client event names its player, so two clients are two bundles and
-- each one only ever hears about its own events. One that names none is for `default`.
local function split(events: { any }, default: number): ({ Bundle }, { string })
	local parts: { Bundle } = {}
	local names: { string } = {}
	local byKey: { [string]: Bundle } = {}

	for _, event in events do
		local player = if event.context == "client" then (event.player or default) else nil
		local key = if player then `client{player}` else event.context
		local part = byKey[key]
		if not part then
			local created: Bundle = {
				context = event.context,
				player = player,
				origin = if player then `client {player}` else event.context,
				events = {},
			}
			byKey[key] = created
			table.insert(parts, created)
			part = created
		end
		local wanted = event.label or `{(part :: Bundle).origin} at {event.at}s`
		local name, count = wanted, 1
		while table.find(names, name) do
			count += 1
			name = `{wanted} ({count})`
		end
		table.insert(names, name)
		local named = table.clone(event)
		named.name = name
		table.insert((part :: Bundle).events, named)
	end
	return parts, names
end

-- Run in the edit session, after everything else has stopped, against the context as it finally
-- stands. Keeping it out of the timeline is the point: it judges the run, it isn't part of it.
local function runAssertion(source: string, values: { [string]: any }): (boolean?, string, any)
	local env = require(script.Parent.Parent.Env)
	local run, problem = Inject.CompileCondition(source, true)
	if not run then
		return false, `the assertion didn't compile: {problem}`
	end

	local stalled = Libs.Preload(source, Scope.Deadline())
	if stalled then
		return false, `the assertion didn't run: {stalled}`
	end
	local ok, produced = Runner.Run(run, { deadline = Scope.Deadline(), what = "the assertion" }, Runtime.Context("assertion", values), env.Proxy)
	if not ok then
		return false, `the assertion errored: {Failure.Text(produced)}`
	end
	if produced == true then
		return true, "assertion passed", true
	end
	local returned = `assertion returned {Serialize.Render(produced)}`
	if not produced then return false, returned, produced end
	-- Neither: `return ok or "why not"` mustn't pass, and a value somebody asked for mustn't fail.
	return nil, `{returned}, which is neither true nor false`, produced
end

function Tool.Run(arguments: {
	events: any,
	duration: number?,
	players: number?,
	assertion: string?,
	keepOpen: boolean?,
	ready: boolean?,
}, call: Dispatch.Call): Result
	local longest, problem = validate(arguments.events)
	if problem then
		return Reply.Fail(problem)
	end
	if arguments.duration and not (arguments.duration >= 0 and arguments.duration <= MAX_DURATION) then
		return Reply.Fail(`duration is 0 to {MAX_DURATION} seconds after the last event starts, not {arguments.duration}`)
	end
	if arguments.players and not (arguments.players >= 1 and arguments.players <= MAX_PLAYERS) then
		return Reply.Fail(`players is 1 to {MAX_PLAYERS}, not {arguments.players}`)
	end
	-- How long the events may take and still leave the call time to say what came of them.
	local function allowed(): number
		local sent = Deadline.Send(call.deadline)
		return if sent then math.max(sent.left - ENDING_SECONDS, 0) else math.huge
	end
	if longest > allowed() then
		return Reply.Fail(`an event is at {longest}s, and this call has {math.floor(allowed())}s left for events. Nothing ran`)
	end

	local needsGame = false
	local clients = 0
	local named: { number } = {}
	for _, event in arguments.events do
		needsGame = needsGame or event.context ~= "plugin"
		if event.context ~= "client" then continue end
		clients = 1
		if event.player and not table.find(named, event.player) then table.insert(named, event.player) end
	end

	-- Stopped again only if this call is what started it. A playtest someone else opened stays open.
	local weStarted = false
	local function finish(result: Result): Result
		if weStarted and not arguments.keepOpen then
			local stopFailure: string? = Session.Stop()
			if stopFailure then
				result.content[1].text ..= `\n{stopFailure}`
				result.isError = true
			end
		end
		return result
	end

	local default = 1
	local reused = if needsGame then Session.Running() else nil
	if reused then
		local shortfall, player = Session.Await(math.max(clients, arguments.players or 0), named)
		if shortfall then
			return Reply.Fail(
				`the open playtest hasn't got what this timeline needs: {shortfall}. `
					.. `It is {reused}. Stop it and run this again to get a fresh one.`
			)
		end
		default = player or 1
	elseif needsGame then
		local launched = Session.Launch({
			players = math.max(arguments.players or 1, table.unpack(named)),
			ready = arguments.ready,
		})
		weStarted = launched.open
		if launched.problem then return finish(Reply.Fail(launched.problem)) end
		default = launched.player or 1
	end
	local parts, names = split(arguments.events, default)

	if not Bridge.CtxClear() then return finish(Reply.Fail("could not reset timeline context")) end
	-- The tail runs past the last event, so the two add up rather than the payload having to state
	-- a duration longer than its own schedule.
	local wanted = longest + (arguments.duration or MAX_DURATION)
	local duration = math.min(wanted, math.max(allowed() - PART_ENDING_SECONDS, 0))
	local partSeconds = math.min(duration + PART_SECONDS, allowed())
	local endsWithEvents = arguments.duration == nil

	local running: { [string]: boolean } = {}
	local overAt: number? = 0
	local remarks: { string } = {}
	if arguments.duration and duration < wanted then
		table.insert(remarks, `it ended after {math.floor(duration)}s of {wanted}s, all that was left of the call's time`)
	end
	local failed: { string } = {}
	local returned: { [string]: any } = {}
	for _, part in parts do
		running[part.origin] = true
		Scope.Task.spawn(function()
			local reached, result = Bridge.Invoke("timeline_part", {
				context = part.context,
				player = part.player,
				origin = part.origin,
				events = part.events,
				duration = duration,
				parts = if endsWithEvents then #parts else nil,
			}, partSeconds)

			local why = Reply.Problem(reached, result)
			if why then
				table.insert(failed, part.origin)
				-- The event that failed already left a note saying which and why.
				if why ~= Runtime.EVENT_FAILED then table.insert(remarks, `{part.origin}: {why}`) end
			end
			local data = if reached then result.structuredContent or {} else {}
			for name, given in data.returned or {} do
				returned[name] = given
			end
			overAt = if overAt and data.overAt then math.max(overAt, data.overAt) else nil
			running[part.origin] = nil
			-- One that didn't get to its end would be waited for.
			if endsWithEvents and (not reached or result.isError) then Bridge.CtxMeet(part.origin, #parts, 0) end
		end)
	end

	-- Each invoke has its own limit, so this always ends.
	while next(running) do
		if Deadline.Passed(call.deadline) then
			for origin in running do
				table.insert(failed, origin)
				table.insert(remarks, `{origin} hadn't finished {Deadline.Spent(call.deadline)}, so what its events returned isn't here`)
			end
			break
		end
		task.wait()
	end
	local idle = if overAt then duration - overAt else 0
	if arguments.duration and idle >= IDLE_SECONDS then
		table.insert(remarks, string.format("every event had returned after %.1fs, and duration held the run open for %.1fs more. Without duration it ends 1s after the last event", overAt :: number, idle))
	end

	local snapshot = Bridge.CtxSnapshot()
	if not snapshot then return finish(Reply.Fail("could not read timeline context")) end
	for _, remark in remarks do
		table.insert(snapshot.notes, remark)
	end

	local passed: boolean?, verdict: string?, value: any = nil, nil, nil
	if arguments.assertion then
		passed, verdict, value = runAssertion(arguments.assertion, snapshot.values)
	end
	if #failed > 0 then
		passed, verdict = false, `{table.concat(failed, ", ")} failed{if verdict then `; {verdict}` else ""}`
	end

	local answers = {}
	for _, name in names do
		if returned[name] ~= nil then table.insert(answers, { name = name, value = returned[name] }) end
	end
	local report = Report.Render({ passed = passed, verdict = verdict, returned = answers, snapshot = snapshot, reused = reused }, Serialize.Render)
	local result = Reply.Text(report, passed == false)
	local converts, plain = pcall(Serialize.ToJsonValue, value)
	result.structuredContent = { passed = passed, value = if converts then plain else nil, returned = if #answers > 0 then returned else nil, ctx = snapshot.values, notes = snapshot.notes }
	result.notice = if #remarks > 0 then table.concat(remarks, "; ") else nil
	return finish(result)
end

return Tool
