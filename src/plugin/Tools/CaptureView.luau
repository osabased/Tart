--!strict

-- Takes pictures of the 3D view, or one on each of 1-6 devices, in edit or in a running test client, and has
-- the Tart server stitch up to six of them into one contact sheet: far fewer vision tokens than separate screenshots.
--
-- Edit and every test client go through the same steps: aim, wait until Studio has drawn that view, aim the next. The
-- pictures come out some frames later, and the server reads them from where Studio wrote them.

local Players = game:GetService("Players")
local RunService = game:GetService("RunService")

local Bridge = require(script.Parent.Parent.Bridge)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Device = require(script.Parent.Parent.Capture.Device)
local DeviceLoan = require(script.Parent.Parent.Capture.DeviceLoan)
local Filing = require(script.Parent.Parent.Capture.Filing)
local Path = require(script.Parent.Parent.Path)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Drawn = require(script.Parent.Parent.Exec.Drawn)
local Shutter = require(script.Parent.Parent.Capture.Shutter)
local View = require(script.Parent.Parent.Capture.View)

local DEFAULT_ANGLES: { string } = { "iso", "front", "left", "back" }

local ANGLE_DIRS: { [string]: Vector3 } = {
	iso = Vector3.new(-0.72, 0.58, 0.85).Unit,
	ne = Vector3.new(0.72, 0.58, 0.85).Unit,
	nw = Vector3.new(-0.72, 0.58, -0.85).Unit,
	front = Vector3.new(0, 0.18, 1).Unit,
	back = Vector3.new(0, 0.25, -1).Unit,
	left = Vector3.new(-1, 0.22, 0).Unit,
	right = Vector3.new(1, 0.22, 0).Unit,
	top = Vector3.new(0, 0.99, 0.12).Unit,
}
local ANGLES: { string } = {}
for angle in ANGLE_DIRS do
	table.insert(ANGLES, angle)
end
table.sort(ANGLES)

local MAX_VIEWS = 24
-- What Studio's own cameras can do.
local MIN_FOV, MAX_FOV = 1, 120

-- What is as wide and flat as Studio's baseplates is what a build stands on.
local GROUND_WIDTH, GROUND_HEIGHT = 512, 32
-- A SpawnLocation's. Where nothing is larger, terrain is what was built.
local SPAWN_WIDTH = 12

-- For a UI that never holds still.
local UI_TIMEOUT = 0.5
local AS_SEEN = "player"

local Tool = {}

Tool.Definition = {
	name = "capture_view",
	description = "Captures up to 24 views (custom cameras, preset angles around a target, or both) into labeled JPEG contact sheets of up to six, then restores the camera. context client captures the running game with its HUD hidden; without target, angles or cameras it is exactly what the player sees. Studio must not be minimized.",
	inputSchema = {
		type = "object",
		properties = {
			target = {
				type = "string",
				description = "Optional dotted path to a Model, BasePart, or Folder (defaults to Workspace).",
			},
			angles = {
				type = "array",
				description = 'Preset angles around target (default ["iso","front","left","back"]).',
				items = {
					type = "string",
					enum = ANGLES,
				},
			},
			cameras = {
				type = "array",
				description = "Custom shots, good for interiors and close-ups. Without angles too, only these are taken.",
				items = {
					type = "object",
					properties = {
						name = { type = "string" },
						pos = { type = "array", items = { type = "number" } },
						lookAt = { type = "array", items = { type = "number" } },
						fov = { type = "number" },
					},
					required = { "name", "pos", "lookAt" },
				},
			},
			devices = {
				type = "array",
				description = 'One view, the player\'s or one camera, on each of 1-6 devices: desktop, phone, tablet, console, "phone portrait" or a Studio device id. context defaults to client.',
				items = { type = "string" },
			},
			maxSide = {
				type = "integer",
				description = "Max width of a sheet in pixels (default 1568, 1120 for the player's view, 2048 for five or six views; never upscales the viewport).",
				minimum = 384,
				maximum = 8000,
			},
			context = {
				type = "string",
				description = "Which DataModel. Defaults to plugin, the edit view. server has no view.",
				enum = { "plugin", "server", "client" },
			},
			player = { type = "integer", description = "Which test client, 1-based.", minimum = 1, maximum = 8 },
		},
	},
	example = 'tart.capture_view({cameras: [{name: "front", pos: [0,120,300], lookAt: [0,80,0]}], maxSide: 2048})',
	tags = { title = "Capture 3D Contact Sheet", readOnly = true },
	timeoutMs = 60000,
}

local CAMERA_FIELDS: { [string]: any } = Tool.Definition.inputSchema.properties.cameras.items.properties

local function isGround(size: Vector3): boolean
	return math.min(size.X, size.Z) >= GROUND_WIDTH and size.Y <= GROUND_HEIGHT
end

local function hasTerrain(): boolean
	local ok, cells = pcall(function(): number
		return (workspace :: any).Terrain:CountCells()
	end)
	return ok and cells > 0
end

-- The middle and size of what is framed, and what that leaves out.
local function computeBounds(target: Instance): (Vector3, Vector3, string?)
	-- The workspace is a model too, but its box has the baseplate and all of the terrain in it.
	local isWorkspace = target == workspace
	if target:IsA("Model") and not isWorkspace then
		local cf, size = target:GetBoundingBox()
		return cf.Position, size
	end
	if target:IsA("BasePart") then
		return target.Position, target.Size
	end

	local minV = Vector3.new(math.huge, math.huge, math.huge)
	local maxV = Vector3.new(-math.huge, -math.huge, -math.huge)
	local found, largest = false, 0
	for _, d in target:GetDescendants() do
		if d:IsA("BasePart") and d.Name ~= "Baseplate" and d.Name ~= "Terrain" and not (isWorkspace and isGround(d.Size)) then
			found = true
			largest = math.max(largest, d.Size.X, d.Size.Y, d.Size.Z)
			local p = d.Position
			local half = d.Size * 0.5
			minV = Vector3.new(math.min(minV.X, p.X - half.X), math.min(minV.Y, p.Y - half.Y), math.min(minV.Z, p.Z - half.Z))
			maxV = Vector3.new(math.max(maxV.X, p.X + half.X), math.max(maxV.Y, p.Y + half.Y), math.max(maxV.Z, p.Z + half.Z))
		end
	end
	local isOnTerrain = isWorkspace and hasTerrain()
	-- A place that is all ground is seen whole.
	if isWorkspace and (not found or isOnTerrain and largest <= SPAWN_WIDTH) then
		local cf, size = (target :: any):GetBoundingBox()
		return cf.Position, size
	end
	if not found then return Vector3.zero, Vector3.new(40, 40, 40) end
	return (minV + maxV) * 0.5, maxV - minV, if isOnTerrain then ", terrain left out" else nil
end

-- A game may move its UI to a new size over some frames. Returns false for one that is still moving.
local function awaitStillUi(seconds: number): boolean
	local gui = (Players.LocalPlayer :: Player):FindFirstChildOfClass("PlayerGui") :: PlayerGui
	local deadline = Deadline.Within(Scope.Deadline(), seconds)
	local before, now: number? = nil, nil
	repeat
		if not Drawn.Frames(1) then error(Drawn.FROZEN, 0) end
		local sum: number = 0
		for _, item: any in gui:QueryDescendants("GuiObject") do
			local at, size = item.AbsolutePosition, item.AbsoluteSize
			sum = (sum * 31 + at.X + at.Y * 3 + size.X * 5 + size.Y * 7) % 1e9
		end
		before, now = now, sum
	until now == before or Deadline.Passed(deadline)
	return now == before
end

type CameraSpec = {
	name: string,
	pos: { number },
	lookAt: { number },
	fov: number?,
}

type ShotPlan = {
	name: string,
	-- Absent when the player's own view is wanted.
	pos: Vector3?,
	lookAt: Vector3?,
	fov: number?,
	device: Device.Chosen?,
}

local function toVec3(raw: any): Vector3?
	if type(raw) ~= "table" then
		return nil
	end
	local x = tonumber(raw[1] or raw.x or raw.X)
	local y = tonumber(raw[2] or raw.y or raw.Y)
	local z = tonumber(raw[3] or raw.z or raw.Z)
	if not x or not y or not z then
		return nil
	end
	return Vector3.new(x, y, z)
end

local function problem(text: string): { [string]: any }
	return { content = { { type = "text", text = text } }, isError = true }
end

local function noticeOf(unmet: { string }): string?
	return if #unmet > 0 then `Not as asked: {table.concat(unmet, "; ")}.` else nil
end

type Arguments = { target: string?, angles: { string }?, cameras: { CameraSpec }?, devices: { string }?, maxSide: number? }

-- The views asked for and a line about their subject, or what is wrong with the request. Whatever isn't done as asked
-- goes in `unmet`.
local function planShots(arguments: Arguments, camera: Camera, unmet: { string }): ({ ShotPlan }?, string)
	local shots: { ShotPlan } = {}
	local beyond: { string } = {}
	local names: { [string]: number } = {}
	local function add(name: string, pos: Vector3?, lookAt: Vector3?, fov: number?)
		-- So that each can be told by its label.
		local count = (names[name] or 0) + 1
		names[name] = count
		local label = if count > 1 then `{name} {count}` else name
		if #shots == MAX_VIEWS then table.insert(beyond, label) return end
		table.insert(shots, { name = label, pos = pos, lookAt = lookAt, fov = fov })
	end

	for index, spec: any in arguments.cameras or {} do
		if type(spec) ~= "table" then
			table.insert(unmet, `camera {index} isn't an object`)
			continue
		end
		local name = if type(spec.name) == "string" and spec.name ~= "" then spec.name else `cam_{index}`
		local pos, lookAt = toVec3(spec.pos), toVec3(spec.lookAt)
		if not pos or not lookAt then
			table.insert(unmet, `camera "{name}" not taken: its {if pos then "lookAt" else "pos"} isn't three numbers`)
			continue
		end
		if (pos - lookAt).Magnitude <= 0.01 then
			table.insert(unmet, `camera "{name}" not taken: its pos and lookAt are the same place`)
			continue
		end
		for field in spec do
			if not CAMERA_FIELDS[field] then table.insert(unmet, `camera "{name}" has no use for "{field}"`) end
		end
		local asked, fov = spec.fov, nil :: number?
		if type(asked) == "number" and asked == asked then
			fov = math.clamp(asked, MIN_FOV, MAX_FOV)
			if fov ~= asked then table.insert(unmet, `camera "{name}" has fov {fov}, not {asked}: a camera goes from {MIN_FOV} to {MAX_FOV}`) end
		elseif asked ~= nil then
			table.insert(unmet, `camera "{name}" has the usual fov: {tostring(asked)} isn't a number`)
		end
		add(name, pos, lookAt, fov)
	end

	local angles: { string } = {}
	for _, angle: any in arguments.angles or {} do
		if ANGLE_DIRS[angle] then
			table.insert(angles, angle)
		else
			table.insert(unmet, `there is no angle "{tostring(angle)}", only {table.concat(ANGLES, ", ")}`)
		end
	end

	local hasTarget = arguments.target ~= nil and arguments.target ~= ""
	local wantsCameras = arguments.cameras ~= nil and #arguments.cameras > 0
	local wantsAngles = arguments.angles ~= nil and #arguments.angles > 0
	if (wantsCameras or wantsAngles) and #shots == 0 and #angles == 0 then
		return nil, "capture_view: no view to take."
	end
	if not wantsCameras and not wantsAngles then
		if arguments.cameras then table.insert(unmet, "cameras was empty") end
		if arguments.angles then table.insert(unmet, "angles was empty") end
		if RunService:IsRunning() and not hasTarget then
			add(AS_SEEN)
			return shots, ""
		end
		angles = DEFAULT_ANGLES
	end

	local subject = ""
	if #angles > 0 then
		local target: Instance = workspace
		if hasTarget then
			local resolved, reason = Path.Resolve(arguments.target :: string)
			if not resolved then
				return nil, reason or `Could not resolve "{arguments.target}"`
			end
			target = resolved
		end
		local center, size, leftOut = computeBounds(target)
		local radius = math.max(size.Magnitude * 0.5, 4)
		local distance = (radius / math.sin(math.rad(math.clamp(camera.FieldOfView, 20, 100)) * 0.5)) * 1.15
		for _, angle in angles do
			add(angle, center + ANGLE_DIRS[angle] * distance, center)
		end
		subject = ` of {target:GetFullName()} (size {math.floor(size.X)}x{math.floor(size.Y)}x{math.floor(size.Z)}{leftOut or ""})`
	elseif hasTarget then
		table.insert(unmet, "target is only what angles go around, so cameras alone don't use it")
	end
	if #beyond > 0 then
		table.insert(unmet, `one call takes {MAX_VIEWS} views, so these are left for another: {table.concat(beyond, ", ")}`)
	end
	return shots, subject
end

local function onDevices(names: { string }, shots: { ShotPlan }): ({ ShotPlan }?, string)
	if #names < 1 or #names > 6 then return nil, "capture_view: devices takes 1 to 6 names." end
	if #shots ~= 1 then return nil, "capture_view: devices shows one view, the player's in a running client or one camera." end
	local each: { ShotPlan } = {}
	for index, name in names do
		local device, why = Device.Named(tostring(name))
		if not device then return nil, `capture_view: {why}` end
		each[index] = table.clone(shots[1])
		each[index].name, each[index].device = tostring(name), device
	end
	return each, ""
end

function Tool.Run(arguments: Arguments): ({ [string]: any }, { [string]: any }?)
	if RunService:IsRunning() and not RunService:IsClient() then
		return problem("The test server has no view to capture; use context client.")
	end
	local camera = workspace.CurrentCamera
	if not camera then
		return problem("No CurrentCamera in Workspace.")
	end
	local unmet: { string } = {}
	local shots, subject = planShots(arguments, camera, unmet)
	local devices = arguments.devices
	if shots and devices then
		shots, subject = onDevices(devices, shots)
	end
	if not shots then
		local notice = noticeOf(unmet)
		return problem(if notice then `{subject} {notice}` else subject)
	end
	if not Drawn.Frames(1) then
		return problem(View.WhyFrozen())
	end

	local asSeen = shots[1].pos == nil
	local exposures: { Shutter.Exposure } = {}
	local problems: { [number]: string? } = {}
	local filing: number = 0
	Scope.Cleanup(function()
		for _, exposure in exposures do
			Shutter.Drop(exposure)
		end
	end)

	-- UI that never rests costs that time once, not on every device.
	local patience = UI_TIMEOUT
	local function takeAll(aim: View.Aim, use: ((chosen: Device.Chosen) -> ())?)
		for _, shot: ShotPlan in shots do
			if use and shot.device then
				use(shot.device)
				shot.name ..= ` {math.round(camera.ViewportSize.X)}x{math.round(camera.ViewportSize.Y)}`
				if asSeen and not awaitStillUi(patience) then patience = 0 end
			end
			if shot.pos and shot.lookAt then
				aim(shot.pos, shot.lookAt, shot.fov)
				if not Drawn.Frames(1) then error(Drawn.FROZEN, 0) end
			end
			if workspace.CurrentCamera ~= camera then
				error("the game switched to another camera mid-capture; try again", 0)
			end
			local exposure = Shutter.Ask(asSeen)
			table.insert(exposures, exposure)
			local index: number = #exposures
			filing += 1
			Scope.Task.spawn(function()
				problems[index] = Filing.File(exposure, { name = shot.name })
				filing -= 1
			end)
			-- From then on it no longer matters what the view shows. What went wrong is said below.
			if Shutter.UntilDrawn(exposure, Scope.Deadline()) then return end
		end
	end
	local okRun, runErr = View.With(camera, function(aim)
		if not devices then return takeAll(aim) end
		DeviceLoan.With(function(use)
			takeAll(aim, use)
		end)
	end)

	while filing > 0 do
		RunService.Heartbeat:Wait()
	end

	local captured: { string } = {}
	local errors: { string } = {}
	for index, shot: ShotPlan in shots do
		if problems[index] then
			table.insert(errors, `{shot.name}: {problems[index]}`)
		elseif exposures[index] then
			table.insert(captured, shot.name)
		end
	end
	if not okRun then
		local failed = shots[#exposures + 1]
		table.insert(errors, if failed then `{failed.name}: {runErr}` else tostring(runErr))
	end
	if #captured == 0 then
		return problem(`capture_view captured nothing. {table.concat(errors, "; ")}`)
	end

	local summary = if asSeen then `What client {Bridge.Connection().player} sees{if devices then ` on {table.concat(captured, ", ")}` else ""}.` else `Captured {table.concat(captured, ", ")}{subject}.`
	local off = if asSeen then View.SaySwitchedOff(View.SwitchedOff()) else nil
	if off then summary ..= ` {string.upper(string.sub(off, 1, 1))}{string.sub(off, 2)}.` end
	if #errors > 0 then table.insert(unmet, 1, `failed: {table.concat(errors, "; ")}`) end
	local notice = noticeOf(unmet)
	return {
		content = { { type = "text", text = if notice then `{summary} {notice}` else summary } },
		notice = notice,
	}, {
		maxSide = arguments.maxSide,
		plain = asSeen,
		devices = devices ~= nil,
	}
end

return Tool
