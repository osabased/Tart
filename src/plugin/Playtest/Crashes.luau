--!strict

-- The variables of an unhandled error in a playtest Tart started, read while Studio's debugger holds it.
--
-- This owns ScriptDebuggerService.OnStopped. A DataModel that stops without one stays frozen, and the break mode is
-- everyone's, so nobody turns it on before both sides of the test are listening:
-- https://create.roblox.com/docs/reference/engine/classes/ScriptDebuggerService
--
-- Studio 0.751 breaks at once in the DataModel that sets the mode and up to 0.1 s later in the others, so each sets it.
-- A client's debugger comes up as much as 0.4 s after its scripts do. An OnStopped set before that can go unnoticed, which
-- froze the client at its first error.

local Bridge = require(script.Parent.Parent.Bridge)
local Buffer = require(script.Parent.Parent.Log.Buffer)
local Loans = require(script.Parent.Loans)
local Locals = require(script.Parent.Locals)
local Path = require(script.Parent.Parent.Path)
local Source = require(script.Parent.Parent.Exec.Source)

-- One that fails every frame stops every frame, and the frame after a stop tells the game that no time has passed.
local MAX_ERRORS = 5
local MAX_STOPS = 10
local READY_SECONDS = 5

-- The published types lack the debugger's.
local Enums: any = Enum

type Stop = { Reason: any, ThreadIds: { number }?, ExceptionText: string? }

local Crashes = {}

local debugger: any = nil
local isListening = false
local seen: { [string]: boolean } = {}
local errors, stops = 0, 0

local function resume(): any
	return { steppedType = Enums.DebuggerResumeType.Resume }
end

local function codeOf(frame: Locals.Frame): string?
	-- This plugin's own variables, and other plugins', are nobody's business.
	if frame.ScriptPath == "" or string.find(frame.ScriptPath, "^PluginDebugService") then return nil end
	local instance: any = Path.Resolve(frame.ScriptPath)
	if not instance or not instance:IsA("LuaSourceContainer") then return nil end
	local source = Source.Read(instance)
	return if source then string.split(source, "\n")[frame.Line] or "" else ""
end

local function read(stop: Stop)
	local message = stop.ExceptionText or ""
	if seen[message] then return end
	seen[message] = true
	errors += 1
	local stack = debugger:GetStackTrace((stop.ThreadIds :: { number })[1])
	local locals = Locals.Describe(message, stack.Frames, {
		Variables = function(frame: Locals.Frame): { Locals.Variable }
			return debugger:GetRootVariables(frame.Id)
		end,
		Children = function(reference: number): { Locals.Variable }
			return debugger:GetVariables(reference)
		end,
		Code = codeOf,
	})
	if locals then Buffer.Explain(message, locals) end
end

-- Stops holding errors, in every DataModel. OnStopped stays, for those already on their way.
local function quiet(): boolean
	return (pcall(function()
		game:GetService("ScriptDebuggerService" :: any):SetExceptionBreakMode(Enums.DebugBreakModeType.Never)
	end))
end

Loans.Define("break mode", quiet)

-- Tart's own breakpoints never stop anything, so this one is the person's. With OnStopped set, only a step stops
-- again, one line on, and by then it's gone.
local function handBack(stop: Stop): ...any
	Crashes.Stop()
	local thread: number? = if stop.ThreadIds then stop.ThreadIds[1] else nil
	if not thread or stop.Reason == Enums.ScriptStoppedReason.Pause then
		task.defer(function()
			debugger:Pause()
		end)
		return resume()
	end
	-- In the table the docs show for this, Studio 0.751 takes no notice of a step.
	return Enums.DebuggerResumeType.StepOver, thread
end

local function onStopped(stop: Stop): ...any
	if stop.Reason ~= Enums.ScriptStoppedReason.Exception then return handBack(stop) end
	stops += 1
	pcall(read, stop)
	if errors >= MAX_ERRORS or stops >= MAX_STOPS then quiet() end
	return resume()
end

-- Every request fails until the debugger is up. This one changes nothing: a mode set here would still be on its way to the
-- other DataModels when the next one is.
local function isUp(): boolean
	local deadline = os.clock() + READY_SECONDS
	while not pcall(function()
		debugger:GetThreads()
	end) do
		if os.clock() >= deadline then return false end
		task.wait()
	end
	return true
end

-- Makes this DataModel ready to be stopped, and says whether it is.
function Crashes.Listen(): boolean
	if isListening then return true end
	local isKnown = pcall(function()
		debugger = game:GetService("ScriptDebuggerService" :: any)
	end)
	if not isKnown or not isUp() then return false end
	seen, errors, stops = {}, 0, 0
	isListening = pcall(function()
		debugger.OnStopped = onStopped
	end)
	return isListening
end

-- Has errors stop this DataModel from now on, and says whether they do. Not for one that has stopped listening.
function Crashes.Break(): boolean
	return isListening and (pcall(function()
		debugger:SetExceptionBreakMode(Enums.DebugBreakModeType.Unhandled)
	end))
end

local function askSides(action: string): boolean
	for _, side in { "client", "server" } do
		local reached, result = Bridge.Invoke("peer", { action = action, context = side })
		if not reached or result.isError then return false end
	end
	return true
end

-- For the edit session, once the test is up. Says whether an error on either side is read from now on.
function Crashes.Watch(): boolean
	local isOn = Crashes.Listen() and askSides("watch") and Loans.Take("break mode", "never") and Crashes.Break() and askSides("break")
	if not isOn then Crashes.Stop() end
	return isListening
end

-- Leaves the debugger to the person, whose next test has nobody listening.
function Crashes.Stop()
	if isListening then
		quiet()
		isListening = false
		debugger.OnStopped = nil
	end
	Loans.Return("break mode")
end

return Crashes
