--!strict

-- Runs code inside the running game's own script VM, rather than the plugin's.
--
-- `require` caches per VM, so from the plugin it builds a *fresh* copy of a game module, without
-- the state the running game accumulated in it. Code about the running game has to run over there.
--
-- The way in is a Script in the game, which loads a copy of Tart's own modules in the game's VM and
-- answers one BindableFunction. A second one goes the other way, for the few things only a plugin
-- may do (HostInGame.luau). GameMain.luau is what runs over there.
--
-- The game's own scripts are strangers: a free model may listen for whatever appears. So the modules and
-- those two bindables never enter the DataModel. Only the Script does, with a bindable that hands them over
-- once, for a secret in the Script's Source, which the game can't read. Scripts of one VM can still get at
-- each other through a value's metamethods or the call stack, so what the game may ask for is limited here
-- (ANSWERS) and by the server (`fromGame`).
--
-- Everything here is created at runtime inside a playtest DataModel, so it disappears when the
-- playtest stops. Nothing touches the saved place.

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local ServerScriptService = game:GetService("ServerScriptService")

local Bridge = require(script.Parent.Parent.Bridge)
local Deadline = require(script.Parent.Deadline)
local Host = require(script.Parent.Host)
local Libs = require(script.Parent.Libs)
local Pictures = require(script.Parent.Parent.Lib.Pictures)
local Prompts = require(script.Parent.Parent.Lib.Play.Prompts)
local Query = require(script.Parent.Parent.Lib.Query)
local Scope = require(script.Parent.Scope)
local Sampler = require(script.Parent.Parent.Lib.Sampler)
local Snippet = require(script.Parent.Snippet)
local Wire = require(script.Parent.Wire)

local BRIDGE_NAME = "__TART_GameBridge"
-- How often a call that is still waiting looks whether the game removed the bridge.
local BRIDGE_CHECK_SECONDS = 0.25

local BRIDGE_SOURCE = [[
local ok, problem = pcall(function()
	local home = script:FindFirstChildOfClass("BindableFunction"):Invoke("%s")
	if typeof(home) ~= "Instance" then error("%s", 0) end
	require(home.GameMain)(home)
end)
if not ok then script:SetAttribute("Problem", tostring(problem)) end
]]
local IN_THE_WAY = "another script in this game got in the way of Tart's bridge script. Look for one that changes whatever is "
	.. "added to ServerScriptService or PlayerScripts, or use the plugin's VM (vm = plugin)"

-- All the running game can ask of the plugin.
local ANSWERS: { [string]: { string } } = {
	Bridge = { "CtxMeet", "CtxNote", "CtxRead", "CtxSet", "CtxSnapshot", "Invoke", "Post" },
	Host = { "NewScript", "UserId" },
	Pictures = { "Rest", "TakeFilm", "TakeShot" },
	Prompts = { "Shown" },
	Query = { "Grep", "LinesOf", "Rows" },
	Sampler = { "Read", "Start", "Stop" },
}

local GameVm = {}

type Installed = {
	script: Instance,
	toGame: BindableFunction,
	libs: { [string]: string },
	ready: boolean?,
	problem: string?,
	-- Opened when it is ready or can't be.
	waiting: { Deadline.Gate },
}

-- Server code goes in ServerScriptService; client code goes in this player's PlayerScripts, which
-- is the only container on a client where a LocalScript created at runtime will actually run.
local function container(): Instance
	if RunService:IsServer() then
		return ServerScriptService
	end
	local player = Players.LocalPlayer
	if not player then error("no LocalPlayer, so this isn't a client DataModel", 0) end
	local scripts = player:FindFirstChild("PlayerScripts")
	if not scripts then error("this client has no PlayerScripts yet", 0) end
	return scripts
end

-- The calls the game is working on, by the number the game knows them by.
local calls: { [string]: Scope.Scope } = {}
local nextCall: number = 0

local function answerGame(call: string, target: string, method: string, ...: any): ...any
	if not (ANSWERS[target] and table.find(ANSWERS[target], method)) then
		error(`the running game may not ask for {target}.{method}`, 0)
	end
	-- What a snippet asks for is part of the call that runs it.
	Scope.Adopt(calls[call] or Scope.Root(Deadline.In(nil), 0))
	if target == "Bridge" then
		local given: any = table.pack(Wire.Unpack((...)))
		if method == "Invoke" then return Wire.Pack(Bridge.Invoke(given[1], given[2], given[3], true)) end
		return Wire.Pack((Bridge :: any)[method](table.unpack(given, 1, given.n)))
	end
	local modules: { [string]: any } = { Host = Host, Pictures = Pictures, Prompts = Prompts, Query = Query, Sampler = Sampler }
	return modules[target][method](...)
end

local function bindable(name: string, parent: Instance): BindableFunction
	local created = Instance.new("BindableFunction")
	created.Name = name
	created.Parent = parent
	return created
end

local function settled(made: Installed)
	for _, gate in made.waiting do
		gate.Open()
	end
	table.clear(made.waiting)
end

-- Gives `home` to whoever knows the secret, once. The secret alone proves too little: a script that swaps this for
-- its own bindable is told it. So nothing may have come or gone in the bridge script either.
local function handOver(home: Instance, made: Installed): string
	local secret: string = HttpService:GenerateGUID(false)
	local door = bindable("Door", made.script)
	local function onChange()
		made.problem = IN_THE_WAY
		settled(made)
	end
	local connections: { RBXScriptConnection } = {
		made.script.ChildAdded:Connect(onChange),
		made.script.ChildRemoved:Connect(onChange),
	}
	door.OnInvoke = function(given: any): Instance?
		if given ~= secret or made.ready or made.problem then return nil end
		-- Signals may be deferred, and one from before this resumes ahead of it.
		task.defer(coroutine.running())
		coroutine.yield()
		if made.problem then return nil end
		for _, connection in connections do
			connection:Disconnect()
		end
		door.Parent = nil
		secret = ""
		return home
	end
	return secret
end

local function install(parent: Instance): Installed
	-- An earlier plugin's, when the plugin updated mid-playtest.
	local previous = parent:FindFirstChild(BRIDGE_NAME)
	if previous then
		previous:Destroy()
	end

	local home: any = Instance.new("Folder")
	local plugin: any = script.Parent.Parent
	for _, name in { "BridgeInGame", "Env", "Exec", "GameMain", "Lib", "Path", "Timeline" } do
		plugin[name]:Clone().Parent = home
	end
	-- Under the names the rest require, so the same modules work on both sides.
	home.BridgeInGame.Name = "Bridge"
	for _, name in { "GameVm", "Host" } do
		home.Exec[name]:Destroy()
		home.Exec[`{name}InGame`].Name = name
	end

	local bridge: any = Instance.new(if RunService:IsServer() then "Script" else "LocalScript")
	bridge.Name = BRIDGE_NAME
	bridge.Archivable = false
	local made: Installed = { script = bridge, toGame = bindable("ToGame", home), libs = {}, waiting = {} }
	bindable("ToPlugin", home).OnInvoke = Wire.Answer(function(call: string, target: string, ...: any): ...any
		if target == "Ready" then
			made.ready = true
			settled(made)
			return
		end
		return answerGame(call, target, ...)
	end)
	bridge.Source = string.format(BRIDGE_SOURCE, handOver(home, made), IN_THE_WAY)
	bridge:GetAttributeChangedSignal("Problem"):Connect(function() settled(made) end)
	-- Last, because parenting is what starts the script.
	bridge.Parent = parent
	return made
end

local installed: Installed? = nil

local function ensure(deadline: Deadline.Deadline): Installed
	if RunService:IsEdit() then
		error("there's no game VM in edit mode -- this needs a playtest. Start one with the playtest tool, or use the "
			.. "plugin context, which runs in Studio itself.", 0)
	end

	local parent = container()
	local current = installed
	if not current or current.script.Parent ~= parent then
		current = install(parent)
		installed = current
	end

	-- The bridge is an ordinary game script, so it starts on its own schedule, not ours.
	local now = current :: Installed
	local function failure(): string?
		return now.problem or now.script:GetAttribute("Problem") :: string?
	end
	if not now.ready and not failure() then
		local gate = Deadline.Gate()
		table.insert(now.waiting, gate)
		gate.Wait(deadline)
	end
	if now.ready then return now end

	local problem = failure()
	if not problem then
		-- It stays, so the next call gets what this one waited for, and one still waiting isn't cut off.
		error(`the game hadn't started Tart's bridge script {Deadline.Spent(deadline)}, so nothing ran. The game may still be loading or be busy; try again`, 0)
	end
	installed = nil
	error(`Tart couldn't load in the game's VM: {problem}`, 0)
end

-- The game keeps the time itself: two clocks would let a snippet start after its caller gave up. So this
-- waits for its answer even then, and only watches for a cancel, which the game can't see coming, and for a
-- bridge the game destroyed, whose answer never comes.
local function invoke(current: Installed, deadline: Deadline.Deadline, operation: string, ...: any): ...any
	nextCall += 1
	local call: string = tostring(nextCall)
	local scope = Scope.Inner(deadline)
	calls[call] = scope
	local header = { call = call, depth = scope.depth, deadline = Deadline.Send(deadline) }
	local packed: string = Wire.Pack(header, operation, ...)
	local callOff = Deadline.OnPassed(deadline, function()
		if Deadline.Cancelled(deadline) then pcall(Wire.Ask, current.toGame, Wire.Pack({}, "Cancel", call)) end
	end)
	local function over()
		callOff()
		calls[call] = nil
		Scope.Clean(scope)
	end

	local ok: boolean, reply: any = false, nil
	local answered = Deadline.Gate()
	-- Not a thread of the caller's run: a stopped caller must still have the game told.
	task.spawn(function()
		ok, reply = pcall(Wire.Ask, current.toGame, packed)
		over()
		answered.Open()
	end)
	while not answered.Wait(Deadline.In(BRIDGE_CHECK_SECONDS)) do
		if not current.script.Parent then
			over()
			error("the game removed Tart's bridge script during this call, so it may not have finished", 0)
		end
	end
	if not ok then error(reply, 0) end
	return Wire.Unpack(reply)
end

local function syncLibs(current: Installed, deadline: Deadline.Deadline)
	local incoming: { [string]: Libs.LibPayload } = {}
	local deleted: { string } = {}
	local sources = Libs.Sources()
	for name, entry in sources do
		if current.libs[name] ~= entry.hash then
			incoming[name] = { hash = entry.hash, source = entry.payload }
		end
	end
	for name in current.libs do
		if not sources[name] then table.insert(deleted, name) end
	end
	if next(incoming) == nil and #deleted == 0 then return end

	-- Recorded first: this yields, and another call must not ship the same libraries again.
	for name, entry in incoming do
		current.libs[name] = entry.hash
	end
	for _, name in deleted do
		current.libs[name] = nil
	end
	invoke(current, deadline, "SyncLibs", incoming, deleted)
end

-- Calls one of GameMain.luau's operations, or anything on the game's `tart` by its dotted path.
-- `deadline` covers all of it, in the game too.
-- Arguments and results cross as JSON. Raises when the game can't be reached, or what it raised.
function GameVm.Call(deadline: Deadline.Deadline, operation: string, ...: any): ...any
	local current = ensure(deadline)
	syncLibs(current, deadline)
	return invoke(current, deadline, operation, ...)
end

function GameVm.Snippet(request: Snippet.Request): Snippet.Outcome
	local ok: boolean, outcome: any = pcall(function(): any
		local current = ensure(request.deadline)
		syncLibs(current, request.deadline)
		local sent: any = table.clone(request)
		-- It crosses with the call.
		sent.deadline = nil
		return (invoke(current, request.deadline, "Snippet", sent))
	end)
	return if ok then outcome else { ok = false, text = tostring(outcome) }
end

GameVm.Run = Snippet.Runner(GameVm.Snippet)

-- Reads a live module, or one dotted `field` of it, by its dotted DataModel path.
function GameVm.Require(path: string, field: string?): (boolean, string, any)
	local called: boolean, ok: any, text: any, data: any = pcall(GameVm.Call, Scope.Deadline(), "Game.Require", path, field)
	if not called then return false, tostring(ok), nil end
	return ok, text, data
end

return GameVm
