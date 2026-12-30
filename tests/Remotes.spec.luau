--!strict

-- Lib/Remotes against remotes that behave as documented: messages wait while nothing is connected and go
-- to whatever connects first, unreliable ones are lost instead, and a callback can't be read
-- (https://create.roblox.com/docs/scripting/events/remote).

local task = require("@lune/task")

local Serialize = require("../src/plugin/Exec/Serialize")
local loadPlugin = require("./loadPlugin")

local Spec = {}

local function signal(queues: boolean?): any
	local self: any = { listeners = {}, waiting = {} }
	function self.Connect(_: any, listener: any): any
		self.listeners[listener] = true
		local waiting = self.waiting
		self.waiting = {}
		for _, message in waiting do
			task.defer(listener, table.unpack(message))
		end
		return { Disconnect = function()
			self.listeners[listener] = nil
		end }
	end
	function self.Fire(...: any)
		if queues and next(self.listeners) == nil then table.insert(self.waiting, { ... }) end
		for listener in table.clone(self.listeners) do
			listener(...)
		end
	end
	function self.Count(): number
		local count = 0
		for _ in self.listeners do
			count += 1
		end
		return count
	end
	return self
end

local function folder(): any
	local root: any = { children = {}, DescendantAdded = signal(), Destroying = signal() }
	function root.QueryDescendants(): { any }
		return table.clone(root.children)
	end
	return root
end

local function add(root: any, className: string, path: string): any
	local remote: any = { ClassName = className, Name = path, Destroying = signal() }
	function remote.IsA(_: any, class: string): boolean
		return class == className
	end
	function remote.GetFullName(): string
		return path
	end
	function remote.IsDescendantOf(_: any, other: any): boolean
		return other == root and table.find(root.children, remote) ~= nil
	end
	function remote.Destroy()
		table.remove(root.children, table.find(root.children, remote))
		remote.Destroying.Fire()
	end
	if className == "RemoteFunction" then
		setmetatable(remote, { __index = function(_: any, key: string)
			error(`{key} is a callback member; you can only set the callback value, get is not available`)
		end })
	else
		remote.OnServerEvent = signal(className == "RemoteEvent")
		remote.OnClientEvent = signal(className == "RemoteEvent")
	end
	table.insert(root.children, remote)
	root.DescendantAdded.Fire(remote)
	return remote
end

local place: any = { QueryDescendants = function()
	error("lacking capability RobloxScript")
end }

local function load(invokes: any?, onClient: boolean?, services: { any }?): any
	place.GetService = function(): any
		return { IsServer = function(): boolean
			return not onClient
		end, IsEdit = function(): boolean
			return place.isEdit == true
		end }
	end
	local handover = loadPlugin("Lib/Handover", { globals = { game = { GetService = function() end } } })
	handover.Offer = function(args: any): any
		return { offered = args }
	end
	return loadPlugin("Lib/Remotes", {
		modules = {
			Failure = { Text = tostring },
			Handover = handover,
			Invokes = invokes or loadPlugin("Lib/Invokes", { globals = { _G = {} } }),
			Query = { Services = function(): { any }
				return services or {}
			end },
			Path = { Resolve = function(): any
				return nil
			end },
			Serialize = Serialize,
			InvokeWatch = { Playtest = function(players: number?): string return `started with {players}` end },
		},
		globals = { game = place },
	})
end

Spec["a playtest that records RemoteFunction calls is started from edit, and refused elsewhere"] = function()
	local Remotes = load()
	local ok, problem = pcall(Remotes.Playtest, 2)
	assert(not ok and string.find(problem, "call it from edit", 1, true), problem)
	place.isEdit = true
	local started = Remotes.Playtest(2)
	place.isEdit = nil
	assert(started == "started with 2", started)
end

local PLAYER = { Name = "Ada" }

local function has(text: any, expected: string)
	assert(type(text) == "string" and string.find(text, expected, 1, true), `expected {expected} in: {text}`)
end

local function lacks(text: string?, unexpected: string)
	assert(not string.find(text or "", unexpected, 1, true), `didn't expect {unexpected} in: {text}`)
end

Spec["watching again adds no listeners, and Stop and Destroy take them all away"] = function()
	local remotes, root = load(), folder()
	local buy, sell = add(root, "RemoteEvent", "A.Buy"), add(root, "RemoteEvent", "A.Sell")
	for _ = 1, 3 do
		assert(remotes.WatchAll(root) == 2)
	end
	assert(root.DescendantAdded.Count() == 1 and buy.OnServerEvent.Count() == 1)
	sell.Destroy()
	assert(sell.OnServerEvent.Count() == 0 and sell.Destroying.Count() == 0, "a destroyed remote is still held")
	remotes.Stop()
	assert(buy.OnServerEvent.Count() == 0 and buy.Destroying.Count() == 0)
	assert(root.DescendantAdded.Count() == 0 and root.Destroying.Count() == 0)
	remotes.WatchAll(root)
	assert(buy.OnServerEvent.Count() == 1, "it can't watch again after Stop")
end

Spec["watching the whole place keeps to its own services, some of Studio's being out of reach"] = function()
	local storage, workspace = folder(), folder()
	local remotes = load(nil, false, { storage, workspace })
	add(storage, "RemoteEvent", "A.Buy")
	add(workspace, "RemoteEvent", "B.Hit")
	assert(remotes.WatchAll(place) == 2)
end

Spec["a remote added later is watched, once the code that made it has connected"] = function()
	local remotes, root = load(), folder()
	remotes.WatchAll(root)
	local late = add(root, "RemoteEvent", "A.Late")
	assert(late.OnServerEvent.Count() == 0)
	task.wait(0.05)
	late.OnServerEvent.Fire(PLAYER, 1)
	has(remotes.Report(), "1x A.Late (client to server)")
end

Spec["each root names its own functions, and Clear doesn't hide them"] = function()
	local remotes, a, b = load(), folder(), folder()
	add(a, "RemoteFunction", "A.GetPrice")
	add(b, "RemoteFunction", "B.GetStock")
	local count, note = remotes.WatchAll(a)
	assert(count == 0)
	has(note, "A.GetPrice")
	lacks(select(2, remotes.WatchAll(b)), "A.GetPrice")
	remotes.Clear()
	has(remotes.Report(), "A.GetPrice, B.GetStock")
	remotes.Stop()
	has(remotes.Report(), "A.GetPrice, B.GetStock")
end

Spec["past the limit the newest calls stay, and the report says how many went"] = function()
	local remotes, root = load(), folder()
	local buy = add(root, "RemoteEvent", "A.Buy")
	remotes.WatchAll(root)
	for index = 1, 700 do
		buy.OnServerEvent.Fire(PLAYER, index)
	end
	local calls = remotes.Calls()
	assert(#calls == 500 and calls[1].captured[1] == 201 and calls[500].captured[1] == 700)
	has(remotes.Report(), "500 call(s) across 1 remote(s) (200 older ones dropped)")
	remotes.Clear()
	assert(#remotes.Calls() == 0)
end

Spec["messages the watch may have taken from the game are named, and only those"] = function()
	local remotes, root = load(), folder()
	local early, unreliable = add(root, "RemoteEvent", "A.Early"), add(root, "UnreliableRemoteEvent", "A.Aim")
	early.OnServerEvent.Fire(PLAYER, 1)
	early.OnServerEvent.Fire(PLAYER, 2)
	remotes.WatchAll(root)
	unreliable.OnServerEvent.Fire(PLAYER, 3)
	task.wait(0.05)
	early.OnServerEvent.Fire(PLAYER, 4)
	has(remotes.Report(), "the game missed them if it hadn't connected yet: A.Early (2)")
	lacks(remotes.Report(), "A.Aim (1)")
end

Spec["a call recorded from outside shows its outcome and drops the not-watched note"] = function()
	local remotes, root = load(), folder()
	local price, stock = add(root, "RemoteFunction", "A.GetPrice"), add(root, "RemoteFunction", "A.GetStock")
	remotes.WatchAll(root)
	remotes.Record(price, "client to server", "Ada", table.pack("Taco"), { results = table.pack(12), duration = 0.0025 })
	remotes.Record(price, "client to server", "Ada", table.pack("Nope"), { error = "no such item" })
	local report = remotes.Report()
	has(report, "2x A.GetPrice")
	has(report, "12")
	has(report, "(2.5ms)")
	has(report, "failed: no such item")
	has(report, "from edit: A.GetStock")
	remotes.Intercepted(stock)
	lacks(remotes.Report(), "not watched")
	assert(remotes.WatchAll(root) == 2, "an intercepted function counts as watched")
	stock.Destroy()
	assert(stock.Destroying.Count() == 0)
end

Spec["a shape offers the latest call's own arguments, once per remote"] = function()
	local remotes, root = load(), folder()
	local buy = add(root, "RemoteEvent", "A.Buy")
	remotes.WatchAll(root)
	local packet = buffer.fromstring("\0\255")
	buy.OnServerEvent.Fire(PLAYER)
	buy.OnServerEvent.Fire(PLAYER, "Sword", nil, packet, nil)
	local shapes = remotes.Shapes()
	assert(#shapes == 1 and shapes[1].calls == 2)
	assert(table.concat(shapes[1].signature, " ") == "string nil buffer nil", table.concat(shapes[1].signature, " "))
	local offered = shapes[1].sample.offered
	assert(offered.n == 4 and offered[3] == packet)
	has(shapes[1].args, "Sword")
end

Spec["Tart's own remotes are neither watched nor named"] = function()
	local remotes, root = load(), folder()
	local ours = add(root, "RemoteFunction", "TartHandover 1")
	local count, note = remotes.WatchAll(root)
	assert(count == 0 and note == nil and ours.Destroying.Count() == 0, tostring(note))
	has(remotes.Watch(ours), "Tart's own")
end

Spec["a watched playtest's calls are reported once each, with what isn't visible said"] = function()
	local hear: any, looks = nil, 0
	local remotes = load({
		-- The game sets its first handler after Tart is up.
		Connect = function(listener: any)
			looks += 1
			if looks > 1 then hear = listener end
		end,
		Covers = function(): boolean
			return true
		end,
		Lost = function(): number
			return 3
		end,
		Unseen = function(): { string }
			return { "r at Shop:1" }
		end,
	})
	local slow: any = { remote = "r at Shop:9", name = "OnServerInvoke", from = "Ada", args = { n = 1, "Taco" }, why = "no reply yet" }
	remotes.Calls()
	hear(slow)
	has(remotes.Report(), "no reply yet")
	slow.results, slow.duration, slow.ended = { n = 1, 12 }, 0.002, true
	hear(slow)
	hear({ remote = "r at Shop:9", name = "OnServerInvoke", args = { n = 1 }, hidden = { true }, partial = true, ended = true, why = "result not visible: x" })
	hear({ remote = "r at Shop:9", name = "OnServerInvoke", args = { n = 0 }, failed = true, ended = true, why = "" })
	local report = remotes.Report()
	for _, expected in { "3x r at Shop:9", "12", "(2.0ms)", "<not visible>", "some arguments may be missing", "result not visible: x", "failed: nil", "3 earlier RemoteFunction", "debugger couldn't see" } do
		has(report, expected)
	end
	lacks(report, "no reply yet")
	remotes.Clear()
	assert(#remotes.Calls() == 0)
end

Spec["on a client, what the server sends is recorded, and nobody sent it"] = function()
	local remotes, root = load(nil, true), folder()
	local paid = add(root, "RemoteEvent", "A.Paid")
	remotes.WatchAll(root)
	assert(paid.OnServerEvent.Count() == 0 and paid.OnClientEvent.Count() == 1)
	paid.OnClientEvent.Fire(5)
	local call = remotes.Calls()[1]
	assert(call.direction == "server to client" and call.from == nil and string.find(call.args, "5", 1, true), call.args)
end

return Spec
