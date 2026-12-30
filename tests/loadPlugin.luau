--!strict

-- Loads a plugin module with stand-ins for what Studio gives it: `task`, `game`, and the modules it
-- requires through `script`, looked up by name.

local fs = require("@lune/fs")
local luau = require("@lune/luau")
local task = require("@lune/task")

-- Pure helpers, which no test has a reason to stand in for.
local SHARED: { [string]: any } = {
	Arguments = require("../src/plugin/Exec/Arguments"),
	Fnv = require("../src/plugin/Lib/Fnv"),
	Edits = require("../src/plugin/Exec/Edits"),
	Names = require("../src/plugin/Exec/Names"),
	PeerFrames = require("../src/plugin/Bridge/PeerFrames"),
	Percentile = require("../src/plugin/Lib/Percentile"),
	Reply = require("../src/plugin/Exec/Reply"),
	Serialize = require("../src/plugin/Exec/Serialize"),
	Source = require("../src/plugin/Exec/Source"),
}

local NO_STEPS = {
	Begin = function() return nil end,
	WillType = function() end,
	Edited = function() end,
	Passing = function(): any
		return { Made = function() end, TakeBack = function(undo: () -> any): any return undo() end }
	end,
}

local DRAWS = {
	FROZEN = "Studio isn't drawing",
	Frames = function(): boolean return true end,
}

local EDIT = { GetService = function(): any
	return { IsClient = function(): boolean return true end }
end }

export type StandIns = {
	modules: { [string]: any }?,
	globals: { [string]: any }?,
	-- The undo steps, for a test that looks at them.
	steps: any?,
	-- What waits for Studio to draw, for a test that counts frames.
	drawn: any?,
}

local function node(name: string): any
	return setmetatable({ name = name }, {
		__index = function(self: any, key: string): any
			return if key == "Parent" then self else node(key)
		end,
	})
end

-- What a run is made of is engine-free, so tests get the real thing. One copy for each stand-in `task`, since
-- the modules of one test must agree on which run a thread belongs to.
local runs: { [any]: { [string]: any } } = {}

local load: (path: string, standIns: StandIns?) -> any

local function ofRun(name: string, scheduler: any): any
	local run: { [string]: any } = runs[scheduler] or {}
	runs[scheduler] = run
	if not run[name] then run[name] = load(`Exec/{name}`, { modules = run, globals = { task = scheduler } }) end
	return run[name]
end

function load(path: string, standIns: StandIns?): any
	local given: StandIns = standIns or {}
	local modules: { [string]: any } = given.modules or {}
	local scheduler: any = if given.globals and given.globals.task then given.globals.task else task
	-- Asked for by itself, it's the copy the modules a test loads will share.
	if not given.modules and (path == "Exec/Deadline" or path == "Exec/Scope") then
		return ofRun(string.sub(path, 6), scheduler)
	end
	local environment: { [string]: any } = {
		task = task,
		script = node("script"),
		require = function(target: any): any
			local found: any = modules[target.name]
			if found == nil and (target.name == "Deadline" or target.name == "Scope") then
				found = ofRun(target.name, scheduler)
			end
			if found == nil then found = SHARED[target.name] end
			if found == nil and target.name == "Steps" then found = given.steps or NO_STEPS end
			if found == nil and target.name == "Drawn" then found = given.drawn or DRAWS end
			if found == nil and target.name == "Styled" then
				found = load("Capture/Styled", { drawn = given.drawn, globals = { game = EDIT } })
			end
			if found == nil and target.name == "Hands" then found = load("Exec/Hands", { globals = given.globals }) end
			assert(found ~= nil, `{path} requires {target.name}, which the test doesn't stand in for`)
			return found
		end,
	}
	for name: string, value: any in given.globals or ({} :: { [string]: any }) do
		environment[name] = value
	end
	local chunk = luau.load(fs.readFile(`src/plugin/{path}.luau`), { debugName = path, environment = environment } :: any)
	return chunk()
end

return load
