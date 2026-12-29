--!strict

-- Says why the running game is laggy, which is Lib/Lag and Lib/Verdict, or where its time goes. The second is three
-- measurements over the same window: the script profiler names every Luau function, LibMP reads the MicroProfiler's
-- frames, and breakpoints that never stop count calls and time line ranges. None of them writes to a script or restarts
-- a playtest.
--
-- The edit session makes sure there's a playtest and passes the call on; the live context does the rest.

local RunService = game:GetService("RunService")

local Arguments = require(script.Parent.Parent.Exec.Arguments)
local Bridge = require(script.Parent.Parent.Bridge)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Env = require(script.Parent.Parent.Env)
local Marker = require(script.Parent.Parent.Lib.Marker)
local Memory = require(script.Parent.Parent.Lib.Memory)
local Profile = require(script.Parent.Parent.Lib.Profile)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Session = require(script.Parent.Parent.Playtest.Session)
local Verdict = require(script.Parent.Parent.Lib.Verdict)

local DEFAULT_SECONDS = 2
local MAX_TARGETS = 8
local MAX_TOTAL_SECONDS = 120
local LAG_SECONDS = 4
local LAG_SETUP_MS = 400

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "profile_scripts",
	description = "Says why the running game is laggy, or where its time goes. With no options, it measures the "
		.. "server and a client for a few seconds and names what is over its limit, worst first: scripts, freezes, "
		.. "physics, network, drawing, interface, growing memory. Start there when the cause isn't known. "
		.. "Two modes measure closer, usable together: `observe` "
		.. "watches the game run on its own for N seconds (the real-load baseline -- what actually "
		.. "costs frame time while someone plays), and `targets` hammer specific functions thousands of "
		.. "times with fake data, reporting per-call, allocation-per-call and worst-frame numbers. Both "
		.. "list the Luau functions that took the most time, named and with their line, whether or not "
		.. "you asked about them. With LibMP in the place (installLibMP inserts it) they add the top "
		.. "scopes by self time across every thread, the slowest frames and what filled them, the Luau "
		.. "heap delta, and a .gprx dump for LibMP under Lute. Each target is a `setup` Luau body that "
		.. "runs once in the game's own VM (so require() returns the live module with its real state) and "
		.. "returns the function to hammer. `autoSections` adds an exact call count for every function in "
		.. "a script; `sections` times line ranges inside a function. Both use breakpoints that never "
		.. "stop, so scripts aren't changed and a running playtest isn't restarted; one is started if "
		.. "there's none. Batch: put every function you want numbers for in one call's targets, and for "
		.. "old-vs-new comparisons or anything that also needs setup, output checks or state reads, call "
		.. "tart.Profile.Hammer from a run_timeline server event instead so the whole pass is one call. "
		.. "`memory` says which script leaks, with or without the rest. "
		.. "Load the tart-optimization skill before using this.",
	inputSchema = {
		type = "object",
		properties = {
			observe = {
				type = "object",
				description = "Capture the game as it runs, no hammering. Drive it yourself (play, or a "
					.. "client timeline event) during the window. Runs before any targets.",
				properties = {
					seconds = {
						type = "number",
						description = "How long to watch. Defaults to 3; 256 frames is the cap.",
						minimum = 0.5,
					},
				},
			},
			memory = {
				type = "number",
				description = "Which scripts' memory, and removed instances they still hold, grow over this many "
					.. "seconds. 0 ranks them by size now. Runs before the rest.",
				minimum = 0,
				maximum = MAX_TOTAL_SECONDS,
			},
			autoSections = {
				type = "array",
				description = "Scripts to list function by function: calls, time with and without what each one "
					.. 'calls, and time per call. The fastest way from "this script is slow" to "it\'s this function".',
				items = { type = "string", description = 'Dotted path, like "ServerScriptService.Combat".' },
			},
			targets = {
				type = "array",
				description = "What to hammer. Each runs as its own capture, one after another. Optional when "
					.. "observe is given.",
				minItems = 1,
				maxItems = MAX_TARGETS,
				items = {
					type = "object",
					properties = {
						label = {
							type = "string",
							description = "Scope name in the profiler. Keep it short and unique, like Combat.ResolveHit.",
						},
						setup = {
							type = "string",
							description = "Luau body. Runs once, in the game VM by default, and must `return` the "
								.. "function to call. Build fake arguments here. The function gets the call "
								.. "index (1..calls) as its only argument, so it can vary its data.",
						},
						calls = {
							type = "integer",
							description = "How many calls. Defaults to 500. Stops early when seconds runs out.",
							minimum = 1,
						},
						seconds = {
							type = "number",
							description = "Spread the calls over this long. Defaults to 2 -- the capture only "
								.. "holds frameLimit frames (~2s at 60fps), so longer loads lose their start.",
							minimum = 0.1,
						},
						perFrame = {
							type = "integer",
							description = "Calls per frame before yielding. Defaults to calls / (seconds * 60), "
								.. "which spreads them evenly.",
							minimum = 1,
						},
						warmup = {
							type = "integer",
							description = "Calls thrown away first so lazy init isn't in the numbers. Defaults to 5.",
							minimum = 0,
						},
					},
					required = { "label", "setup" },
				},
			},
			sections = {
				type = "array",
				description = "Line ranges to time: runs, total, average, max and worst frame. Lines are 1-based "
					.. "and inclusive, in the script's current Source. Cover whole statements, and a whole loop "
					.. "rather than part of its body. Runs that yield or return early are counted, not timed.",
				items = {
					type = "object",
					properties = {
						script = { type = "string", description = 'Dotted path, like "ServerScriptService.Combat".' },
						fromLine = { type = "integer", minimum = 1 },
						toLine = { type = "integer", minimum = 1 },
						label = { type = "string" },
					},
					required = { "script", "fromLine", "toLine", "label" },
				},
			},
			where = {
				type = "string",
				description = "Which live context runs the load. Defaults to server.",
				enum = { "server", "client" },
			},
			player = {
				type = "integer",
				description = "Which test client, 1-based, when where is client.",
				minimum = 1,
				maximum = 8,
			},
			vm = {
				type = "string",
				description = "game (default) runs setup in the game's VM, sharing the require cache with the "
					.. "running scripts. plugin runs it in Tart's VM with `tart` in scope -- fresh module "
					.. "copies, so only for pure functions.",
				enum = { "game", "plugin" },
			},
			frameLimit = {
				type = "integer",
				description = "Frames the profiler keeps, 8-256. Defaults to 128, or 256 for observe. More frames, bigger dump.",
				minimum = 8,
				maximum = 256,
			},
			top = {
				type = "integer",
				description = "How many scopes to list by self time. Defaults to 15, or 25 for observe.",
				minimum = 1,
				maximum = 60,
			},
			dump = {
				type = "boolean",
				description = "Write each capture to ~/.tart/profiles/<name>-<label>.gprx. Defaults to true.",
			},
			name = {
				type = "string",
				description = "Dump file prefix. Defaults to a timestamp.",
			},
			installLibMP = {
				type = "boolean",
				description = "Insert LibMP from the Creator Store into ReplicatedStorage if it isn't there.",
			},
			players = {
				type = "integer",
				description = "Players for the playtest this starts, if it has to. Defaults to 1.",
				minimum = 1,
				maximum = 8,
			},
			ready = Arguments.ready,
			stop = {
				type = "boolean",
				description = "End the playtest this started once it has measured. Without it the test stays open for more.",
			},
		},
	},
	tags = { title = "Profile Scripts", destructive = true },
	timeoutMs = 240000,
}

local function wantsVerdict(arguments: any): boolean
	for _, load in { "observe", "memory", "targets", "sections", "autoSections" } do
		if arguments[load] ~= nil then return false end
	end
	return true
end

-- The seconds are those of the targets and `memory` together.
local function checkLoad(arguments: any): (string?, number)
	if wantsVerdict(arguments) then return nil, 0 end
	local targets, memory = arguments.targets, arguments.memory
	if memory ~= nil and (type(memory) ~= "number" or not (memory >= 0 and memory <= MAX_TOTAL_SECONDS)) then
		return `memory is a number of seconds, 0 to {MAX_TOTAL_SECONDS}`, 0
	end
	local total: number = memory or 0
	local hasSections = arguments.sections ~= nil or arguments.autoSections ~= nil
	if targets == nil and (arguments.observe or (memory and not hasSections)) then
		return nil, total
	end
	if type(targets) ~= "table" or #targets == 0 then
		return "targets must be a non-empty array (or pass observe, or memory without sections)", 0
	end
	if #targets > MAX_TARGETS then
		return `at most {MAX_TARGETS} targets per call`, 0
	end
	for index, target in targets do
		if type(target.label) ~= "string" or target.label == "" then
			return `target {index} needs a label`, 0
		end
		if type(target.setup) ~= "string" or target.setup == "" then
			return `target "{target.label}" needs a setup body`, 0
		end
		total += target.seconds or DEFAULT_SECONDS
	end
	if total > MAX_TOTAL_SECONDS then
		return `the targets and memory add up to {total}s; keep them under {MAX_TOTAL_SECONDS}s per call`, 0
	end
	return nil, total
end

local function measure(arguments: any, marker: Profile.Marker?): ({ string }, boolean)
	local observe = arguments.observe
	local parts: { string } = {}
	local failed = false
	if arguments.memory then
		local grew, unread = Memory.Watch(arguments.memory)
		table.insert(parts, grew)
		failed = unread
	end
	if observe then
		local watched = Profile.Observe(observe.seconds, {
			frameLimit = arguments.frameLimit,
			top = arguments.top,
			marker = marker,
			dump = arguments.dump ~= false,
			name = arguments.name,
		})
		table.insert(parts, watched)
	end
	if arguments.targets then
		local body, hammerFailed = Profile.Hammer(arguments.targets, {
			vm = arguments.vm,
			env = Env,
			frameLimit = arguments.frameLimit,
			top = arguments.top,
			dump = arguments.dump,
			name = arguments.name,
			marker = marker,
		})
		table.insert(parts, body)
		failed = failed or hammerFailed
	end
	if Profile.LastBuffer and (observe or arguments.targets) and not arguments.stop then
		table.insert(
			parts,
			'The last capture is still held here: run_luau with vm = "plugin" in this context can reopen it with '
				.. "tart.Profile.Session() and walk it with LibMP."
		)
	end
	return parts, failed
end

-- The playtest half. Everything real is Profile.Hammer, so a timeline event can do the same thing
-- without a tool call per target.
local function capture(arguments: any): Result
	if wantsVerdict(arguments) then return Reply.Fail("why the game is laggy takes both sides, so ask from edit, or pass observe or targets here") end
	local problem = checkLoad(arguments)
	if problem then
		return Reply.Fail(problem)
	end
	local marker: Profile.Marker? = nil
	if arguments.sections or arguments.autoSections then
		local placed, result = pcall(Marker.Place, arguments.autoSections or {}, arguments.sections or {})
		if not placed then return Reply.Fail(tostring(result)) end
		marker = result
	end

	local ran, parts, failed = pcall(measure, arguments, marker)
	local body = if ran then table.concat(parts, "\n\n") else tostring(parts)
	if marker then
		marker.Remove()
		body ..= if marker.Notice() then `\n\n{marker.Notice()}` else ""
	end
	return Reply.Text(body, failed or not ran)
end

-- The server and a client over the same seconds, since what one sends the other gets.
local function findLag(player: number): (string, boolean)
	local sides: { [string]: any } = {}
	local problem: string? = nil
	local left = 2
	local both = Deadline.Gate()
	local startsAt = DateTime.now().UnixTimestampMillis + LAG_SETUP_MS
	for _, context in { "server", "client" } do
		Scope.Task.spawn(function()
			local reached, result = Bridge.Invoke("peer", {
				action = "find lag", context = context, player = if context == "client" then player else nil,
				seconds = LAG_SECONDS, startsAt = startsAt,
			}, LAG_SECONDS + 60)
			if reached and not result.isError then
				sides[context] = result.structuredContent
			else
				problem = `couldn't measure the {context}: {if reached then Reply.Texts(result)[1] else tostring(result)}`
			end
			left -= 1
			if left == 0 then both.Open() end
		end)
	end
	if not both.Wait(Scope.Deadline()) then return `it stopped {Deadline.Spent(Scope.Deadline())}`, true end
	if problem then return problem, true end
	return Verdict.Describe(sides.server, sides.client), false
end

local function measureInTest(arguments: any, onStarted: () -> ()): Result
	local isVerdict = wantsVerdict(arguments)
	local problem, totalSeconds = checkLoad(arguments)
	if problem then
		return Reply.Fail(problem)
	end
	if arguments.observe then
		totalSeconds += (arguments.observe.seconds or 3)
	end

	local installed = arguments.installLibMP and not Profile.Find()
	if installed then
		local _, why = Profile.Install()
		if why then
			return Reply.Fail(why)
		end
	end

	local context = arguments.where or "server"
	local onClient = isVerdict or context == "client"
	local player: number? = if onClient then arguments.player else nil
	local notes: { string } = {}
	local started = not Session.IsRunning()
	local reachable: number? = nil
	if started then
		local launched = Session.Launch({ players = math.max(arguments.players or 1, player or 1), ready = arguments.ready })
		if launched.open then onStarted() end
		if launched.problem then return Reply.Fail(launched.problem) end
		reachable = launched.player
		if not arguments.stop then table.insert(notes, 'the playtest is still open: playtest { action = "stop" } ends it') end
	else
		if installed then
			table.insert(notes, "LibMP is in the place now, but the playtest that was already running started without it")
		end
		local notUp
		notUp, reachable = Session.Await(if onClient then 1 else 0, if player then { player } else nil)
		if notUp then return Reply.Fail(`the {context} never came up ({notUp})`) end
	end

	if isVerdict then
		local verdict, hasFailed = findLag(player or reachable or 1)
		if started and hasFailed then Session.EndIfCancelled() end
		return Reply.Text(table.concat({ verdict, table.unpack(notes) }, "\n-- "), hasFailed)
	end

	local reached, result = Bridge.Invoke("profile_scripts", {
		context = context,
		player = arguments.player,
		targets = arguments.targets,
		sections = arguments.sections,
		autoSections = arguments.autoSections,
		observe = arguments.observe,
		memory = arguments.memory,
		vm = arguments.vm,
		frameLimit = arguments.frameLimit,
		top = arguments.top,
		dump = arguments.dump,
		name = arguments.name,
		-- The capture goes with the test.
		stop = arguments.stop and started,
	}, totalSeconds + 60)

	if not reached then
		if started then Session.EndIfCancelled() end
		return Reply.Fail(`couldn't run the profile in the {context}: {tostring(result)}`)
	end

	local body = Reply.Texts(result)
	if #notes > 0 then
		table.insert(body, `-- {table.concat(notes, "\n-- ")}`)
	end
	return Reply.Text(table.concat(body, "\n\n"), result.isError == true)
end

local function orchestrate(arguments: any): Result
	-- Another test can start while this one waits, so only the one it started itself counts.
	local hasStarted = false
	local result = measureInTest(arguments, function() hasStarted = true end)
	if arguments.stop and hasStarted and Session.IsRunning() then
		local problem = Session.Stop()
		if problem then return Reply.Text(`{table.concat(Reply.Texts(result), "\n\n")}\n\n-- the playtest didn't end: {problem}`, true) end
	end
	return result
end

function Tool.Run(arguments: any): Result
	if RunService:IsEdit() then
		return orchestrate(arguments)
	end
	return capture(arguments)
end

return Tool
