--!strict

-- The game's side of Exec/GameVm.luau: Tart's own modules, loaded in the game's VM, and the one
-- function the plugin calls them through. `home` holds them, outside the DataModel.

local root = script.Parent

return function(home: any)
	-- First: everything below is built on it.
	local Deadline = require(root.Exec.Deadline)
	local Host: any = require(root.Exec.Host)
	local toPlugin: BindableFunction, toGame: BindableFunction = home.ToPlugin, home.ToGame
	Host.Connect(toPlugin)

	local Bridge: any = require(root.Bridge)
	local Env: any = require(root.Env)
	local Libs = require(root.Exec.Libs)
	local Marks: any = require(root.Lib.Marks)
	local Part = require(root.Timeline.Part)
	local Query = require(root.Lib.Query)
	local Runner = require(root.Exec.Runner)
	local Scope = require(root.Exec.Scope)
	local Snippet = require(root.Exec.Snippet)
	local Wire = require(root.Exec.Wire)

	-- A script's text is only readable in the plugin, so what needs it is asked there.
	function Env.Grep(target: any, pattern: string): { string }
		if type(target) == "string" then return Query.Grep(target, pattern) end
		return Host.Ask("Query", "Grep", target, pattern)
	end

	function Query.LinesOf(script: LuaSourceContainer): number
		return Host.Ask("Query", "LinesOf", script)
	end

	function Env.Rows(instances: { Instance }, fields: { [any]: any }?): { any }
		local column: any = if fields then table.find(fields :: any, "lines") else nil
		if not column then return Query.Rows(instances, fields :: any) end

		local counts: { [Instance]: number? } = {}
		for index: number, row: any in Host.Ask("Query", "Rows", instances, { "lines" }) do
			counts[instances[index]] = row.lines
		end
		local readable: { [any]: any } = table.clone(fields :: any)
		table.remove(readable, column)
		readable.lines = function(instance: Instance): any
			return counts[instance]
		end
		return Query.Rows(instances, readable)
	end

	-- The calls being worked on, so the plugin can cancel one.
	local working: { [string]: Scope.Scope } = {}

	local operations: { [string]: (...any) -> ...any } = {
		Cancel = function(call: string)
			local scope: Scope.Scope? = working[call]
			if scope then Deadline.Cancel(scope.deadline) end
		end,
		Learn = Bridge.Learn,
		Marks = function(method: string, ...: any): ...any
			return Marks[method](...)
		end,
		Seed = Bridge.Seed,
		Snippet = function(request: any): any
			request.deadline = Scope.Deadline()
			return Snippet.Run(request)
		end,
		SyncLibs = Libs.Sync,
		RunPart = Part.Run,
	}

	-- Anything else is a dotted path on `tart`, like "Game.Run".
	local function find(path: string): any
		local found: any = Env
		for key in string.gmatch(path, "[^%.]+") do
			found = found[key]
		end
		return found
	end

	local function run(operation: string, ...: any): ...any
		local own = operations[operation]
		if own then return own(...) end
		local results: any = nil
		local ok: boolean, problem: any = Runner.Run(function(...: any): ()
			results = table.pack(find(operation)(...))
		end, { deadline = Scope.Deadline(), what = operation }, ...)
		if not ok then error(problem, 0) end
		return table.unpack(results, 1, results.n)
	end

	local function call(header: any, operation: string, ...: any): string
		if not header.call then return Wire.Pack(run(operation, ...)) end
		local scope = Scope.Root(Deadline.Receive(header.deadline), header.depth, header.call)
		Scope.Adopt(scope)
		working[header.call] = scope
		local results: any = table.pack(pcall(run, operation, ...))
		working[header.call] = nil
		if not results[1] then error(results[2], 0) end
		return Wire.Pack(table.unpack(results, 2, results.n))
	end

	toGame.OnInvoke = Wire.Answer(function(packed: string): string
		local reply: string = call(Wire.Unpack(packed))
		-- So whatever the caller does next sees every ctx write this made.
		Bridge.Flush()
		return reply
	end)

	-- getfenv on any function of ours, like the one in _G, gives its script. That mustn't lead to the others.
	for _, part in home:GetDescendants() do
		part.Parent = nil
	end
	Wire.Ask(toPlugin, "", "Ready")
end
