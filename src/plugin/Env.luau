--!strict

-- What a snippet sees as `tart`. Built once and handed to every snippet and every timeline event,
-- so they all have the same vocabulary whichever DataModel and VM they happen to be running in.

local Bridge = require(script.Parent.Bridge)
local Drawn = require(script.Parent.Exec.Drawn)
local Host = require(script.Parent.Exec.Host)
local Inject = require(script.Parent.Exec.Inject)
local Libs = require(script.Parent.Exec.Libs)
local Path = require(script.Parent.Path)
local Reply = require(script.Parent.Exec.Reply)
local Runner = require(script.Parent.Exec.Runner)
local Scope = require(script.Parent.Exec.Scope)
local Steps = require(script.Parent.Exec.Steps)
local Pictures = require(script.Parent.Lib.Pictures)
local Play = require(script.Parent.Lib.Play)
local Query = require(script.Parent.Lib.Query)
local Scene = require(script.Parent.Lib.Scene)
local ScriptEdit = require(script.Parent.Lib.ScriptEdit)
local Tree = require(script.Parent.Lib.Tree)

local state: { [string]: any } = {}

local Env: { [string]: any } = {
	Bench = require(script.Parent.Lib.Bench),
	Canvas = require(script.Parent.Lib.Canvas),
	Equiv = require(script.Parent.Lib.Equiv),
	Exploit = require(script.Parent.Lib.Exploit),
	Lint = require(script.Parent.Lib.Lint),
	Load = require(script.Parent.Lib.Load),
	Profile = require(script.Parent.Lib.Profile),
	Remotes = require(script.Parent.Lib.Remotes),
	Scene = Scene,
	Style = require(script.Parent.Lib.Style),
	Serialize = require(script.Parent.Exec.Serialize),
	Game = require(script.Parent.Exec.GameVm),
	Find = Query.Find,
	Rows = Query.Rows,
	Tree = Tree,
	Count = Query.Count,
	Grep = Query.Grep,
	Resolve = Path.Resolve,
	Edit = ScriptEdit.Edit,
	Drawn = Drawn.Frames,
	Shot = Pictures.Shot,
	Film = Pictures.Film,
	Screen = Play.Screen,
	OnEnd = Scope.OnEnd,
	Undo = Steps.Undo,
	input = require(script.Parent.Lib.Input),
	state = state,
	lib = Libs.Table,
}

function Env.reset()
	table.clear(state)
	Libs.Reset()
end

-- General 1-line Instance builder: sets properties first, Parent last.
function Env.Make(className: string, props: { [string]: any }?, parent: Instance?): Instance
	-- Only a plugin may write Source, so scripts are made where that's allowed.
	local source: string? = if props then props.Source else nil
	local inst: any = if source then Host.NewScript(className, source) else Instance.new(className)
	local targetParent: Instance? = parent
	if props then
		for key, value in props do
			if key == "Parent" then
				targetParent = value
			elseif key ~= "Source" then
				inst[key] = value
			end
		end
	end
	if targetParent then
		inst.Parent = targetParent
	end
	return inst
end

function Env.Render(canvas: any, name: string?, options: { upload: boolean?, groupId: number? }?): (boolean, string)
	local serverUpload = false
	if options and options.upload then
		if type(canvas) ~= "table" or not canvas.Upload then
			return false, "upload needs a Canvas, not a recording"
		end
		-- Studio's own upload when it's enabled and the user owns it; otherwise the server does
		-- it over Open Cloud.
		serverUpload = options.groupId ~= nil or canvas:Upload(name or "tart-canvas") == nil
	end
	local recording = if type(canvas) == "table" and canvas.Recording then canvas:Recording() else canvas
	if type(recording) ~= "table" then
		return false, "Render wants a Canvas, or the table its Recording() gave you"
	end
	recording.name = name
	if serverUpload then
		recording.upload = true
		recording.groupId = options and options.groupId
		recording.userId = Host.UserId()
	end
	return Bridge.Post(recording)
end

-- Returns ok, the tool's text, and its structured data when it sent any (run_luau with format json).
function Env.Tool(name: string, arguments: { [string]: any }?): (boolean, string, any)
	local reached, result = Bridge.Invoke(name, arguments, 120)
	if not reached then
		return false, tostring(result), nil
	end

	return result.isError ~= true, table.concat(Reply.Texts(result), "\n"), result.structuredContent
end

-- Built once at load: protects built-ins from accidental overwrite (`tart.Find = nil`).
Env.Proxy = setmetatable({}, {
	__index = Env,
	__newindex = function(_: any, key: any)
		error(`tart.{tostring(key)} is built in; use tart.state.{tostring(key)}`, 2)
	end,
})
Libs.Env = Env.Proxy
Inject.Names = Env
if Steps.CanRecord then Runner.Record = Steps.Begin end

return Env
