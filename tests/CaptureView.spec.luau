--!strict

local fs = require("@lune/fs")
local luau = require("@lune/luau")
local roblox: any = require("@lune/roblox")
local task = require("@lune/task")
local CameraHold = require("../src/plugin/Capture/CameraHold")
local Captures = require("./sim/Captures")
local loadPlugin = require("./loadPlugin")

local CFrame: any = roblox.CFrame
local Vector3: any = roblox.Vector3

local Spec: { [string]: () -> () } = {}

local function expect(label: string, actual: any, wanted: any): ()
	assert(actual == wanted, `{label}: expected {wanted}, got {actual}`)
end

local function signal(): any
	local handlers: { [any]: any } = {}
	return {
		Fire = function(...: any): ()
			for _, handler in table.clone(handlers) do
				handler(...)
			end
		end,
		Connect = function(_: any, handler: any): any
			local key = {}
			handlers[key] = handler
			return { Disconnect = function() handlers[key] = nil end }
		end,
		Wait = function() task.wait() end,
	}
end

type World = {
	Tool: any,
	modules: any,
	seen: { any },
	camera: any,
	-- What the pictures it gave the server since the last time are called.
	named: () -> string,
	selection: { any },
	bindings: () -> number,
	-- Every device chosen, and what the edit session was told, in order.
	chosen: { string },
	loan: any,
	loans: any,
	-- The one chosen, how the phone is turned, and how wide the view is.
	device: () -> string,
	studioTest: any,
}

type Options = {
	running: boolean?,
	client: boolean?,
	answer: string?,
	failShot: number?,
	width: number?,
	still: boolean?,
	guis: { any }?,
	-- Frames the UI keeps moving for after the device changed.
	slides: number?,
	held: string?,
	turned: string?,
	-- What stands in the workspace: name, middle and size.
	parts: { { any } }?,
	-- How much terrain there is.
	cells: number?,
}

-- A Studio small enough to step by hand: a camera, a render step, a game that moves the camera.
local Deadline = loadPlugin("Exec/Deadline")
local Scope = loadPlugin("Exec/Scope")

local function studio(options: Options): World
	local posts: { any } = {}
	local seen: { any } = {}
	local selection: { any } = { "a part" }
	local renderStepped, heartbeat = signal(), signal()
	local captures: any = nil
	local width = options.width or 320
	local chosen: { string } = {}
	local device = "default"
	local turned: { [string]: string } = { default = "LandscapeRight", xbox = "LandscapeRight", iphone_16 = options.turned or "Portrait" }
	-- Studio resizes the view some frames after it has answered.
	local viewport, resizesIn = { X = width, Y = width * 9 // 16 }, 0
	local slides = 0
	local studioTest = { EditModeActive = false }

	local stored: any = {
		CFrame = CFrame.new(1, 2, 3), Focus = CFrame.new(0, 0, 0), FieldOfView = 70, CameraType = "Custom",
	}
	local changed: { [string]: any } = {}
	local camera: any = setmetatable({}, {
		__index = function(_: any, key: string): any
			if key == "GetPropertyChangedSignal" then
				return function(_: any, property: string): any
					changed[property] = changed[property] or signal()
					return changed[property]
				end
			end
			if key == "ViewportSize" then
				return viewport
			end
			return stored[key]
		end,
		__newindex = function(_: any, key: string, value: any): ()
			stored[key] = value
			if changed[key] then changed[key].Fire() end
		end,
	})

	local parts: { any } = {}
	for index, part in options.parts or {} do
		parts[index] = {
			Name = part[1], Position = part[2], Size = part[3], IsA = function(_: any, class: string): boolean return class == "BasePart" end,
		}
	end
	local workspace: any = {
		CurrentCamera = camera,
		Terrain = if options.cells then { CountCells = function(): number return options.cells :: number end } else nil,
		QueryDescendants = function(): { any } return parts end,
		GetFullName = function(): string return "Workspace" end,
		-- A model too, whose box has all the terrain there could be in it.
		IsA = function(_: any, class: string): boolean return class == "Model" end,
		GetBoundingBox = function(): (any, any) return CFrame.new(0, 0, 0), Vector3.new(2044, 252, 2044) end,
	}

	local function resize()
		if device == "iphone_16" then
			viewport = if turned[device] == "Portrait" then { X = 413, Y = 735 } else { X = 735, Y = 413 }
		else
			viewport = { X = if device == "xbox" then 1920 else width, Y = if device == "xbox" then 1080 else width * 9 // 16 }
		end
	end

	local function frame(): ()
		if options.still then heartbeat.Fire() return end
		slides = math.max(0, slides - 1)
		resizesIn -= 1
		if resizesIn == 0 then resize() end
		captures.Frame(if options.running then { { priority = 200, run = function()
			camera.CFrame = camera.CFrame * CFrame.new(1, 0, 0)
		end } } else nil)
		for index = #seen + 1, #captures.taken do
			seen[index] = captures.taken[index].shown
			seen[index].ui = captures.taken[index].ui
		end
		renderStepped.Fire()
		heartbeat.Fire()
	end

	captures = Captures(function(): any
		return { CFrame = camera.CFrame, FieldOfView = camera.FieldOfView, selected = #selection, slides = slides, width = viewport.X }
	end, function(index: number): string?
		return if options.failShot == index then "lens cap" else nil
	end)

	local services: any = {
		Players = { LocalPlayer = { FindFirstChildOfClass = function(): any
			return { ScreenOrientation = { Name = options.held or "Sensor" }, QueryDescendants = function(_: any, class: string): { any }
				return if class == "ScreenGui" then options.guis or {} else { { AbsolutePosition = { X = slides, Y = 0 }, AbsoluteSize = { X = 9, Y = 9 } } }
			end }
		end } },
		StudioDeviceSimulatorService = {
			GetDeviceListAsync = function(): { string } return { "iphone_16", "xbox" } end,
			GetDeviceAsync = function(): string return device end,
			GetOrientationAsync = function(): any return { Name = turned[device] or "LandscapeRight" } end,
			SetDeviceAsync = function(_: any, id: string): ()
				task.wait()
				device = id
				resizesIn = 3
				slides = options.slides or 0
				table.insert(chosen, id)
			end,
			SetOrientationAsync = function(_: any, orientation: any): ()
				local way = orientation.Name
				assert(device == "iphone_16", "orientation can only be set on mobile (phone or tablet) devices")
				if turned[device] == way then return end
				turned[device] = way
				-- Unlike another device, this has its size at once.
				resize()
				table.insert(chosen, way)
			end,
		},
		StudioTestService = studioTest,
		CaptureService = captures.service,
		HttpService = { GenerateGUID = function(): string return "0123-4567-89ab-cdef" end },
		RunService = {
			RenderStepped = renderStepped,
			Heartbeat = { Wait = function(): () frame() task.wait() end },
			IsRunning = function(): boolean return options.running == true end,
			IsClient = function(): boolean return options.client ~= false end,
			BindToRenderStep = captures.Bind,
			UnbindFromRenderStep = captures.Unbind,
		},
		Selection = {
			Get = function(): { any } return selection end,
			Set = function(_: any, parts: { any }): () selection = parts end,
		},
	}

	local modules: any = {
		Bridge = {
			Connection = function(): any return { player = 1 } end,
			Invoke = function(_: string, asked: any): (boolean, any)
				task.wait()
				table.insert(chosen, asked.action)
				return true, {}
			end,
			Post = function(directive: any): (boolean, string)
				table.insert(posts, directive)
				task.wait()
				return true, options.answer or ""
			end,
		},
		CameraHold = CameraHold,
		Names = require("../src/plugin/Exec/Names"),
		Reply = require("../src/plugin/Exec/Reply"),
		Deadline = Deadline,
		Scope = Scope,
		Path = { Resolve = function(): (any, string) return nil, "no such path" end },
		Session = { IsRunning = function(): boolean return options.still == true end },
	}
	local folder: any = setmetatable({}, { __index = function(_: any, name: string): any return modules[name] end })
	modules.Capture = folder
	modules.Exec = folder
	modules.Playtest = folder
	modules.Parent = folder
	local enum: any = {
		CameraType = { Scriptable = "Scriptable" },
		RenderPriority = { First = { Value = 0 }, Last = { Value = 2000 } },
		ScreenshotCaptureResult = { Success = "Success" },
		UICaptureMode = { None = "none", All = "all" },
		ScreenOrientation = { Portrait = { Name = "Portrait" }, LandscapeLeft = { Name = "LandscapeLeft" }, LandscapeRight = { Name = "LandscapeRight" } },
	}

	local environment: any = {
		script = { Parent = folder },
		require = function(module: any): any return module end,
		game = { Name = "Place", GetService = function(_: any, name: string): any return services[name] or error(`no {name}`) end },
		workspace = workspace,
		Enum = enum,
		CFrame = CFrame,
		Vector3 = Vector3,
		Vector2 = { new = function(x: number, y: number): any return { X = x, Y = y } end },
		task = task,
		DateTime = { now = function(): any return { UnixTimestampMillis = os.clock() * 1000 } end },
	}
	local function run(name: string): any
		local source = string.gsub(fs.readFile(`src/plugin/{name}.luau`), "local FRAME_TIMEOUT = 5", "local FRAME_TIMEOUT = 0.1")
		return (luau.load :: any)(source, { debugName = name, environment = environment })()
	end
	modules.Lib = folder
	modules.Pictures = { NewId = function(): string return "0123456789ab" end }
	modules.Drawn = run("Exec/Drawn")
	modules.Shutter = run("Capture/Shutter")
	modules.Filing = run("Capture/Filing")
	modules.View = run("Capture/View")
	modules.Device = run("Capture/Device")
	modules.Loans = run("Playtest/Loans")
	modules.DeviceLoan = run("Capture/DeviceLoan")
	local Tool = run("Tools/CaptureView")
	return {
		Tool = Tool, modules = modules, seen = seen, camera = camera,
		selection = selection, chosen = chosen, loan = modules.DeviceLoan, loans = modules.Loans,
		device = function(): string return `{device} {turned.iphone_16} {viewport.X}` end, studioTest = studioTest,
		bindings = captures.Bound,
		named = function(): string
			local names = {}
			for _, picture in posts do table.insert(names, picture.name) end
			table.clear(posts)
			return table.concat(names, "|")
		end,
	}
end

local CAMERAS = {
	{ name = "door", pos = { 0, 5, 0 }, lookAt = { 0, 5, -10 }, fov = 40 },
	{ name = "door", pos = { 0, 50, 0 }, lookAt = { 0, 5, -10 } },
}

function Spec.AClientWithNothingAskedShowsWhatThePlayerSees()
	local world = studio({ running = true })
	local result, resultJob = world.Tool.Run({ context = "client" })
	assert(not result.isError, result.content[1].text)
	expect("one shot", #world.seen, 1)
	expect("HUD in it", world.seen[1].ui, "all")
	expect("never held", world.camera.CFrame.Y, 2)
	expect("unmarked", resultJob.plain, true)
	expect("nothing off", result.content[1].text, "What client 1 sees.")
	local guis = {}
	for index = 1, 7 do
		guis[index] = { Name = `Gui{index}`, Enabled = index == 7 }
	end
	world = studio({ running = true, guis = guis })
	expect("some off", world.Tool.Run({ context = "client" }).content[1].text, "What client 1 sees. Not shown, as Enabled is false: Gui1, Gui2, Gui3, Gui4, Gui5 and 1 more.")
end

function Spec.PosedViewsOfARunningGameLeaveTheHudOutAndGiveTheCameraBack()
	local world = studio({ running = true })
	local result, resultJob = world.Tool.Run({ context = "client", cameras = CAMERAS })
	assert(not result.isError, result.content[1].text)
	expect("repeated name", world.named(), "door|door 2")
	for index, height in { 5, 50 } do
		expect(`shot {index} HUD`, world.seen[index].ui, "none")
		expect(`shot {index} selection`, world.seen[index].selected, 0)
		expect(`shot {index} from the pose`, world.seen[index].CFrame.Y, height)
	end
	expect("fov", `{world.seen[1].FieldOfView} {world.seen[2].FieldOfView}`, "40 70")

	-- The game slides its camera one stud per frame and must never have started from a pose.
	expect("own height kept", world.camera.CFrame.Y, 2)
	assert(world.camera.CFrame.X > 4, "the game's own movement was lost")
	expect("own fov", world.camera.FieldOfView, 70)
	expect("own type", world.camera.CameraType, "Custom")
	expect("nothing left bound", world.bindings(), 0)
end

function Spec.AnErrorMidwayStillRestoresTheView()
	local world = studio({ running = true, failShot = 2 })
	local result = world.Tool.Run({ context = "client", cameras = CAMERAS })
	assert(not result.isError, "the first view should survive")
	assert(string.find(result.content[1].text, "door 2: .*lens cap"), result.content[1].text)
	expect("first run", world.named(), "door")
	expect("camera back", world.camera.CFrame.Y, 2)
	expect("nothing left bound", world.bindings(), 0)

	-- The view must be free for the next caller too.
	world.Tool.Run({ context = "client", cameras = CAMERAS })
	expect("second run", world.named(), "door|door 2")
end

function Spec.WhatItCantTakeAsAskedIsNamedAndTheRestIsTaken()
	local cameras: { any } = {}
	for index = 1, 23 do
		cameras[index] = { name = `v{index}`, pos = { 0, 5, 0 }, lookAt = { 0, 5, -10 } }
	end
	cameras[1].fov, cameras[2].fov, cameras[3].zoom = 150, 5, 2
	table.insert(cameras, { name = "flat", pos = { 0, 5 }, lookAt = { 0, 5, -10 } })
	table.insert(cameras, { name = "still", pos = { 0, 5, 0 }, lookAt = { 0, 5, 0 } })
	local world = studio({})
	local result = world.Tool.Run({ cameras = cameras, angles = { "top", "above", "left" } })
	assert(not result.isError, result.content[1].text)
	expect("taken", #world.seen, 24)
	expect("fov", `{world.seen[1].FieldOfView} {world.seen[2].FieldOfView}`, "120 5")
	expect("notice", result.notice, 'Not as asked: camera "v1" has fov 120, not 150: a camera goes from 1 to 120; '
		.. 'camera "v3" has no use for "zoom"; camera "flat" not taken: its pos isn\'t three numbers; '
		.. 'camera "still" not taken: its pos and lookAt are the same place; '
		.. 'there is no angle "above", only back, front, iso, left, ne, nw, right, top; '
		.. "one call takes 24 views, so these are left for another: left.")
	assert(string.find(result.content[1].text, result.notice, 1, true), "the text doesn't have it")

	local none = world.Tool.Run({ angles = { "above" } })
	assert(none.isError and string.find(none.content[1].text, 'no angle "above"', 1, true), none.content[1].text)
	expect("no other angles instead", #world.seen, 24)
	expect("nothing to say", world.Tool.Run({}).notice, nil)
end

function Spec.ACancelledCaptureStopsBetweenShotsAndGivesTheViewBack()
	local world = studio({ running = true })
	local deadline = Deadline.In(nil)
	local scope = Scope.Root(deadline, 0)
	Scope.Adopt(scope)
	local shots = {}
	for index = 1, 6 do
		shots[index] = { name = `v{index}`, pos = { 0, 5, 0 }, lookAt = { 0, 5, -10 } }
	end
	task.spawn(function()
		while #world.seen < 2 do
			task.wait()
		end
		Deadline.Cancel(deadline)
	end)
	world.Tool.Run({ context = "client", cameras = shots })
	Scope.Clean(scope)
	assert(#world.seen < 6, "it took every shot")
	expect("camera back", world.camera.CFrame.Y, 2)
	expect("nothing left bound", world.bindings(), 0)
end

function Spec.EachDeviceShowsThePlayersViewOnceItsUiIsStill()
	local world = studio({ running = true, width = 1576, slides = 3 })
	local result, job = world.Tool.Run({ devices = { "desktop", "phone", "phone portrait" } })
	assert(not result.isError, result.content[1].text)
	local names = "desktop 1576x886, phone 735x413, phone portrait 413x735"
	expect("what it says", result.content[1].text, `What client 1 sees on {names}.`)
	expect("labels", world.named(), (string.gsub(names, ", ", "|")))
	expect("packed", job.devices, true)
	for index, shot in world.seen do
		expect(`HUD in {index}`, shot.ui, "all")
		expect(`UI still in {index}`, shot.slides, 0)
	end
	task.wait()
	expect("switches", table.concat(world.chosen, " "), "hold device iphone_16 hold device LandscapeLeft Portrait iphone_16 default hold device")
	expect("all as it was for the next call", world.device(), "default Portrait 1576")

	local edit = studio({})
	local posed = edit.Tool.Run({ context = "plugin", devices = { "phone", "xbox" }, cameras = { CAMERAS[1] } })
	assert(not posed.isError, posed.content[1].text)
	expect("one camera in edit", edit.named(), "phone 735x413|xbox 1920x1080")
	expect("HUD out", edit.seen[1].ui, "none")
	expect("nobody told", table.concat(edit.chosen, " "), "iphone_16 LandscapeLeft xbox iphone_16 Portrait default")
end

function Spec.ADeviceIsNotShownAtTheSizeOfTheOneBefore()
	local world = studio({ running = true, turned = "LandscapeLeft" })
	world.Tool.Run({ devices = { "phone portrait", "console" } })
	expect("sizes", world.named(), "phone portrait 413x735|console 1920x1080")
	expect("shown at them", `{world.seen[1].width} {world.seen[2].width}`, "413 1920")
end

function Spec.AUiThatNeverHoldsStillIsTakenAnyway()
	local world = studio({ running = true, slides = 1e6 })
	world.Tool.Run({ devices = { "phone" } })
	expect("taken", #world.seen, 1)
end

function Spec.DevicesRefusedChangeNothing()
	for words, asked in {
		["there is no device \"fridge\""] = { devices = { "phone", "fridge" } },
		["1 to 6"] = { devices = {} },
		["can't hold this game upright: StarterGui.ScreenOrientation is LandscapeSensor"] = { devices = { "phone portrait" } },
		["one view"] = { devices = { "phone" }, cameras = CAMERAS },
	} :: { [string]: any } do
		local world = studio({ running = true, held = "LandscapeSensor" })
		local result = world.Tool.Run(asked)
		assert(result.isError and string.find(result.content[1].text, words, 1, true), result.content[1].text)
		expect("nothing chosen", #world.chosen, 0)
	end
end

function Spec.TheDeviceComesBackHoweverTheCaptureEnds()
	local failed = studio({ running = true, failShot = 1 })
	assert(failed.Tool.Run({ devices = { "phone" } }).isError, "the only shot failed")
	expect("after an error", failed.device(), "default Portrait 320")

	local cancelled = studio({ running = true, slides = 1e6 })
	local deadline = Deadline.In(nil)
	task.spawn(function()
		while #cancelled.chosen < 3 do task.wait() end
		Deadline.Cancel(deadline)
	end)
	Scope.Adopt(Scope.Root(deadline, 0))
	cancelled.Tool.Run({ devices = { "phone", "xbox" } })
	expect("after a cancel", cancelled.device(), "default Portrait 320")

	local unloaded = studio({ running = true, slides = 1e6 })
	local caller = task.spawn(function()
		Scope.Adopt(Scope.Root(Deadline.In(nil), 0))
		unloaded.Tool.Run({ devices = { "phone" } })
	end)
	while #unloaded.chosen < 3 do task.wait() end
	task.cancel(caller)
	Scope.CleanAll()
	task.wait(0.1)
	expect("after an unload", unloaded.device(), "default Portrait 320")
end

function Spec.TheEditSessionPutsBackWhatADeadClientCouldNot()
	local home = { id = "default", turned = "LandscapeRight" }
	for wasReturned, wanted in { [false] = "iphone_16 LandscapeLeft default", [true] = "" } do
		local world = studio({})
		world.loan.Hold({ home })
		world.loan.Hold({ { id = "iphone_16", turned = "LandscapeLeft" }, home })
		task.wait(0.05)
		expect("not while the test runs", #world.chosen, 0)
		if wasReturned then world.loan.Hold(nil) end
		world.studioTest.EditModeActive = true
		task.wait(0.1)
		expect(`returned: {wasReturned}`, table.concat(world.chosen, " "), wanted)
	end
	local other = studio({})
	other.loan.Hold({ { id = "xbox", turned = "LandscapeRight" } })
	other.loans.ReturnAll()
	expect("a multiplayer client's own device", #other.chosen, 0)
end

function Spec.WhatACaptureLeavesIsUndoneBeforeWhatItsTestBorrowed()
	local world = studio({})
	local order: { number } = {}
	world.loans.Undo("device", function() table.insert(order, #world.chosen) end)
	world.loan.Hold({ { id = "default", turned = "LandscapeRight" } })
	world.loans.ReturnAll()
	expect("the test's comes last", table.concat(order, " "), "1")
end

function Spec.APluginUnloadedMidCaptureGivesTheViewBack()
	local world = studio({ running = true })
	local caller = task.spawn(function()
		Scope.Adopt(Scope.Root(Deadline.In(nil), 0))
		world.Tool.Run({ context = "client", cameras = CAMERAS })
	end)
	while #world.seen < 1 do
		task.wait()
	end
	task.cancel(caller)
	Scope.CleanAll()
	expect("camera back", world.camera.CFrame.Y, 2)
	expect("nothing left bound", world.bindings(), 0)
	expect("selection", world.selection[1], "a part")
end

function Spec.EveryAngleItKnowsIsOffered()
	local world = studio({})
	local offered = world.Tool.Definition.inputSchema.properties.angles.items.enum
	expect("offered", table.concat(offered, " "), "back front iso left ne nw right top")
	for _, angle in offered do
		world.Tool.Run({ angles = { angle } })
		expect(angle, world.named(), angle)
	end
end

function Spec.WithoutATargetTheGroundIsNotWhatItFrames()
	local house = { "House", Vector3.new(30, 10, 0), Vector3.new(20, 20, 20) }
	local wall = { "Wall", Vector3.new(0, 10, 0), Vector3.new(600, 20, 1) }
	for size, parts in {
		["20x20x20"] = {
			{ "Baseplate", Vector3.new(0, -8, 0), Vector3.new(2048, 16, 2048) }, { "Terrain", Vector3.zero, Vector3.new(2044, 252, 2044) },
			{ "Grass", Vector3.new(0, -1, 0), Vector3.new(1000, 2, 512) }, house,
		},
		["600x20x20"] = { house, wall },
		["2044x252x2044"] = { { "Arena", Vector3.new(4000, 100, 0), Vector3.new(600, 20, 600) } },
	} do
		local result = studio({ parts = parts }).Tool.Run({ angles = { "front" } })
		assert(string.find(result.content[1].text, `of Workspace (size {size})`, 1, true), result.content[1].text)
	end
end

function Spec.TerrainIsFramedWhenNothingLargerThanASpawnStandsOnIt()
	local spawn = { "SpawnLocation", Vector3.new(0, 1, 0), Vector3.new(12, 1, 12) }
	local house = { "House", Vector3.new(30, 10, 0), Vector3.new(20, 20, 20) }
	for _, case: any in {
		{ parts = { spawn }, cells = 9, size = "2044x252x2044" },
		{ parts = { house }, cells = 9, size = "20x20x20, terrain left out" },
		{ parts = { spawn }, cells = 0, size = "12x1x12" },
	} do
		local result = studio(case).Tool.Run({ angles = { "front" } })
		assert(string.find(result.content[1].text, `of Workspace (size {case.size})`, 1, true), result.content[1].text)
	end
end

function Spec.TheEditCameraComesBackAsItWas()
	local world = studio({})
	world.Tool.Run({})
	expect("four angles", world.named(), "iso|front|left|back")
	expect("camera", world.camera.CFrame, CFrame.new(1, 2, 3))
	expect("type", world.camera.CameraType, "Custom")
end

function Spec.NoViewIsOneClearLine()
	local server = studio({ running = true, client = false }).Tool.Run({ context = "server" })
	assert(server.isError and string.find(server.content[1].text, "use context client"), server.content[1].text)
	local covered = studio({ still = true }).Tool.Run({})
	assert(covered.isError and string.find(covered.content[1].text, "playtest is running"), covered.content[1].text)
end

function Spec.AServersRefusalIsPassedOn()
	local refused = studio({ running = true, answer = "the disk is full" }).Tool.Run({})
	assert(refused.isError and string.find(refused.content[1].text, "the disk is full"), refused.content[1].text)
end

return Spec
