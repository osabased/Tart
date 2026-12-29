--!strict

-- Runs the plugin's own modules under Lune, as Studio would in one DataModel, with the engine calls
-- the bridge and the playtest code make replaced by whatever the caller passes in.

local fs = require("@lune/fs")
local luau = require("@lune/luau")
local net = require("@lune/net")
local roblox = require("@lune/roblox")
local serde = require("@lune/serde")
local task = require("@lune/task")

local DataModel = {}

-- Studio lets a running thread defer itself and then yield; Lune drops that resume.
DataModel.task = setmetatable({
	defer = function(target: any, ...: any): any
		if type(target) ~= "thread" then return task.defer(target, ...) end
		return task.defer(task.spawn, target, ...)
	end,
	-- Studio returns the thread that will run; Lune returns another, which resumes it.
	delay = function(seconds: number?, target: any, ...: any): any
		local thread = if type(target) == "thread" then target else coroutine.create(target)
		task.delay(seconds, function(...: any)
			if coroutine.status(thread) == "suspended" then task.spawn(thread, ...) end
		end, ...)
		return thread
	end,
}, { __index = task })

-- What serde can't be given a value for.
local NULL = "\0null"

-- Studio's JSONEncode writes null for engine types and wraps a number JSON has no word for.
local function encodable(value: any): any
	if type(value) == "userdata" then return NULL end
	if type(value) == "number" and (value ~= value or math.abs(value) == math.huge) then
		return { m = NULL, t = "numeric", v = tostring(value) }
	end
	if type(value) ~= "table" then return value end
	local copy: any = {}
	for key, item in value do
		copy[key] = encodable(item)
	end
	return copy
end

function DataModel.JSONEncode(value: any): string
	return (string.gsub(serde.encode("json", encodable(value)), '"\\u0000null"', "null"))
end

export type Options = {
	root: string,
	name: string,
	placeId: number,
	isServer: boolean,
	isClient: boolean,
	services: { [string]: any },
	overrides: { [string]: any }?,
	request: ((options: any) -> any)?,
	openSocket: ((options: any) -> any)?,
	streams: { open: number }?,
	warn: ((...any) -> ())?,
	-- `_G` for the plugin's modules.
	globals: { [string]: any }?,
	-- Numbers that modules declare, by path and name, instead of their own.
	constants: { [string]: { [string]: number } }?,
	-- Seconds it has been running for.
	age: number?,
	-- DescendantAdded, in a playtest.
	adding: any?,
	-- More of the engine's globals, or others instead of the ones here.
	engine: { [string]: any }?,
}

local MAX_STREAM_CLIENTS = 4

local guidCount = 0

-- Every DataModel of a run loads the same modules, and compiling them is most of what one costs.
local compiled: { [string]: string } = {}

function DataModel.HttpService(options: Options): any
	-- One count for the whole DataModel, whoever opens them.
	local streams = options.streams or { open = 0 }
	return {
		GenerateGUID = function(_: any, _braces: boolean?): string
			guidCount += 1
			return string.format("%08d-0000-4000-8000-%012d", math.random(1, 99999999), guidCount)
		end,
		JSONEncode = function(_: any, value: any): string
			return DataModel.JSONEncode(value)
		end,
		JSONDecode = function(_: any, text: string): any
			return serde.decode("json", text)
		end,
		RequestAsync = function(_: any, request: any): any
			if not options.isServer then
				error("Http requests can only be executed by game server")
			end
			return (options.request :: any)(request)
		end,
		CreateWebStreamClient = function(_: any, _kind: any, request: any): any
			if streams.open >= MAX_STREAM_CLIENTS then
				error("too many stream clients")
			end
			streams.open += 1
			local client = (options.openSocket :: any)(request)
			local isOpen = true
			local function free()
				if isOpen then streams.open -= 1 end
				isOpen = false
			end
			client.Closed:Connect(free)
			local close = client.Close
			function client.Close(...: any): any
				free()
				return close(...)
			end
			return client
		end,
	}
end

-- The newest listener hears first, as in Studio.
function DataModel.Event(): any
	local listeners: { (...any) -> () } = {}
	return {
		Connect = function(_: any, fn: (...any) -> ())
			table.insert(listeners, 1, fn)
		end,
		Once = function(_: any, fn: (...any) -> ())
			table.insert(listeners, 1, fn)
		end,
		Fire = function(...: any)
			for _, fn in listeners do
				task.spawn(fn, ...)
			end
		end,
	}
end

-- Returns a `require` that takes a path under src/plugin, such as "Playtest/Session".
function DataModel.new(options: Options): (path: string) -> any
	local base = `{options.root}/src/plugin`
	local born = os.clock() - (options.age or 0)
	local loaded: { [string]: any } = {}
	local load: (path: string) -> any

	local function node(path: string): any
		return setmetatable({}, {
			__index = function(_: any, key: string): any
				if key == "__path" then
					return path
				elseif key == "Parent" then
					return node(string.match(path, "^(.*)/[^/]+$") or "")
				elseif key == "Name" then
					return string.match(path, "[^/]*$")
				elseif key == "IsA" then
					return function(_: any, class: string): boolean return class == "ModuleScript" end
				elseif key == "GetChildren" then
					-- Only those the test gives, since the real ones would need far more of the engine.
					return function(): { any }
						local children = {}
						for name in options.overrides or {} do
							if string.match(name, "^(.*)/[^/]+$") == path then table.insert(children, node(name)) end
						end
						return children
					end
				end
				return node(if path == "" then key else `{path}/{key}`)
			end,
		})
	end

	-- Frames in the order measured in Studio: PreAnimation, which edit never fires, then Heartbeat.
	local function signal(offset: number, fires: boolean): any
		return { Connect = function(_: any, handler: () -> ()): any
			local connected = fires
			task.spawn(function()
				while connected do
					task.wait(offset)
					if connected then handler() end
				end
			end)
			return { Disconnect = function() connected = false end }
		end, Wait = function() task.wait(offset) end }
	end

	local services: { [string]: any } = {
		HttpService = DataModel.HttpService(options),
		RunService = {
			IsServer = function() return options.isServer end,
			IsClient = function() return options.isClient end,
			IsEdit = function() return options.isServer and options.isClient end,
			PreAnimation = signal(1 / 120, not (options.isServer and options.isClient)),
			Heartbeat = signal(1 / 60, true),
			-- As in a window in the background.
			RenderStepped = signal(1 / 15, options.isClient),
		},
		GuiService = {},
		CaptureService = {},
		PluginGuiService = {},
		Stats = {},
		UserInputService = {},
	}
	for name, service in options.services do
		services[name] = service
	end

	local game = {
		Name = options.name,
		PlaceId = options.placeId,
		Loaded = DataModel.Event(),
		-- Never true on a playtest's server, as measured.
		IsLoaded = function() return options.isClient end,
		GetService = function(_: any, name: string): any
			return services[name] or error(`the sim has no {name}`)
		end,
	}

	-- What tells a plugin that anything in the place changed.
	local history: any = services.ChangeHistoryService
	for _, name in { "ItemChanged", "DescendantAdded", "DescendantRemoving" } do
		(game :: any)[name] = history and history.signals[name]
	end
	-- A playtest's, which has no undo history but does add instances.
	if options.adding then
		(game :: any).DescendantAdded = options.adding
	end

	local environment: { [string]: any } = {
		game = game,
		task = DataModel.task,
		_G = options.globals or {},
		time = function(): number
			return os.clock() - born
		end,
		warn = options.warn or function() end,
		Instance = history and history.Instance,
		Enum = setmetatable({}, {
			__index = function(_: any, enum: string): any
				return setmetatable({}, { __index = function(_: any, key: string): any
					return if enum == "RenderPriority" then { Name = key, Value = 0 } else key
				end })
			end,
		}),
		Vector2 = (roblox :: any).Vector2,
		require = function(target: any): any
			return load(target.__path)
		end,
	}

	for name, value in options.engine or {} do
		environment[name] = value
	end

	function load(path: string): any
		local override = (options.overrides or {} :: any)[path]
		if override ~= nil then
			return override
		end
		if loaded[path] ~= nil then
			return loaded[path]
		end
		local source = `{base}/{path}`
		local constants = (options.constants or {} :: any)[path]
		local key = if constants then source .. serde.encode("json", constants) else source
		if not compiled[key] then
			local file = `{source}.luau`
			local text = fs.readFile(if fs.isFile(file) then file else `{source}/init.luau`)
			for name, value in constants or {} do
				local count
				text, count = string.gsub(text, `(\nlocal {name} = )[%d.]+`, `%1{value}`)
				assert(count == 1, `{path} declares no number {name}`)
			end
			compiled[key] = luau.compile(text)
		end
		local env = table.clone(environment)
		env.script = node(if path == "init.server" then "" else path)
		local result = luau.load(compiled[key], { debugName = path, environment = env })()
		loaded[path] = result
		return result
	end
	return load
end

DataModel.net = net

return DataModel
