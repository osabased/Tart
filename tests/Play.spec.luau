--!strict

-- Playing a game by its own keys and mouse, in the small world of player.luau.

local roblox: any = require("@lune/roblox")
local task = require("@lune/task")

local loadPlugin = require("./loadPlugin")
local newPlayer = require("./player")

local Deadline = loadPlugin("Exec/Deadline")
local Runner = loadPlugin("Exec/Runner")

local Vector3, Enum = roblox.Vector3, roblox.Enum

local Spec: { [string]: () -> () } = {}

-- Runs `case` as a call runs an agent's code.
local function code(case: () -> (), seconds: number?): () -> ()
	return function()
		local ok, problem = Runner.Run(case, { deadline = Deadline.In(seconds) })
		if not ok then error(problem, 0) end
	end
end

local function why(method: (...any) -> ...any, ...: any): string
	local ok, problem = pcall(method, ...)
	assert(not ok, "it worked")
	return problem
end

local function says(problem: string, ...: string)
	for _, expected in { ... } do
		assert(string.find(problem, expected, 1, true), `wanted "{expected}", got "{problem}"`)
	end
end

local function flat(way: any): number
	return Vector3.new(way.X, 0, way.Z).Magnitude
end

Spec["it walks to a thing with the keys that lead there from where the camera looks"] = code(function()
	for _, fps in { 60, 8 } do
		for _, yaw in { 0, 70, 200 } do
			local me = newPlayer({ fps = fps })
			me.yaw = yaw
			me.part("Chest", Vector3.new(25, 2, -30), Vector3.new(4, 4, 4))
			assert(me.input.WalkTo(me.world.Chest) == true)
			local away = flat(me.root.Position - Vector3.new(25, 0, -30))
			assert(away > 2 and away < 6.5, `{fps} fps, {yaw} degrees: {away} away`)
			task.wait(0.3)
			assert(me.humanoid.MoveDirection.Magnitude == 0, "a key is still down")
		end
	end
end)

Spec["it stops at a place, however fast the player is"] = code(function()
	for _, speed in { 8, 16, 60 } do
		local me = newPlayer({ fps = 11 })
		me.humanoid.WalkSpeed = speed
		me.input.WalkTo(Vector3.new(-20, 0, 40))
		local away = flat(me.root.Position - Vector3.new(-20, 0, 40))
		assert(away <= 2, `{away} studs away at {speed} studs a second`)
	end
end)

Spec["a place is reached on the floor it is on, however tall the player is"] = code(function()
	assert(newPlayer({ rootHeight = 9 }).input.WalkTo(Vector3.new(0, 0, 9)))
	local me = newPlayer()
	assert(me.input.WalkTo(me.part("Lamp", Vector3.new(0, 8, 9), Vector3.new(1, 1, 1))), "a thing overhead doesn't count")
	says(why(me.input.WalkTo, Vector3.new(0, 12, 9)), "and 9 up from 0, 12, 9")
	says(why(me.input.WalkTo, Vector3.new(0, -8, 9)), "and 11 down from 0, -8, 9")
end)

Spec["it follows a path round a wall, and jumps where the path does"] = code(function()
	local me = newPlayer({ fps = 11 })
	me.part("Wall", Vector3.new(0, 6, -20), Vector3.new(24, 12, 1))
	me.path = function(_: any, to: any): { any }
		return { Vector3.new(16, 0, -18), Vector3.new(16, 0, -23), { jump = Vector3.new(8, 0, -30) }, to }
	end
	me.input.WalkTo(Vector3.new(0, 0, -34))
	assert(table.find(me.sent, "Space down"), "it never jumped")
	assert(me.root.Position.Z < -30, tostring(me.root.Position))
end)

Spec["it gets through a doorway hardly wider than the player, in a window that draws slowly"] = code(function()
	for _, x in { -14, 9 } do
		local me = newPlayer({ fps = 8 })
		me.yaw = 20
		me.part("Left", Vector3.new(-52, 6, -30), Vector3.new(100, 12, 1))
		me.part("Right", Vector3.new(52, 6, -30), Vector3.new(100, 12, 1))
		me.put(me.root, Vector3.new(x, 3, 0))
		me.path = function(_: any, to: any, agent: any): { any }?
			return if agent.AgentRadius > 1 then nil else { Vector3.new(-1, 0, -28.5), Vector3.new(-1, 0, -31.5), to }
		end
		me.input.WalkTo(Vector3.new(0, 0, -50))
	end
end)

Spec["it says where it got stuck and what is in the way, with the prompt that may open it"] = code(function()
	local me = newPlayer()
	me.path = function() return nil end
	local door = me.part("Door", Vector3.new(0, 6, -20), Vector3.new(200, 12, 1))
	me.part("Safe", Vector3.new(0, 2, -40), Vector3.new(2, 3, 2))
	local problem = why(me.input.WalkTo, me.world.Safe)
	says(problem, "input.WalkTo: stopped at 0, 3, -19, 21 studs from Safe: Door is in the way, and no path leads round it")
	me.make("ProximityPrompt", "Prompt", door, { ActionText = "Unlock", Enabled = false })
	says(why(me.input.WalkTo, me.world.Safe), 'Door is in the way, with the prompt "Unlock" (off)')
	assert(me.humanoid.MoveDirection.Magnitude == 0 or task.wait(0.1) and me.humanoid.MoveDirection.Magnitude == 0, "a key is still down")
end)

Spec["what no wall explains is said too"] = code(function()
	local me = newPlayer()
	local there = Vector3.new(0, 0, -30)
	me.takesKeys = false
	says(why(me.input.WalkTo, there), "the game doesn't take its movement keys now")
	me.takesKeys = true
	me.humanoid.Sit = true
	says(why(me.input.WalkTo, there), "sitting")
	me.humanoid.Sit = false
	me.root.Anchored = true
	says(why(me.input.WalkTo, there), "anchored")
	me.root.Anchored = false
	task.delay(0.5, function() me.humanoid.Health = 0 end)
	says(why(me.input.WalkTo, there), "the character died")
	assert(#me.sent % 2 == 0, "a key is still down")
	says(why(me.input.WalkTo, "Ship"), 'no prompt says "Ship" and nothing in the workspace is named so')
	says(why(me.input.WalkTo, nil), "it wants a part, model, prompt")
end)

Spec["it stops before a drop that no path crosses"] = code(function()
	local me = newPlayer({ floor = Vector3.new(20, 20, 20) })
	me.path = function() return nil end
	says(why(me.input.WalkTo, Vector3.new(0, 0, -40)), "straight on is a drop")
	assert(me.root.Position.Y > 2, "it fell")
end)

Spec["a walk the call has no time for says how far it got"] = code(function()
	says(why(newPlayer().input.WalkTo, Vector3.new(0, 0, -150)), "the call's time is up while it was still on its way")
end, 4)

Spec["it sets off on the best path without waiting for the others to be worked out"] = code(function()
	local me = newPlayer()
	me.path = function(_: any, to: any, agent: any): { any }
		if agent.AgentRadius == 1 then task.wait(60) end
		return { to }
	end
	local began = os.clock()
	me.input.WalkTo(Vector3.new(0, 0, -16))
	assert(os.clock() - began < 5, `it took {os.clock() - began}s`)
end)

Spec["it follows a model that moves, with a primary part to go by and without"] = code(function()
	for _, hasPrimary in { true, false } do
		local me = newPlayer()
		local cart = me.make("Model", "Cart")
		local bed = me.part("Bed", Vector3.new(0, 2, -20), Vector3.new(2, 2, 2))
		bed.Parent = cart
		if hasPrimary then cart.PrimaryPart = bed end
		task.spawn(function()
			for _ = 1, 120 do
				task.wait()
				me.put(bed, bed.Position + Vector3.new(0.15, 0, 0))
			end
		end)
		me.input.WalkTo(cart)
		assert(flat(me.root.Position - bed.Position) < 6, "it went to where it was")
	end
end)

Spec["it follows a target that walks away"] = code(function()
	local me = newPlayer()
	local cart = me.part("Cart", Vector3.new(0, 2, -20), Vector3.new(2, 2, 2))
	task.spawn(function()
		for _ = 1, 120 do
			task.wait()
			me.put(cart, cart.Position + Vector3.new(0.15, 0, 0))
		end
	end)
	me.input.WalkTo(cart)
	assert(flat(me.root.Position - cart.Position) < 6, "it went to where it was")
end)

Spec["it looks at a thing in third and first person, with a mouse of any speed"] = code(function()
	for _, isFirstPerson in { false, true } do
		for _, speed in { 0.5, 0.1, 2 } do
			local me = newPlayer({ fps = 11, isFirstPerson = isFirstPerson })
			me.degreesPerPixel = speed
			local bell = me.part("Bell", Vector3.new(20, 8, 30), Vector3.new(1, 1, 1))
			me.input.LookAt(bell)
			local at = me.world.CurrentCamera:WorldToViewportPoint(bell.Position)
			assert(at.Z > 0 and math.abs(at.X - 400) < 60, `{speed} degrees a pixel: at {at}`)
			assert((me.sent[1] == "MouseButton2 down") ~= isFirstPerson and (me.sent[#me.sent] == "MouseButton2 up") ~= isFirstPerson)
		end
	end
end)

Spec["it turns the view though another window took the mouse, and the camera can still let go of it"] = code(function()
	for _, isFirstPerson in { true, false } do
		local me = newPlayer({ isFirstPerson = isFirstPerson })
		me.mouse.MouseBehavior = Enum.MouseBehavior.Default
		task.wait(0.1)
		me.loseLock()
		local bell = me.part("Bell", Vector3.new(20, 8, 30), Vector3.new(1, 1, 1))
		for _ = 1, 2 do
			me.input.LookAt(bell)
			local at = me.world.CurrentCamera:WorldToViewportPoint(bell.Position)
			assert(at.Z > 0 and math.abs(at.X - 400) < 60, `at {at}`)
			local expected = if isFirstPerson then Enum.MouseBehavior.LockCenter else Enum.MouseBehavior.Default
			assert(next(me.bound) == nil and me.mouse.MouseBehavior == expected, `it left the mouse at {me.mouse.MouseBehavior}`)
			me.yaw = 0
		end
		me.isZoomedOut = true
		task.wait(0.1)
		assert(me.mouse.MouseBehavior == Enum.MouseBehavior.Default, "the camera gave back what Tart had asked for")
	end
end)

Spec["a turn cut short by the end of its call gives the lock back too"] = function()
	local me = newPlayer({ isFirstPerson = true, fps = 11 })
	me.loseLock()
	local ok = Runner.Run(function()
		me.input.Turn(function(): any return roblox.Vector2.new(1, 0) end)
	end, { deadline = Deadline.In(0.5) })
	assert(not ok and me.sent[1] == "turn", "it never turned")
	assert(next(me.bound) == nil and me.mouse.MouseBehavior == Enum.MouseBehavior.LockCenter, "it kept the mouse")
end

Spec["a turn that is cancelled halfway leaves the mouse to the next"] = code(function()
	local me = newPlayer({ isFirstPerson = true })
	me.loseLock()
	local turning = task.spawn(function()
		me.input.Turn(function(): any return roblox.Vector2.new(1, 0) end)
	end)
	task.wait(0.2)
	assert(next(me.bound) ~= nil and #me.sent > 0)
	task.cancel(turning)
	task.wait(0.1)
	assert(next(me.bound) == nil and me.mouse.MouseBehavior == Enum.MouseBehavior.LockCenter, "it kept the mouse")
	me.input.Turn(5, 0)
end)

Spec["what a cancelled gesture held is let go before the next one"] = code(function()
	local me = newPlayer()
	local turning = task.spawn(function()
		me.input.Turn(function(): any return roblox.Vector2.new(1, 0) end)
	end)
	task.wait(0.2)
	task.cancel(turning)
	me.sent = {}
	me.input.Click(100, 100, "right")
	assert(table.concat(me.sent, "|") == "MouseButton2 up|MouseButton2 down|MouseButton2 up", table.concat(me.sent, "|"))
	assert(me.mouse.MouseBehavior == Enum.MouseBehavior.Default)
end)

local function turning(): any return roblox.Vector2.new(1, 0) end

Spec["a gesture cancelled while it lets go of what another held doesn't keep the mouse"] = code(function()
	local me = newPlayer()
	local first = task.spawn(me.input.Turn, turning)
	task.wait(0.2)
	task.cancel(first)
	task.cancel(task.spawn(me.input.Move, 10, 10))
	local isDone = false
	task.spawn(function()
		me.input.Click(100, 100, "right")
		isDone = true
	end)
	task.wait(1)
	assert(isDone, "the mouse was never given on")
end)

local function moves(count: number): () -> any
	return function(): any
		count -= 1
		return if count >= 0 then turning() else nil
	end
end

Spec["a turn cancelled as it let go of its button leaves the next one a frame"] = code(function()
	local me = newPlayer({ fps = 10 })
	local first = task.spawn(me.input.Turn, 1, 0)
	while me.sent[#me.sent] ~= "MouseButton2 up" do task.wait() end
	task.cancel(first)
	me.input.Turn(moves(5))
end)

Spec["a call that ends as a turn let go of its button leaves the next one a frame"] = function()
	local me = newPlayer({ fps = 10 })
	code(function()
		task.spawn(me.input.Turn, 1, 0)
		while me.sent[#me.sent] ~= "MouseButton2 up" do task.wait() end
	end)()
	code(function() me.input.Turn(moves(5)) end)()
end

Spec["a turn that ends while its call lets go of the button leaves the next one a frame"] = function()
	local me = newPlayer({ fps = 10 })
	local isOver, isDone, problem = false, false, nil :: string?
	task.spawn(code(function()
		task.spawn(me.input.Turn, function(): any
			while not isOver do task.wait() end
			return nil
		end)
		task.wait(0.5)
		isOver = true
	end))
	while not isOver do task.wait() end
	task.spawn(code(function()
		local ok, err = pcall(me.input.Turn, moves(5))
		isDone, problem = true, if ok then nil else tostring(err)
	end))
	task.wait(3)
	assert(isDone and not problem, problem or "it never ended")
end

Spec["no words click nothing"] = code(function()
	local me = newPlayer()
	says(why(me.input.Click, ""), "no words to find a button by")
	says(why(me.input.Click, "   "), "no words to find a button by")
end)

Spec["a gesture that waited until its call had ended isn't made"] = function()
	local me = newPlayer({ isFirstPerson = true })
	local problem: string? = nil
	code(function()
		task.spawn(me.input.Turn, function(): any
			task.wait(0.05)
			return if #me.sent < 8 then roblox.Vector2.new(1, 0) else nil
		end)
		code(function()
			task.spawn(function() problem = why(me.input.Move, 10, 10) end)
		end)()
		task.wait(1)
	end)()
	says(problem :: any, "the call this code is from has ended")
end

Spec["a menu that opens while Tart holds the mouse gets it"] = code(function()
	local me = newPlayer({ isFirstPerson = true })
	me.loseLock()
	says(why(me.input.Turn, function(): any
		me.isMenuOpen = #me.sent > 1
		return roblox.Vector2.new(1, 0)
	end), "the mouse was let go halfway")
	assert(next(me.bound) == nil and me.mouse.MouseBehavior == Enum.MouseBehavior.Default, "it kept the mouse from the menu")
end)

local function leaveTurn(isKeyHeld: boolean)
	local me = newPlayer({ isFirstPerson = true, fps = 30 })
	me.loseLock()
	local left: string? = nil
	local function turning(): any return roblox.Vector2.new(1, 0) end
	code(function()
		if isKeyHeld then me.input.Hold("W") end
		task.spawn(function()
			left = why(me.input.Turn, turning)
		end)
		task.wait(0.3)
	end)()
	assert(next(me.bound) == nil, "the end of the call left the mouse locked")
	code(function()
		local moves = 0
		me.input.Turn(function(): any
			moves += 1
			if moves > 3 then assert(next(me.bound) ~= nil and me.mouse.MouseBehavior ~= Enum.MouseBehavior.Default, "it lost its lock") end
			return if moves < 20 then turning() else nil
		end)
	end)()
	says(left :: any, "the call this code is from has ended")
end

Spec["a turn left behind by its call leaves the lock of the next one alone"] = function()
	leaveTurn(false)
end

-- The end of the call then waits until the game has seen the key go up.
Spec["a turn left behind doesn't take the lock again while its call lets go of a key"] = function()
	leaveTurn(true)
end

Spec["a mouse that can't be locked again is said to be so"] = code(function()
	local me = newPlayer({ isFirstPerson = true })
	me.loseLock()
	me.neverLocks = true
	says(why(me.input.Turn, 10, 0), "input.Turn: the game locks the mouse, but another window came to the front", "cursor is not locked")
	assert(next(me.bound) == nil)
end)

Spec["a camera the game holds is said to be so"] = code(function()
	local me = newPlayer()
	me.isCameraHeld = true
	says(why(me.input.LookAt, Vector3.new(0, 5, 40)), "input.LookAt: ", "this view doesn't turn")
	local locked = newPlayer({ isFirstPerson = true })
	locked.isCameraHeld = true
	says(why(locked.input.LookAt, Vector3.new(0, 5, 40)), "the view didn't turn with the mouse")
end)

local function chest(me: any, more: { [string]: any }?): any
	local part = me.part("Chest", Vector3.new(0, 2, 30), Vector3.new(4, 4, 4))
	local given = more or {}
	given.ActionText, given.ObjectText = given.ActionText or "Open", "Chest"
	return me.make("ProximityPrompt", "Open", part, given)
end

Spec["it uses a prompt behind it and out of range: walks, looks, and holds the key as long as it takes"] = code(function()
	for _, target in { "prompt", "part", "open", "Open, Chest" } do
		local me = newPlayer({ fps = 11 })
		local prompt = chest(me, { HoldDuration = 1.2, KeyboardKeyCode = Enum.KeyCode.F })
		assert(me.input.Use(if target == "prompt" then prompt elseif target == "part" then me.world.Chest else target))
		assert(me.triggered[1] == "Open" and #me.triggered == 1, target)
		assert(table.find(me.sent, "F up"), "the key is still down")
	end
end)

Spec["a prompt that can't be used says why"] = code(function()
	local off = newPlayer()
	local prompt = chest(off, { Enabled = false })
	says(why(off.input.Use, prompt), "input.Use: Chest.Open: it is off (Enabled = false)")
	off.service.Enabled = false
	prompt.Enabled = true
	says(why(off.input.Use, prompt), "all prompts are off")

	local far = newPlayer()
	far.path = function() return nil end
	far.part("Wall", Vector3.new(0, 6, 15), Vector3.new(200, 12, 1))
	says(why(far.input.Use, chest(far)), "Chest.Open: stopped at", "Wall is in the way")

	local high = newPlayer()
	local up = high.part("Sign", Vector3.new(0, 40, 5), Vector3.new(1, 1, 1))
	says(why(high.input.Use, high.make("ProximityPrompt", "Read", up)), "Sign.Read: stopped at 0, 3, 5, 0 studs and 37 up from Sign.Read")

	local blocked = newPlayer()
	blocked.make("ProximityPrompt", "Take", blocked.part("Gem", Vector3.new(0, 2, -9), Vector3.new(1, 1, 1)))
	blocked.part("Case", Vector3.new(0, 2, -9), Vector3.new(4, 4, 4), { CanCollide = false })
	says(why(blocked.input.Use, blocked.world.Gem), "the view of it is blocked by Case (RequiresLineOfSight)")

	local none = newPlayer()
	says(why(none.input.Use, none.part("Rock", Vector3.new(0, 1, 5), Vector3.new(1, 1, 1))), "it has no ProximityPrompt or ClickDetector")
end)

Spec["another prompt on the same key, and a hold cut short, are told apart"] = code(function()
	local me = newPlayer()
	local wanted = me.make("ProximityPrompt", "Wanted", me.part("A", Vector3.new(0, 9, -5), Vector3.new(1, 1, 1)), { ActionText = "Wanted" })
	me.make("ProximityPrompt", "Near", me.part("B", Vector3.new(0, 2, -5), Vector3.new(1, 1, 1), { CanCollide = false }), { ActionText = "Sell", ObjectText = "Shop" })
	says(why(me.input.Use, wanted), 'another prompt is shown instead: "Sell, Shop" on E')

	local held = newPlayer()
	local prompt = chest(held, { HoldDuration = 2 })
	prompt.PromptButtonHoldBegan:Connect(function()
		task.wait(0.5)
		prompt.Enabled = false
	end)
	says(why(held.input.Use, prompt), "E was held 0.5s of the 2s it takes, then the game turned it off")
	assert(held.sent[#held.sent] == "E up", "the key is still down")

	-- Something passes between for a moment.
	local crossed = newPlayer()
	local again = chest(crossed, { HoldDuration = 0.5 })
	local wall: any
	again.PromptButtonHoldBegan:Connect(function()
		if wall then return end
		wall = crossed.part("Cart", crossed.world.CurrentCamera.CFrame.Position:Lerp(crossed.world.Chest.Position, 0.3), Vector3.new(3, 3, 3), { CanCollide = false })
		task.wait(0.3)
		crossed.put(wall, Vector3.new(0, 90, 0))
	end)
	assert(crossed.input.Use(again) and #crossed.triggered == 1)
end)

Spec["a part with several prompts asks which, unless only one is on"] = code(function()
	local me = newPlayer()
	local prompt = chest(me)
	local other = me.make("ProximityPrompt", "Lock", prompt.Parent, { ActionText = "Lock" })
	says(why(me.input.Use, me.world.Chest), 'it has several, so name one: "Open, Chest", "Lock"')
	other.Enabled = false
	assert(me.input.Use(me.world.Chest) and me.triggered[1] == "Open")
end)

Spec["it clicks a ClickDetector from within its range, and names what covers it"] = code(function()
	local me = newPlayer({ fps = 11 })
	local bell = me.part("Bell", Vector3.new(30, 3, 20), Vector3.new(2, 2, 2))
	me.make("ClickDetector", "Click", bell, { MaxActivationDistance = 12 })
	me.input.Use(bell)
	assert(me.clicked[1] == "Bell" and #me.clicked == 1)
	me.gui("TextButton", "Menu", me.hud, { 0, -58, 800, 600 })
	says(why(me.input.Use, bell), "input.Use: Bell.Click: PlayerGui.Hud.Menu is in front of it on screen")
end)

Spec["the player's own head doesn't cover what it clicks, though the view turns about it"] = code(function()
	local me = newPlayer()
	me.make("ClickDetector", "Click", me.part("Bell", Vector3.new(0, 3, 9), Vector3.new(2, 2, 2)))
	me.input.Use("Bell")
	assert(#me.clicked == 1)
end)

Spec["the screen as text has what a person can read, and what they can click"] = code(function()
	local me = newPlayer()
	me.humanoid.Health = 40
	me.gui("TextLabel", "Coins", me.hud, { 10, 0, 100, 20 }, { Text = "<b>120</b> coins", RichText = true })
	me.gui("TextLabel", "Shadow", me.hud, { 12, 2, 100, 20 }, { Text = "120 coins" })
	me.gui("TextButton", "BuyButton", me.hud, { 10, 100, 100, 40 }, { Text = "Buy" })
	local image = me.gui("ImageButton", "Settings", me.hud, { 200, 100, 40, 40 }, { Image = "rbxassetid://1" })
	image.Active = true
	me.gui("TextButton", "Off", me.hud, { 300, 100, 100, 40 }, { Text = "Sold out", Active = false })
	me.gui("TextLabel", "Hidden", me.hud, { 10, 200, 100, 20 }, { Text = "hidden", Visible = false })
	me.gui("TextLabel", "Faded", me.hud, { 10, 200, 100, 20 }, { Text = "faded", TextTransparency = 1 })
	me.gui("TextLabel", "Away", me.hud, { 900, 200, 100, 20 }, { Text = "away" })
	local list = me.gui("Frame", "List", me.hud, { 400, 200, 100, 50 }, { ClipsDescendants = true })
	me.gui("TextLabel", "Row1", list, { 0, 0, 100, 40 }, { Text = "Sword" })
	me.gui("TextLabel", "Row2", list, { 0, 60, 100, 40 }, { Text = "cut off" })
	me.gui("TextLabel", "Under", me.hud, { 600, 200, 100, 20 }, { Text = "under", ZIndex = 0 })
	me.gui("Frame", "Cover", me.hud, { 590, 190, 130, 50 }, { BackgroundTransparency = 0 })
	local said = me.Screen()
	says(said, "you (0, 3, 0), looking 0, -0.3, -1, health 40/100", "\nscreen: 120 coins | [Buy] | [#Settings] | Sold out | Sword")
	assert(not string.find(said, "\n", string.find(said, "screen: ") :: number, true), said)
end)

Spec["it lists the prompts in range and the labels of the world, without those behind a wall"] = code(function()
	local me = newPlayer()
	local function label(name: string, at: any)
		local gui = me.make("BillboardGui", "Label", me.part(name, at, Vector3.new(1, 1, 1)))
		me.gui("TextLabel", "Text", gui, { 0, 0, 100, 30 }, { Text = name, TextSize = 14 })
	end
	label("Baker", Vector3.new(5, 3, -20))
	label("Ghost", Vector3.new(-10, 3, -40))
	me.part("Wall", Vector3.new(-10, 5, -30), Vector3.new(12, 10, 1))
	label("Behind", Vector3.new(0, 3, 60))
	me.make("ProximityPrompt", "Eat", me.part("Table", Vector3.new(0, 2, -7), Vector3.new(1, 1, 1)), { ActionText = "Eat", ObjectText = "Soup", HoldDuration = 0.5 })
	task.wait(0.1)
	local said = me.Screen()
	says(said, 'prompts: hold E 0.5s "Eat, Soup" (0, 2, -7)', "world: Baker (5, 3, -20)")
	assert(not string.find(said, "Ghost") and not string.find(said, "Behind"), said)
end)

Spec["a second look marks what is new and says what is gone"] = code(function()
	local me = newPlayer()
	local coins = me.gui("TextLabel", "Coins", me.hud, { 10, 0, 100, 20 }, { Text = "10 coins" })
	local menu = me.gui("TextLabel", "Menu", me.hud, { 10, 50, 100, 20 }, { Text = "Welcome" })
	me.gui("TextLabel", "Day", me.hud, { 10, 100, 100, 20 }, { Text = "Day 1" })
	assert(not string.find(me.Screen(), "+", 1, true))
	me.say(coins, "15 coins")
	menu.Visible = false
	says(me.Screen(), "screen: +15 coins | Day 1", "gone: Welcome")
	says(me.Screen(), "screen: 15 coins | Day 1")
end)

Spec["it stays short and says how to see the rest"] = code(function()
	local me = newPlayer()
	for index = 1, 100 do
		me.gui("TextLabel", `Row{index}`, me.hud, { 200 * (index % 4), 5 * index, 100, 20 }, { Text = `row number {index} of many` })
	end
	local said = me.Screen(300)
	assert(#said < 500, tostring(#said))
	says(said, "more left out: tart.Screen(900)")
end)

Spec["a click finds the button that says the words"] = code(function()
	local me = newPlayer()
	me.gui("TextButton", "One", me.hud, { 10, 0, 100, 40 }, { Text = "Buy" })
	me.gui("TextButton", "Two", me.hud, { 200, 0, 100, 40 }, { Text = "Buy all" })
	me.input.Click("buy")
	assert(table.concat(me.sent, "|") == "MouseButton1 down|MouseButton1 up", table.concat(me.sent, "|"))
	says(why(me.input.Click, "Sell"), 'input.Click: no button on screen says "Sell". There are [Buy] [Buy all]')
	local problem = why(me.input.Click, me.gui("TextButton", "Off", me.hud, { 10, 100, 100, 40 }, { Text = "Off", Active = false }))
	says(problem, "PlayerGui.Hud.Off is inactive")
	assert(not string.find(problem, "Lib/Play", 1, true), "it names a line of Tart's own")
	me.gui("TextButton", "Three", me.hud, { 400, 0, 100, 40 }, { Text = "Buy" })
	says(why(me.input.Click, "Buy"), '2 buttons say "Buy": PlayerGui.Hud.One, PlayerGui.Hud.Three')
end)

Spec["a TextBox is clicked by all of its words, before a button that only contains them"] = code(function()
	local me = newPlayer()
	local function clicks(words: string)
		me.sent = {}
		me.input.Click(words)
		assert(me.sent[1] == "MouseButton1 down", words)
	end
	me.gui("TextBox", "Search", me.hud, { 10, 100, 200, 40 }, { Text = "", PlaceholderText = "Search items to buy", Active = true })
	says(why(me.input.Click, "buy"), 'no button on screen says "buy". There are type here: Search items to buy')
	for _, words in { "search items to buy", "type here: Search items to buy", "Search" } do
		clicks(words)
	end
	me.gui("TextButton", "Go", me.hud, { 10, 0, 100, 40 }, { Text = "Search here" })
	me.gui("TextButton", "All", me.hud, { 200, 0, 100, 40 }, { Text = "Search all" })
	clicks("Search")
	says(why(me.input.Click, "Sear"), '2 buttons say "Sear": PlayerGui.Hud.Go, PlayerGui.Hud.All')
	me.gui("TextBox", "Code", me.hud, { 10, 200, 200, 40 }, { Text = "", PlaceholderText = "Code", Active = true })
	me.gui("TextBox", "Other", me.hud, { 10, 300, 200, 40 }, { Text = "", PlaceholderText = "Code", Active = true })
	says(why(me.input.Click, "Code"), '2 boxes say "Code": PlayerGui.Hud.Code, PlayerGui.Hud.Other')
	me.gui("TextBox", "Notes", me.hud, { 10, 400, 200, 40 }, { Text = "Read me", TextEditable = false, Active = true })
	says(why(me.input.Click, "Read me"), 'no button on screen says "Read me"')
	me.gui("TextBox", "Spaced", me.hud, { 300, 400, 200, 40 }, { Text = "", PlaceholderText = "Your  name\nhere", Active = true })
	clicks("your name here")
end)

Spec["a key may be named by its item, its digit or its letter"] = code(function()
	local me = newPlayer()
	for given, name in { [Enum.KeyCode.E] = "E", ["e"] = "E", ["1"] = "One", [2 :: any] = "Two", Space = "Space" } :: { [any]: string } do
		me.sent = {}
		me.input.Tap(given)
		assert(table.concat(me.sent, "|") == `{name} down|{name} up`, table.concat(me.sent, "|"))
	end
	me.sent = {}
	me.input.Hold("w")
	me.input.Release(Enum.KeyCode.W)
	assert(table.concat(me.sent, "|") == "W down|W up", table.concat(me.sent, "|"))
	says(why(me.input.Tap, "enter"), 'no KeyCode is named "enter"')
	says(why(me.input.Tap, Enum.NormalId.Right), "no KeyCode is named")
end)

Spec["a number alone is what a button says, and two are a place"] = code(function()
	local me = newPlayer()
	local clicked: { string } = {}
	local function click(...: any)
		me.sent = {}
		me.input.Click(...)
		table.insert(clicked, table.concat(me.sent, "|"))
	end
	me.gui("TextButton", "Slot", me.hud, { 10, 0, 100, 40 }, { Text = "1" })
	click("1")
	click("1", "right")
	click("120", "170")
	click(120, 170)
	for index, button in { "MouseButton1", "MouseButton2", "MouseButton1", "MouseButton1" } do
		assert(clicked[index] == `{button} down|{button} up`, `{index}: {clicked[index]}`)
	end
	says(why(me.input.Click, "7"), 'no button on screen says "7". There are [1]')
end)

return Spec
