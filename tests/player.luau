--!strict

-- Somebody playing a small world without Studio: keys move a character that walls stop, the mouse turns the camera, and prompts
-- show and answer. What it does was measured in Studio 0.752, in a window that draws in the background.

local roblox: any = require("@lune/roblox")
local task = require("@lune/task")
local loadPlugin = require("./loadPlugin")

local EitherWay = require("../src/plugin/Exec/EitherWay")

local Vector2, Vector3, CFrame, Rect, Enum = roblox.Vector2, roblox.Vector3, roblox.CFrame, roblox.Rect, roblox.Enum
local STEP = 1 / 60
local GRAVITY, JUMP_SPEED = 196.2, 50
local ROOT_HEIGHT = 3
-- What of that its body keeps clear of the floor.
local CLEAR = 0.6
-- From the root, and what the camera turns about.
local HEAD = Vector3.new(0, 1.5, 0)
local VIEW = Vector2.new(800, 600)
local FIELD_OF_VIEW = 70
local TOP_BAR = 58

-- What Studio works out by itself, which lune's instances only keep.
local STARTS: { [string]: { [string]: any } } = {
	BasePart = { AssemblyLinearVelocity = Vector3.zero },
	Humanoid = { Health = 100, Sit = false, MoveDirection = Vector3.zero, FloorMaterial = Enum.Material.Plastic },
	GuiObject = { AbsoluteRotation = 0, GuiState = Enum.GuiState.Idle },
	LayerCollector = { AbsoluteSize = VIEW },
	Camera = { ViewportSize = VIEW },
}

local extras: { [any]: { [string]: any } } = {}
local function of(instance: any): { [string]: any }
	extras[instance] = extras[instance] or {}
	return extras[instance]
end

local function signal(): any
	local handlers: { [any]: (...any) -> () } = {}
	return {
		Connect = function(_: any, handler: (...any) -> ()): any
			local connection = {}
			handlers[connection] = handler
			connection.Disconnect = function() handlers[connection] = nil end
			return connection
		end,
		Fire = function(_: any, ...: any)
			for _, handler in table.clone(handlers) do
				task.spawn(handler, ...)
			end
		end,
	}
end

local function hasSignal(class: string, name: string)
	roblox.implementProperty(class, name, function(instance: any): any
		local own = of(instance)
		own[name] = own[name] or signal()
		return own[name]
	end, function() error(`{name} is an event`) end)
end

roblox.implementMethod("Model", "GetBoundingBox", function(model: any): (any, any)
	local part = model:FindFirstChildWhichIsA("BasePart", true)
	return part.CFrame, part.Size
end)
roblox.implementMethod("Model", "GetPivot", function(model: any): any return model.PrimaryPart.CFrame end)
for _, name in { "PromptButtonHoldBegan", "PromptButtonHoldEnded", "PromptHidden", "PromptShown", "Triggered" } do
	hasSignal("ProximityPrompt", name)
end
hasSignal("ClickDetector", "MouseClick")

for _, class in { "Workspace", "PlayerGui", "BasePart", "Model" } do
	roblox.implementMethod(class, "QueryDescendants", function(root: any, selectors: string): { any }
		local found: { any } = {}
		for _, inside in root:GetDescendants() do
			for _, wanted in string.split(selectors, ", ") do
				if `#{inside.Name}` == wanted or string.sub(wanted, 1, 1) ~= "#" and inside:IsA(wanted) then table.insert(found, inside) end
			end
		end
		return found
	end)
end
roblox.implementMethod("GuiObject", "GetStyled", function(gui: any, property: string): any return gui[property] end)
roblox.implementMethod("Camera", "WorldToViewportPoint", function(camera: any, point: any): (any, boolean)
	local inside = camera.CFrame:PointToObjectSpace(point)
	local depth = -inside.Z
	local pixels = VIEW.Y / 2 / math.tan(math.rad(FIELD_OF_VIEW) / 2) / depth
	local x, y = VIEW.X / 2 + inside.X * pixels, VIEW.Y / 2 - inside.Y * pixels
	return Vector3.new(x, y, depth), depth > 0 and x >= 0 and x <= VIEW.X and y >= 0 and y <= VIEW.Y
end)
roblox.implementMethod("Camera", "ViewportPointToRay", function(camera: any, x: number, y: number): any
	local perPixel = math.tan(math.rad(FIELD_OF_VIEW) / 2) / (VIEW.Y / 2)
	local way = Vector3.new((x - VIEW.X / 2) * perPixel, (VIEW.Y / 2 - y) * perPixel, -1)
	return { Origin = camera.CFrame.Position, Direction = camera.CFrame:VectorToWorldSpace(way).Unit }
end)

roblox.implementMethod("PlayerGui", "GetGuiObjectsAtPosition", function(gui: any, x: number, y: number): { any } return of(gui).under(x, y) end)

local AXES = { "X", "Y", "Z" }

-- How far along `way` a box is entered, as a share of it. Like Studio's, a ray that starts inside a part doesn't hit it.
local function entered(from: any, way: any, middle: any, half: any): number?
	local first, last = -math.huge, math.huge
	for _, axis in AXES do
		local low, high = middle[axis] - half[axis] - from[axis], middle[axis] + half[axis] - from[axis]
		if math.abs(way[axis]) < 1e-9 then
			if low >= 0 or high <= 0 then return nil end
			continue
		end
		local a, b = low / way[axis], high / way[axis]
		first, last = math.max(first, math.min(a, b)), math.min(last, math.max(a, b))
	end
	return if first >= 0 and first <= 1 and first < last then first else nil
end

local function cast(world: any, from: any, way: any, wide: any, parameters: any?): any
	local nearest: any, least = nil, math.huge
	for part, box in of(world).boxes do
		local along = entered(from, way, box.at, box.half + wide)
		if not along or along >= least or (parameters and parameters.RespectCanCollide and not part.CanCollide) then continue end
		local isLeftOut = false
		for _, left in if parameters then parameters.FilterDescendantsInstances else {} do
			isLeftOut = isLeftOut or part == left or part:IsDescendantOf(left)
		end
		if not isLeftOut then nearest, least = part, along end
	end
	return nearest and { Instance = nearest, Position = from + way * least }
end

roblox.implementMethod("Workspace", "Raycast", function(world: any, from: any, way: any, parameters: any): any
	return cast(world, from, way, Vector3.zero, parameters)
end)
roblox.implementMethod("Workspace", "Blockcast", function(world: any, at: any, size: any, way: any, parameters: any): any
	return cast(world, at.Position, way, size / 2, parameters)
end)

export type Options = {
	fps: number?,
	isFirstPerson: boolean?,
	floor: any?,
	-- How far above the floor the root is.
	rootHeight: number?,
}

-- One at a time: a new one ends the last.
local playing: any = nil

return function(options: Options?): any
	local given: Options = options or {}
	local world = roblox.Instance.new("Workspace")
	world.Name = "Workspace"
	local me: any = {
		world = world,
		sent = {},
		triggered = {},
		clicked = {},
		-- The corners of each path, by default straight to where it's asked.
		path = function(_: any, to: any, _: any): { any }? return { to } end,
		yaw = 0,
		pitch = -15,
		degreesPerPixel = 0.5,
		isCameraHeld = false,
		takesKeys = true,
	}
	playing = me
	local isFirstPerson = given.isFirstPerson == true
	local rootHeight = given.rootHeight or ROOT_HEIGHT
	local bodyHalf = Vector3.new(1, rootHeight - CLEAR, 0.5)

	function me.make(class: string, name: string, parent: any?, more: { [string]: any }?): any
		local made = roblox.Instance.new(class)
		made.Name = name
		for kind, start in STARTS do
			if not made:IsA(kind) then continue end
			for key, value in start do
				made[key] = value
			end
		end
		for key, value in more or {} do
			made[key] = value
		end
		made.Parent = parent or world
		return made
	end
	function me.part(name: string, at: any, size: any, more: { [string]: any }?): any
		local part = me.make("Part", name, nil, more)
		part.Size = size
		me.put(part, at)
		return part
	end
	-- Reading a property of lune's takes long for what is looked at each frame.
	local boxes: { [any]: { at: any, half: any } } = {}
	of(world).boxes = boxes
	local root: any, head: any
	function me.put(part: any, at: any)
		part.CFrame, part.Position = CFrame.new(at), at
		boxes[part] = { at = at, half = part.Size / 2 }
		if part == root then me.put(head, at + HEAD) end
	end
	function me.say(gui: any, text: string)
		gui.Text, gui.ContentText = text, (string.gsub(text, "<.->", ""))
		gui.TextBounds = Vector2.new(#gui.ContentText * gui.TextSize / 2, gui.TextSize)
	end
	function me.gui(class: string, name: string, parent: any, box: { number }, more: { [string]: any }?): any
		local gui = me.make(class, name, parent, more)
		local from = if parent:IsA("GuiObject") then parent.AbsolutePosition else Vector2.zero
		gui.AbsolutePosition, gui.AbsoluteSize = from + Vector2.new(box[1], box[2]), Vector2.new(box[3], box[4])
		if more and more.Text then me.say(gui, more.Text) end
		if class == "TextButton" and not (more and more.Active ~= nil) then gui.Active = true end
		return gui
	end

	local camera = me.make("Camera", "Camera")
	world.CurrentCamera = camera
	me.part("Floor", Vector3.new(0, -10, 0), given.floor or Vector3.new(400, 20, 400))
	local character = me.make("Model", "Me")
	root = me.make("Part", "HumanoidRootPart", character, { Size = Vector3.new(2, 2, 1) })
	head = me.make("Part", "Head", character, { Size = Vector3.new(1.2, 1.2, 1.2) })
	me.put(root, Vector3.new(0, rootHeight, 0))
	local humanoid = me.make("Humanoid", "Humanoid", character, { WalkSpeed = 16, HipHeight = rootHeight - root.Size.Y / 2 })
	me.root, me.humanoid = root, humanoid

	local playerGui = roblox.Instance.new("PlayerGui")
	me.hud = me.make("ScreenGui", "Hud", playerGui)
	local player: any = { Character = character, FindFirstChildOfClass = function(): any return playerGui end }

	local mouse: any = {
		MouseBehavior = if isFirstPerson then Enum.MouseBehavior.LockCenter else Enum.MouseBehavior.Default,
	 GetFocusedTextBox = function(): any return nil end,
	}
	local service: any = {
		Enabled = true, PromptShown = signal(), PromptHidden = signal(), PromptTriggered = signal(),
	}
	me.service = service

	local down: { [string]: boolean } = {}
	local pending: { () -> () } = {}
	local shown: { any } = {}
	local held: { prompt: any, since: number }? = nil
	local rightFor: number? = nil
	local pointer = Vector2.zero
	local hovered: any, hoveredFor = nil, 0

	local function look(): any
		local yaw, pitch = math.rad(me.yaw), math.rad(me.pitch)
		return Vector3.new(math.sin(yaw) * math.cos(pitch), math.sin(pitch), -math.cos(yaw) * math.cos(pitch))
	end
	local function place()
		local focus = root.Position + HEAD
		local from = if isFirstPerson then focus else focus - look() * 12
		-- lune's CFrame.lookAt faces the wrong way along Z.
		camera.CFrame = CFrame.new(from) * CFrame.fromEulerAnglesYXZ(math.rad(me.pitch), -math.rad(me.yaw), 0)
		camera.Focus = CFrame.new(if isFirstPerson then from + look() else focus)
	end
	place()

	local function letGo()
		if not held then return end
		local prompt = held.prompt
		held = nil
		prompt.PromptButtonHoldEnded:Fire(player)
	end
	local function showPrompts()
		if #shown == 0 and not world:FindFirstChildWhichIsA("ProximityPrompt", true) then return end
		local byKey: { [string]: any } = {}
		for _, prompt in world:GetDescendants() do
			if not prompt:IsA("ProximityPrompt") or not prompt.Enabled or not service.Enabled then continue end
			local at = prompt.Parent.Position
			local away = (at - root.Position).Magnitude
			local _, isOn = camera:WorldToViewportPoint(at)
			if away > prompt.MaxActivationDistance or not isOn then continue end
			local eye = camera.CFrame.Position
			if prompt.RequiresLineOfSight
				and cast(world, eye, at - eye, Vector3.zero, { FilterDescendantsInstances = { character, prompt.Parent } }) then continue end
			local key = prompt.KeyboardKeyCode.Name
			local other = byKey[key]
			if not other or away < (other.Parent.Position - root.Position).Magnitude then byKey[key] = prompt end
		end
		for _, prompt in table.clone(shown) do
			if byKey[prompt.KeyboardKeyCode.Name] == prompt then continue end
			table.remove(shown, table.find(shown, prompt))
			if held and held.prompt == prompt then letGo() end
			prompt.PromptHidden:Fire()
			service.PromptHidden:Fire(prompt)
		end
		for _, prompt in byKey do
			if table.find(shown, prompt) then continue end
			table.insert(shown, prompt)
			service.PromptShown:Fire(prompt)
		end
	end
	local function hover()
		if not hovered and not world:FindFirstChildWhichIsA("ClickDetector", true) then return end
		local ray = camera:ViewportPointToRay(pointer.X, pointer.Y)
		local hit = cast(world, ray.Origin, ray.Direction * 500, Vector3.zero, { FilterDescendantsInstances = { character } })
		local detector = hit and hit.Instance:FindFirstChildOfClass("ClickDetector")
		if detector and (root.Position - hit.Instance.Position).Magnitude > detector.MaxActivationDistance then detector = nil end
		hoveredFor = if detector and detector == hovered then hoveredFor + 1 else 0
		hovered = detector
	end

	-- A game is handed its input once per drawn frame, and the default camera takes two to lock the mouse.
	local frame = 0
	local bound: { [string]: { priority: number, act: () -> () } } = {}
	local function render(from: number, to: number)
		for _, each in table.clone(bound) do
			if each.priority >= from and each.priority < to then each.act() end
		end
	end
	-- As the default camera's CameraUtils does it.
	local saved: any, override: any = nil, nil
	local function lock(kind: any)
		if mouse.MouseBehavior ~= override then saved = mouse.MouseBehavior end
		mouse.MouseBehavior, override = kind, kind
	end
	local function unlock()
		if override and mouse.MouseBehavior == override then mouse.MouseBehavior = saved end
		override = nil
	end
	local lostKind: any = nil
	-- Another window came to the front: the engine gives that kind of lock no more, though it does the other.
	function me.loseLock()
		lostKind = if isFirstPerson then Enum.MouseBehavior.LockCenter else Enum.MouseBehavior.LockCurrentPosition
		me.isLockLost = true
	end
	local function draw()
		frame += 1
		local due = pending
		pending = {}
		for _, give in due do
			give()
		end
		render(-math.huge, Enum.RenderPriority.Camera.Value)
		if rightFor then rightFor += 1 end
		if me.isMenuOpen then
			mouse.MouseBehavior = Enum.MouseBehavior.Default
		elseif isFirstPerson and not me.isZoomedOut then
			lock(Enum.MouseBehavior.LockCenter)
		elseif rightFor and rightFor >= 2 and not me.isCameraHeld then
			lock(Enum.MouseBehavior.LockCurrentPosition)
		elseif not rightFor then
			unlock()
		end
		render(Enum.RenderPriority.Camera.Value, math.huge)
		if lostKind then me.isLockLost = me.neverLocks or mouse.MouseBehavior == lostKind end
		place()
		showPrompts()
		hover()
	end

	local virtual = {
		SendKey = function(_: any, isDown: boolean, code: any)
			table.insert(me.sent, `{code.Name} {if isDown then "down" else "up"}`)
			table.insert(pending, function()
				down[code.Name] = isDown or nil
				if not isDown then
					if held and held.prompt.KeyboardKeyCode == code then letGo() end
					return
				end
				for _, prompt in shown do
					if prompt.KeyboardKeyCode ~= code then continue end
					prompt.PromptButtonHoldBegan:Fire(player)
					held = { prompt = prompt, since = os.clock() }
				end
			end)
		end,
		SendMousePosition = function(_: any, at: any) pointer = at end,
		SendMouseButton = function(_: any, _: any, button: any, isDown: boolean)
			table.insert(me.sent, `{button.Name} {if isDown then "down" else "up"}`)
			table.insert(pending, function()
				if button == Enum.UserInputType.MouseButton2 then
					rightFor = if isDown then 0 else nil
				elseif isDown and hovered and hoveredFor >= 2 then
					table.insert(me.clicked, hovered.Parent.Name)
					hovered.MouseClick:Fire(player)
				end
			end)
		end,
		SendMouseDelta = function(_: any, by: any)
			assert(mouse.MouseBehavior ~= Enum.MouseBehavior.Default and not me.isLockLost, "cursor is not locked")
			table.insert(me.sent, "turn")
			table.insert(pending, function()
				if me.isCameraHeld then return end
				me.yaw = (me.yaw + by.X * me.degreesPerPixel + 180) % 360 - 180
				me.pitch = math.clamp(me.pitch - by.Y * me.degreesPerPixel * 0.77, -80, 80)
			end)
		end,
	}
	me.mouse, me.bound = mouse, bound
	function mouse.CreateVirtualInput(): any return virtual end

	local fall = 0
	local halfX: number, halfY: number, halfZ: number = bodyHalf.X, bodyHalf.Y, bodyHalf.Z
	local function overlaps(at: any): any
		local x: number, y: number, z: number = at.X, at.Y, at.Z
		for part, box in boxes do
			local middle, half = box.at, box.half
			if math.abs(x - middle.X) >= half.X + halfX or math.abs(y - middle.Y) >= half.Y + halfY or math.abs(z - middle.Z) >= half.Z + halfZ then continue end
			if part ~= root and part ~= head and part.CanCollide then return part end
		end
		return nil
	end
	local function move()
		if held and os.clock() - held.since >= held.prompt.HoldDuration then
			local prompt = held.prompt
			letGo()
			table.insert(me.triggered, prompt.Name)
			prompt.Triggered:Fire(player)
			service.PromptTriggered:Fire(prompt, player)
		end
		local way = Vector3.zero
		if me.takesKeys then
			local right = camera.CFrame.RightVector
			local ahead = Vector3.yAxis:Cross(right)
			if down.W then way += ahead end
			if down.S then way -= ahead end
			if down.D then way += right end
			if down.A then way -= right end
		end
		if way.Magnitude > 0.1 then way = way.Unit else way = Vector3.zero end
		humanoid.MoveDirection = way
		if root.Anchored or humanoid.Sit or humanoid.Health <= 0 then return end
		local from = root.Position
		local at = from
		for _, step in { Vector3.new(way.X, 0, 0), Vector3.new(0, 0, way.Z) } do
			local to = at + step * humanoid.WalkSpeed * STEP
			if not overlaps(to) then at = to end
		end
		fall += GRAVITY * STEP
		local isOnFloor = overlaps(at - Vector3.new(0, 0.7, 0)) ~= nil and fall > 0
		if isOnFloor then
			fall = 0
			if down.Space and me.takesKeys then fall = -JUMP_SPEED end
		end
		if fall ~= 0 then
			local to = at - Vector3.new(0, fall * STEP, 0)
			if overlaps(to) then fall = 0 else at = to end
		end
		humanoid.FloorMaterial = if isOnFloor then Enum.Material.Plastic else Enum.Material.Air
		root.AssemblyLinearVelocity = (at - from) / STEP
		me.put(root, at)
	end
	task.spawn(function()
		while playing == me do
			task.wait()
			move()
		end
	end)
	task.spawn(function()
		while playing == me do
			task.wait(1 / (given.fps or 60))
			draw()
		end
	end)

	local drawn = {
		FROZEN = "Studio isn't drawing",
		Frames = function(count: number): boolean
			local last = frame + count
			while frame < last do
				task.wait()
			end
			return true
		end,
	}
	local screen = Rect.new(0, -TOP_BAR, VIEW.X, VIEW.Y - TOP_BAR)
	function me.under(x: number, y: number): { any }
		local found: { any } = {}
		local function visit(gui: any)
			local isObject = gui:IsA("GuiObject")
			if isObject and not gui.Visible or gui:IsA("ScreenGui") and not gui.Enabled then return end
			if isObject then
				local at, size = gui.AbsolutePosition, gui.AbsoluteSize
				local isHit = x >= at.X and y >= at.Y and x <= at.X + size.X and y <= at.Y + size.Y
				if isHit then table.insert(found, 1, gui) end
				if gui.ClipsDescendants and not isHit then return end
			end
			for _, child in gui:GetChildren() do
				visit(child)
			end
		end
		visit(playerGui)
		return found
	end
	of(playerGui).under = me.under
	local services: { [string]: any } = {
		Players = { LocalPlayer = player },
		UserInputService = mouse,
		ProximityPromptService = service,
		RunService = {
			IsRunning = function(): boolean return true end,
			IsClient = function(): boolean return true end,
			BindToRenderStep = function(_: any, name: string, priority: number, act: () -> ()) bound[name] = { priority = priority, act = act } end,
			UnbindFromRenderStep = function(_: any, name: string) bound[name] = nil end,
		},
		GuiService = { MenuIsOpen = false, GetInsetArea = function(): any return screen end },
		PathfindingService = { CreatePath = function(_: any, agent: any): any
			local path: any = { Status = Enum.PathStatus.NoPath }
			function path.ComputeAsync(_: any, from: any, to: any)
				task.wait(0.1)
				local corners = me.path(from, to, agent)
				path.Status = if corners then Enum.PathStatus.Success else Enum.PathStatus.NoPath
				path.corners = corners
			end
			function path.GetWaypoints(): { any }
				local points: { any } = {}
				for _, corner in path.corners do
					local isJump = type(corner) == "table"
					table.insert(points, { Position = if isJump then corner.jump else corner, Action = if isJump then Enum.PathWaypointAction.Jump else Enum.PathWaypointAction.Walk })
				end
				return points
			end
			return path
		end },
	}
	local globals = {
		Vector2 = Vector2, Vector3 = Vector3, CFrame = CFrame, Enum = Enum, workspace = world,
		RaycastParams = { new = function(): any return {} end },
		game = { GetService = function(_: any, name: string): any return services[name] end },
	}
	local modules: any = { EitherWay = EitherWay, Host = {} }
	for _, name in { "Aim", "Input", "Play/Thing", "Play/Look", "Play/Prompts", "Play/Walk", "Play/Use", "Play/Screen" } do
		modules[string.match(name, "%w+$") :: string] = loadPlugin(`Lib/{name}`, { modules = modules, globals = globals, drawn = drawn })
	end
	modules.Prompts.Listen()
	me.Screen = loadPlugin("Lib/Play/init", { modules = modules, globals = globals, drawn = drawn }).Screen
	me.input = modules.Input
	return me
end
