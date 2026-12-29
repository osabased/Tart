--!strict

-- Scripts running with the logpoints InvokePoints plans for them. Like the engine, a logpoint runs just
-- before its line, sees the variables there, and leaves its answer in the log. Unlike the engine, a variable
-- past its last use is still visible, and one in a loop fires on every pass.

local luau = require("@lune/luau")
local task = require("@lune/task")

local loadPlugin = require("./loadPlugin")

local buffer = { OWN = "[own]" }
local lexer = require("./lexer")
local sites = loadPlugin("Playtest/InvokeSites", { modules = { LuauLexer = lexer } })
local hook = loadPlugin("Playtest/InvokeHook", { modules = { Buffer = buffer } })
local points = loadPlugin("Playtest/InvokePoints", {
	modules = { InvokeHook = hook, InvokeSites = sites, LuauLexer = lexer, LuauScan = loadPlugin("Lib/LuauScan", { modules = { LuauLexer = lexer } }) },
})

local Game = {}

Game.lexer = lexer
Game.points = points

function Game.remote(name: string, className: string?): any
	local class = className or "RemoteFunction"
	local self: any = { isInstance = true, callbacks = {} }
	return setmetatable(self, {
		__index = function(_: any, key: string): any
			if key == "IsA" then return function(_: any, wanted: string): boolean
				return wanted == class
			end end
			if key == "GetFullName" then return function(): string
				return name
			end end
			if key == "Name" then return name end
			error(`{key} is a callback member of RemoteFunction; you can only set the callback value, get is not available`)
		end,
		__newindex = function(_: any, key: string, value: any)
			if class ~= "RemoteFunction" then error(`{key} can't be set on {name}`) end
			self.callbacks[key] = value
		end,
	})
end

function Game.withPoints(source: string, plan: any): string
	local lines = string.split(source, "\n")
	for _, point in plan.points do
		local line = lines[point.line]
		lines[point.line] = `LOG({point.message}){if string.find(line, "^%s*;") then "" else ";"} {line}`
	end
	return table.concat(lines, "\n")
end

-- One VM: scripts run in it share `_G`.
function Game.vm(): any
	local vm: any = { G = {}, log = {} }
	vm.environment = {
		_G = vm.G,
		task = task,
		LOG = function(text: string)
			table.insert(vm.log, text)
		end,
		typeof = function(value: any): string
			return if type(value) == "table" and rawget(value, "isInstance") then "Instance" else typeof(value)
		end,
	}
	-- Returns the plan, once the script and what it deferred have run.
	function vm.run(source: string, globals: { [string]: any }?): any
		local environment = table.clone(vm.environment)
		for name, value in globals or {} do
			environment[name] = value
		end
		local plan = points.Plan(source, "Shop")
		luau.load(Game.withPoints(source, plan), { debugName = "Shop", environment = environment } :: any)()
		task.wait()
		return plan
	end
	vm.invokes = loadPlugin("Lib/Invokes", { globals = vm.environment })
	function vm.calls(): { any }
		local found: { any } = {}
		vm.invokes.Connect(function(call: any)
			if not table.find(found, call) then table.insert(found, call) end
		end)
		return found
	end
	return vm
end

return Game
