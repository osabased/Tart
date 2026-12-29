--!strict

-- A stand-in playtest DataModel holding the real plugin's modules. What it copies from Studio:
-- - each VM has its own require cache (https://create.roblox.com/docs/reference/engine/globals/LuaGlobals)
-- - a script starts as it is parented, Scripts on the server and LocalScripts on a client
-- - OnInvoke runs on a thread of its own, so cancelling the caller doesn't stop it
-- - tables cross a BindableFunction as copies, and one with a list part loses its named keys
--   (https://create.roblox.com/docs/scripting/events/bindable#argument-limitations)
-- - writing Source needs a plugin
-- - a function's environment holds the script it came from, and any script of the same VM may read it

local fs = require("@lune/fs")
local luau = require("@lune/luau")
local Roblox = require("@lune/roblox")
local serde = require("@lune/serde")
local task = require("@lune/task")

local Captures = require("./sim/Captures")
local DataModel = require("./sim/DataModel")
local History = require("./sim/History")
local Scripts = require("./sim/Scripts")

export type Options = {
	isServer: boolean?,
	isEdit: boolean?,
	-- workspace.SignalBehavior is Immediate, as in older places.
	immediate: boolean?,
	bridge: any?,
	-- A game still loading, whose scripts wait this long to start.
	startsAfter: number?,
	-- More services only the plugin may use, by name.
	pluginServices: { [string]: any }?,
	-- How many Heartbeats go by for each frame Studio draws: 1 with its window in front, 4 behind another, 0 with no display.
	heartbeatsPerFrame: number?,
}

type Vm = { isGame: boolean, required: { [any]: any }, globals: any }

return function(options: Options?): any
	local given: Options = options or {}
	local isServer = given.isServer ~= false
	local methods: any = {}
	local plugin: Vm = { isGame = false, required = {}, globals = {} }
	local running: Vm = { isGame = true, required = {}, globals = {} }
	local world: any = { notes = {} :: { string }, ctx = {} :: { [string]: any }, bridgeCalls = {} :: { any }, sent = {} :: { string }, logged = {} :: { any } }
	local execute: (instance: any, vm: Vm) -> any

	local function signal(): any
		local heard: { [any]: boolean } = {}
		return {
			Connect = function(_: any, listen: any): any
				heard[listen] = true
				return { Disconnect = function() heard[listen] = nil end }
			end,
			Fire = function(_: any, ...: any)
				for listen in heard do
					if given.immediate then task.spawn(listen, ...) else task.defer(listen, ...) end
				end
			end,
		}
	end

	local function new(className: string, vm: Vm): any
		local fields: any = { ClassName = className, Name = className }
		for _, name in { "ChildAdded", "ChildRemoved", "DescendantAdded" } do
			fields[name] = signal()
		end
		local self = setmetatable({ children = {}, attributes = {}, fields = fields }, {
			__index = function(self: any, key: string): any
				if methods[key] then return methods[key] end
				return if fields[key] ~= nil then fields[key] else methods.FindFirstChild(self, key)
			end,
			__newindex = function(self: any, key: string, value: any)
				if key == "Source" and vm.isGame then
					error("The current thread cannot write 'Source' (lacking capability PluginOrOpenCloud)")
				end
				if key == "Parent" then
					if fields.Parent then
						table.remove(fields.Parent.children, table.find(fields.Parent.children, self))
						fields.Parent.fields.ChildRemoved:Fire(self)
					end
					if value then table.insert(value.children, self) end
				end
				fields[key] = value
				if key == "Parent" and value then
					value.fields.ChildAdded:Fire(self)
					local above: any = value
					while above do
						for _, added in { self, table.unpack(self:GetDescendants()) } do
							above.fields.DescendantAdded:Fire(added)
						end
						above = above.fields.Parent
					end
				end
				if key == "Parent" and value and className == (if isServer then "Script" else "LocalScript") then
					if given.startsAfter then task.delay(given.startsAfter, execute, self, running) else task.spawn(execute, self, running) end
				end
			end,
		})
		return self
	end
	function methods.FindFirstChild(self: any, name: string): any
		for _, child in self.children do
			if child.fields.Name == name then return child end
		end
		return nil
	end
	function methods.FindFirstChildOfClass(self: any, class: string): any
		for _, child in self.children do
			if child.fields.ClassName == class then return child end
		end
		return nil
	end
	function methods.GetChildren(self: any): any
		return table.clone(self.children)
	end
	function methods.GetDescendants(self: any): any
		local found: { any } = {}
		for _, child in self.children do
			table.insert(found, child)
			local below: { any } = child:GetDescendants()
			table.move(below, 1, #below, #found + 1, found)
		end
		return found
	end
	function methods.IsA(self: any, class: string): boolean
		return self.fields.ClassName == class or class == "LuaSourceContainer" and self.fields.Source ~= nil
	end
	function methods.GetActor(self: any): any
		return self.fields.actor
	end
	function methods.GetFullName(self: any): string
		return self.fields.Name
	end
	function methods.Destroy(self: any)
		self.Parent = nil
	end
	function methods.SetAttribute(self: any, name: string, value: any)
		self.attributes[name] = value
		if self.fields[`{name}Changed`] then self.fields[`{name}Changed`]:Fire() end
	end
	function methods.GetAttributeChangedSignal(self: any, name: string): any
		self.fields[`{name}Changed`] = self.fields[`{name}Changed`] or signal()
		return self.fields[`{name}Changed`]
	end
	function methods.GetAttribute(self: any, name: string): any
		return self.attributes[name]
	end
	function methods.Clone(self: any): any
		local copy = new(self.fields.ClassName, plugin)
		copy.Name = self.fields.Name
		if self.fields.Source then copy.Source = self.fields.Source end
		for _, child in self.children do
			child:Clone().Parent = copy
		end
		return copy
	end
	local function cross(value: any): any
		assert(type(value) ~= "function", "a function can't cross a BindableFunction")
		if type(value) ~= "table" or rawget(value, "fields") then return value end
		assert(getmetatable(value) == nil, "a metatable can't cross a BindableFunction")
		local copy: any = {}
		for key, item in value do
			local isListed = type(key) == "number"
			if #value > 0 and not isListed then continue end
			assert(not isListed or key <= #value, "a sparse table can't cross a BindableFunction")
			copy[key] = cross(item)
		end
		return copy
	end
	function methods.Invoke(self: any, ...: any): ...any
		local arguments, results: any = table.pack(...), nil
		for index = 1, arguments.n do
			if type(arguments[index]) == "string" then table.insert(world.sent, arguments[index]) end
			arguments[index] = cross(arguments[index])
		end
		task.spawn(function()
			local returned = table.pack(pcall(self.fields.OnInvoke, table.unpack(arguments, 1, arguments.n)))
			for index = 2, returned.n do
				returned[index] = cross(returned[index])
			end
			results = returned
		end)
		while not results do
			task.wait()
		end
		if not results[1] then error(results[2], 0) end
		return table.unpack(results, 2, results.n)
	end

	local container = new("Folder", plugin)
	container.Name = "PlayerScripts"
	local heartbeat = {
		Wait = function()
			task.wait()
		end,
		Connect = function(): any
			return { Disconnect = function() end }
		end,
	}
	local replicated = new("Folder", plugin)
	-- What the player sees: whatever the test's code last put here.
	world.captures = Captures(function(): any
		return world.view
	end)
	world.guis = {}
	local isDrawing = false
	local function draw()
		local apart = given.heartbeatsPerFrame or 1
		if isDrawing or apart == 0 then return end
		isDrawing = true
		task.spawn(function()
			while true do
				task.wait(apart / 60)
				world.captures.Frame()
			end
		end)
	end
	local shared: any = setmetatable({
		ReplicatedStorage = replicated,
		HttpService = {
			GenerateGUID = function(): string
				return `guid-{math.random(1, 1e9)}`
			end,
			JSONEncode = function(_: any, value: any): string
				return DataModel.JSONEncode(value)
			end,
			JSONDecode = function(_: any, text: string): any
				return serde.decode("json", text)
			end,
		},
		Players = { LocalPlayer = {
			FindFirstChild = function(): any
				return container
			end,
			FindFirstChildOfClass = function(): any
				return { QueryDescendants = function(): { any }
					return if world.view == "shop" then { { Name = "Hud", Enabled = false } } else world.guis
				end }
			end,
		} },
		CaptureService = world.captures.service,
		RunService = {
			Heartbeat = heartbeat,
			BindToRenderStep = function(...: any)
				world.captures.Bind(...)
				draw()
			end,
			UnbindFromRenderStep = world.captures.Unbind,
			IsRunning = function(): boolean
				return given.isEdit ~= true
			end,
			RenderStepped = { Connect = function(_: any, handler: () -> ()): any
				local drawing = task.spawn(function()
					while true do
						task.wait()
						handler()
					end
				end)
				return { Disconnect = function() task.cancel(drawing) end }
			end },
			IsEdit = function(): boolean
				return given.isEdit == true
			end,
			IsServer = function(): boolean
				return isServer
			end,
			IsClient = function(): boolean
				return not isServer
			end,
		},
		ServerScriptService = container,
		CoreGui = new("CoreGui", plugin),
		Workspace = new("Workspace", plugin),
		UserInputService = {
			CreateVirtualInput = function(): any
				return { SendKey = function(_: any, isDown: boolean, key: any)
					table.insert(world.notes, `key {key} {isDown}`)
				end }
			end,
		},
	}, {
		__index = function()
			return {}
		end,
	})
	local pluginOnly: any = {
		ScriptEditorService = { GetEditorSource = function(_: any, target: any): string
			return `{target.fields.Source}\n-- unsaved edit`
		end },
		ChangeHistoryService = History.new(Scripts.new("DataModel", "game")),
		StudioService = { GetUserId = function(): number
			return 77
		end },
	}

	for name, service in given.pluginServices or {} do
		pluginOnly[name] = service
	end

	local function gameFor(vm: Vm): any
		local signals: any = pluginOnly.ChangeHistoryService.signals
		return {
			ItemChanged = signals.ItemChanged,
			DescendantAdded = signals.DescendantAdded,
			DescendantRemoving = signals.DescendantRemoving,
			QueryDescendants = function(): { any }
				return {}
			end,
			GetService = function(_: any, name: string): any
				if name == "PlayerScripts" then error("'PlayerScripts' is not a valid Service name") end
				if pluginOnly[name] then
					return if vm.isGame then error(`{name} needs a plugin (lacking capability Plugin)`) else pluginOnly[name]
				end
				if name == "RunService" and vm.isGame then
					-- As measured in Studio 0.751.
					return setmetatable({ IsEdit = function() error("The current thread cannot call 'IsEdit' (lacking capability PluginOrOpenCloud)") end }, { __index = shared.RunService })
				end
				return shared[name]
			end,
			FindFirstChild = function(_: any, name: string): any
				return if name == "PlayerScripts" then container else nil
			end,
		}
	end

	function execute(instance: any, vm: Vm): any
		local function load(target: any): any
			if type(target) == "string" then
				local from = if string.sub(target, 1, 6) == "@self/" then instance else instance.Parent
				target = from[string.match(target, "[^/]+$") :: string]
			end
			assert(target, `{instance.Name} required nothing`)
			if vm.required[target] == nil then vm.required[target] = execute(target, vm) end
			return vm.required[target]
		end
		local environment: any = {
			game = gameFor(vm),
			script = instance,
			_G = vm.globals,
			task = DataModel.task,
			DateTime = { now = function(): any
				return { UnixTimestampMillis = os.clock() * 1000 }
			end },
			collectgarbage = function(): number
				return 0
			end,
			debug = setmetatable({}, { __index = function()
				return function() end
			end }),
			warn = function(text: string)
				table.insert(world.notes, text)
			end,
			Enum = setmetatable({}, { __index = function(_: any, enum: string): any
				return setmetatable({}, { __index = function(_: any, item: string): any
					if enum == "RenderPriority" then return { Name = item, Value = 0 } end
					return item
				end })
			end }),
			Instance = { new = function(className: string): any
				return new(className, vm)
			end },
			typeof = function(value: any): string
				return if type(value) == "table" and rawget(value, "fields") then "Instance" else typeof(value)
			end,
			require = load,
			getfenv = getfenv,
		}
		for name, value in Roblox :: any do
			if environment[name] == nil then environment[name] = value end
		end
		return luau.load(instance.fields.Source, { debugName = instance.Name, environment = environment } :: any)()
	end

	local function mount(path: string, name: string): any
		local isFolder = fs.isDir(path)
		local source = if isFolder then `{path}/init.luau` else path
		local instance = new(if fs.isFile(source) then "ModuleScript" else "Folder", plugin)
		instance.Name = name
		if fs.isFile(source) then instance.Source = fs.readFile(source) end
		for _, entry in if isFolder then fs.readDir(path) else {} do
			if string.match(entry, "^init%.") then continue end
			mount(`{path}/{entry}`, (string.gsub(entry, "%.luau$", ""))).Parent = instance
		end
		return instance
	end

	local root = mount("src/plugin", "Tart")
	local contextStore: any = nil
	-- The server's count of ctx writes and clears.
	local placed: number = 0
	local bridge: any = {
		Connection = function(): any
			return { role = "server", maxMessageBytes = 1e6 }
		end,
		OnContext = function(listen: any)
			contextStore.OnChange(listen)
		end,
		CtxSet = function(key: string, value: any)
			world.beforeWrite()
			local settle = contextStore.Write(key, value)
			placed += 1
			settle(placed)
		end,
		CtxRead = function(key: string): any
			return world.ctx[key]
		end,
		CtxValues = function(): any
			return world.ctx
		end,
		CtxSnapshot = function(): any
			return { values = table.clone(world.ctx), notes = {}, writes = {} }
		end,
		CtxClear = function(): boolean
			return true
		end,
		Tell = function() end,
		CtxNote = function(text: string): boolean
			table.insert(world.notes, text)
			return true
		end,
		Invoke = function(name: string, arguments: any, _timeout: number?, fromGame: boolean?): (boolean, any)
			if name == "broken" then error("the socket is gone") end
			local Scope = world.plugin("Exec/Scope")
			table.insert(world.bridgeCalls, { name = name, arguments = arguments, fromGame = fromGame, depth = Scope.Depth(), deadline = Scope.Deadline() })
			return true, { content = { { type = "text", text = `ran {name}` } } }
		end,
		Post = function(message: any): (boolean, string)
			table.insert(world.bridgeCalls, message)
			return true, if message.kind == "picture" or message.kind == "picture_notes" then "" else "saved"
		end,
	}
	plugin.required[root.Bridge] = bridge
	plugin.required[root.Log.Buffer] = { written = 0, Since = function(): (any, number)
		return {}, 0
	end }

	plugin.required[root.Log.Settle] = { Run = function(run: () -> any): (any, { any }, number)
		return run(), world.logged, world.linesLost or 0
	end }

	world.container = container
	world.gameGlobals = running.globals
	world.gameModules = running.required
	world.replicated = replicated
	function world.breakGame()
		root.GameMain.Source = "error('main broke')"
	end
	-- Runs as a write from the game reaches the plugin.
	world.beforeWrite = task.wait
	-- Another context wrote to the timeline's ctx.
	function world.hear(key: string, value: any)
		placed += 1
		contextStore.Set(key, value, placed)
	end
	function world.hearClear()
		placed += 1
		contextStore.Clear(placed)
	end
	function world.module(name: string, source: string, parent: any?): any
		local module = new("ModuleScript", plugin)
		module.Name = name
		module.Source = source
		module.Parent = parent or container
		return module
	end
	-- Runs code as a script of the game would.
	function world.inGame(source: string): any
		local module = new("ModuleScript", plugin)
		module.Source = source
		return execute(module, running)
	end
	-- Requires one of the plugin's modules in the plugin's VM.
	function world.plugin(path: string): any
		local target = root
		for segment in string.gmatch(path, "[^/]+") do
			target = target[segment]
		end
		if plugin.required[target] == nil then plugin.required[target] = execute(target, plugin) end
		return plugin.required[target]
	end
	contextStore = world.plugin("Bridge/ContextStore")
	world.ctx = contextStore.values
	-- As Bridge/Dispatch runs a tool. Cancel `deadline` to do what the server's tool/cancel does.
	function world.tool(name: string, arguments: any, deadline: any?): (any, any)
		local Scope = world.plugin("Exec/Scope")
		local given = deadline or world.plugin("Exec/Deadline").In(nil)
		local scope = Scope.Root(given, 1)
		scope.asked = "a-1"
		Scope.Adopt(scope)
		local reply, job = world.plugin(`Tools/{name}`).Run(arguments, { deadline = given })
		Scope.Rest(scope, false)
		Scope.Clean(scope)
		return reply, job
	end
	return world
end
