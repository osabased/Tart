--!strict

local loadPlugin = require("./loadPlugin")

local Spec = {}

local function load(given: any?, studio: any?): any
	local signal = { Connect = function(): any return { Disconnect = function() end } end, Wait = function() end }
	local held = studio or {}
	local service: any = setmetatable(held, { __index = function(_: any, key: string): any return if key == "Heartbeat" then signal else {} end })
	local modules: any = {}
	for _, name in { "Bridge", "CaptureLog", "Failure", "GameVm", "Sampler", "Samples", "Snippet" } do
		modules[name] = {}
	end
	for name, module in given or {} do
		modules[name] = module
	end
	return loadPlugin("Lib/Profile", { modules = modules, globals = { game = {
		GetService = function(): any return service end,
		QueryDescendants = function(): any return {} end,
		GetObjects = function(): any return held.GetObjects() end,
	} } })
end

Spec["LibMP is put where the place finds it and count_lines doesn't, or it says why not"] = function()
	local studio: any = { FindFirstChild = function() end, GetObjects = function() error("it is off sale", 0) end }
	local module, problem = load(nil, studio).Install()
	assert(not module and string.find(problem, "it is off sale", 1, true), problem)
	local asset: any = { IsA = function(): boolean return true end }
	local isGone, tag = false, nil
	local folder = { IsA = function(): boolean return false end, FindFirstChildWhichIsA = function(): any return asset end, Destroy = function() isGone = true end }
	function studio.GetObjects(): any return { folder } end
	function studio.AddTag(_: any, _instance: any, given: string) tag = given end
	assert(load(nil, studio).Install() == asset and asset.Name == "LibMP" and asset.Parent == studio)
	assert(isGone and tag == "excludeLOC")
	function studio.GetObjects(): any return { asset } end
	assert(load(nil, studio).Install() == asset)
	function studio.GetObjects(): any return {} end
	assert(not load(nil, studio).Install())
end

local function outcome(fields: any): any
	local full = { label = "it", calls = 500, errors = 0, seconds = 2, allocatedKbPerCall = 10 }
	for key, value in fields do
		full[key] = value
	end
	return full
end

local function report(perCallMs: number): any
	return {
		frameP95Ms = 5,
		labels = { { name = "::it", count = 500, inclusiveMs = perCallMs * 500, worstFrameMs = perCallMs * 10 } },
	}
end

Spec["code that failed isn't better for having done less"] = function()
	local Compare = load().Compare
	local old = outcome({ report = report(1) })
	local broken = Compare(old, outcome({ calls = 0, allocatedKbPerCall = 0, error = "load failed: no such module" }))
	assert(not broken.better and string.find(broken.text, "no such module", 1, true), broken.text)
	local raising = Compare(old, outcome({ errors = 500, allocatedKbPerCall = 1, report = report(0.1) }))
	assert(not raising.better and string.find(raising.text, "500 of 500 calls errored", 1, true), raising.text)
	assert(Compare(old, outcome({ report = report(0.5) })).better)
end

Spec["a report names the labels, the heaviest scopes and what filled the slowest frames"] = function()
	local row = { name = "Shop::update", group = "Script", count = 4, selfMs = 3, inclusiveMs = 8, maxMs = 5, worstFrameMs = 6, worstFrameId = 2, worstFrameAbsoluteId = 102 }
	local text = load({ Samples = { Render = function(): string return "Buoys.sway 40%" end } }).Summarise({
		frames = 3, spanMs = 50, frameMeanMs = 16.7, frameP95Ms = 20, frameMaxMs = 21, frameMaxId = 2, frameMaxAbsoluteId = 102,
		heapStartMb = 10, heapEndMb = 12.5, labels = { row }, top = { row }, samples = {},
		spikes = { { frameId = 2, absoluteId = 102, cpuMs = 21, top = { { name = "Physics", selfMs = 9 } } } },
	})
	for _, said in { "3 frames over 50ms", "max 21.00ms (frame 2, which Studio's MicroProfiler calls 102)", "(+2.5)", "Shop::update: 8.00 (4, 2.000, 5.00), 6.00 in frame 2", "top 1 scopes", "3.00 (8.00, 4, 5.00) Shop::update [Script]", "frame 2: 21.00 -- Physics 9.00", "Buoys.sway 40%" } do
		assert(string.find(text, said, 1, true), `no "{said}" in\n{text}`)
	end
end

Spec["a comparison without captures says that time wasn't compared"] = function()
	local delta = load().Compare(outcome({}), outcome({}))
	assert(string.find(delta.text, "time wasn't measured", 1, true) and not string.find(delta.text, "no meaningful change", 1, true), delta.text)
end

Spec["a capture without frames still lists the functions the script profiler named"] = function()
	local Profile = load({
		Sampler = { Start = function() end, Stop = function() end, Read = function(): any return {} end },
		Samples = { Render = function(): string return "Buoys.sway 40%" end },
		Scope = { Owe = function(run: () -> ()): () -> () return run end, Wait = function() end },
	})
	local control = setmetatable({ CaptureToBufferSync = function(): buffer return buffer.create(1) end }, { __index = function(): any return function() end end })
	local session = {
		IsValid = function(): boolean return true end,
		Dispose = function() end,
		FetchGlobalDesc = function(): any return { TickToMsCpu = 1 } end,
		GetFrameIdMin = function(): number return 0 end,
		GetFrameIdMax = function(): number return 0 end,
	}
	function Profile.LibMP(): any
		return { Control = control, Session = { OpenFromBuffer = function(): any return session end } }
	end
	local text = Profile.Observe(1, { dump = true })
	assert(string.find(text, "Buoys.sway 40%", 1, true) and string.find(text, "recorded no frames", 1, true), text)
	assert(Profile.LastBuffer == nil, "it offers a capture that holds nothing")
end

Spec["a profiler that refuses says why in the profile, and the load still ran"] = function()
	local modules: any = {
		Samples = loadPlugin("Lib/Samples"),
		Scope = { Owe = function(run: () -> ()): () -> () return run end },
	}
	modules.Sampler = loadPlugin("Lib/Sampler", { modules = { Host = {}, Samples = modules.Samples }, globals = { game = { GetService = function(): any
		return {
			IsServer = function(): boolean return true end,
			ServerStart = function() error("the script profiler is already running", 0) end,
		}
	end } } })
	local Profile = load(modules)
	function Profile.LibMP(): (any, string) return nil, "no LibMP" end
	local ran = false
	Profile.Capture(8, function() ran = true end)
	local text = modules.Samples.Render(Profile.LastSamples)
	assert(ran and string.find(text, "the script profiler is already running", 1, true), text)
end

return Spec
