--!strict

-- What code sees as `tart.input` and as plain `input`: a player's keys, mouse and fingers, on the game's real input path.
-- A client has one of each, so code that runs at the same time shares them. A key is up once the last one that holds it
-- lets go, gestures of the mouse take turns, and every touch gets a finger of its own.

local RunService = game:GetService("RunService")
local UserInputService = game:GetService("UserInputService")

local Aim = require(script.Parent.Aim)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Drawn = require(script.Parent.Parent.Exec.Drawn)
local EitherWay = require(script.Parent.Parent.Exec.EitherWay)
local Scope = require(script.Parent.Parent.Exec.Scope)

local BUTTONS: { [string]: Enum.UserInputType } = {
	left = Enum.UserInputType.MouseButton1,
	right = Enum.UserInputType.MouseButton2,
	middle = Enum.UserInputType.MouseButton3,
}

local TAP_SECONDS = 0.05
local SWIPE_SECONDS = 0.2
-- A window in the background draws about every fourth frame, so a game at 5 fps can take most of a second to.
local SEEN_SECONDS = 2
-- Once the display is off, each call only looks whether it's back.
local ASLEEP_SECONDS = 0.1
-- How much longer than asked a stroke may take before that is said.
local LATE_SECONDS = 0.5
-- The default camera locks the mouse two frames after the right button goes down.
local LOCK_FRAMES = 5
-- What holds the mouse for a turn after another window took it, and how long the engine may need to lock it again: 2 frames did.
local ASK, RELOCK, RELOCK_FRAMES = "TartMouseAsk", "TartMouseLock", 6
local ENDED = "the call this code is from has ended, and what it held was let go"
local DIGITS = { ["0"] = "Zero", ["1"] = "One", ["2"] = "Two", ["3"] = "Three", ["4"] = "Four", ["5"] = "Five", ["6"] = "Six", ["7"] = "Seven", ["8"] = "Eight", ["9"] = "Nine" }

type Key = { code: Enum.KeyCode, holders: { [Scope.Scope]: boolean } }
-- `at` is where it was last, since letting go of a button over the top bar throws.
type Press = { by: Scope.Scope, at: Vector2 }

local keys: { [string]: Key } = {}
local buttons: { [string]: Press } = {}
local fingers: { [number]: Press } = {}
-- Whose gesture has the mouse, and the thread that will give it on: its own, or the one that lets go of what it held.
type Gesture = { by: Scope.Scope, thread: thread, hasPressed: boolean? }
local turn: Gesture? = nil
local users: { [Scope.Scope]: boolean } = setmetatable({}, { __mode = "k" }) :: any
local frozen = false
-- The turn that locks the mouse in the game's place, the kind of lock the game asks for, and the kind this asks for.
local relocked: { by: any, asked: Enum.MouseBehavior, other: Enum.MouseBehavior }? = nil
local virtual: any = nil

local function fail(what: string, why: any): never
	error(`input.{what}: {why}`, 0)
end

-- It throws on contact with the top bar, a core-bound key like Escape, or a button that's already down.
local function send(what: string, method: string, ...: any)
	local ok, err = pcall(virtual[method], virtual, ...)
	if not ok then fail(what, err) end
end

local function keyUp(name: string, by: Scope.Scope): boolean
	local key = keys[name]
	if not key or not key.holders[by] then return false end
	key.holders[by] = nil
	if next(key.holders) then return false end
	keys[name] = nil
	send("Release", "SendKey", false, key.code)
	return true
end

local function buttonUp(name: string, press: Press): boolean
	if buttons[name] ~= press then return false end
	buttons[name] = nil
	send("Release", "SendMouseButton", press.at, BUTTONS[name], false)
	return true
end

local function fingerUp(id: number, press: Press): boolean
	if fingers[id] ~= press then return false end
	fingers[id] = nil
	send("Touch", "SendTouch", id, Enum.UserInputState.End, press.at)
	return true
end

-- A game is handed its input once per drawn frame. So each call ends with this, and a hold is timed from it.
local function seen()
	local drawn = Drawn.Frames(1, if frozen then ASLEEP_SECONDS else SEEN_SECONDS)
	-- The run's own time ran out, which says nothing about the display.
	if not drawn and Deadline.Passed(Scope.Deadline()) then return end
	frozen = not drawn
end

local function giveLockBack(by: any)
	local lock = relocked
	if not lock or lock.by ~= by then return end
	RunService:UnbindFromRenderStep(ASK)
	RunService:UnbindFromRenderStep(RELOCK)
	relocked = nil
	-- Anything else is what the game asked for since.
	if UserInputService.MouseBehavior == lock.other then UserInputService.MouseBehavior = lock.asked end
end

-- The one way a gesture ends, whether it ends itself, its call does, or the next gesture finds it cancelled. Only the gesture
-- that has the mouse presses its buttons. Whoever starts this may be cancelled in turn, and then the next one does it again.
local function finish(gesture: Gesture, isSent: boolean?)
	gesture.thread = coroutine.running()
	giveLockBack(gesture)
	for name, press in table.clone(buttons) do
		local ok, problem = pcall(buttonUp, name, press)
		if not ok then warn(`[Tart] {problem}`) end
	end
	-- Before the mouse goes on, or the next one would find the button still down.
	if isSent or gesture.hasPressed then seen() end
	if turn == gesture then turn = nil end
end

-- Runs as the code ends however it ended, since a key it left down would stay so for everything after it. All of it at once, and
-- seen by the game before the call answers, so the next one doesn't find it still down.
local function letGo(by: Scope.Scope)
	local isSent = false
	local function try(up: (...any) -> boolean, ...: any)
		local ok, sent = pcall(up, ...)
		if not ok then warn(`[Tart] {sent}`) end
		isSent = isSent or ok and sent
	end
	for name in table.clone(keys) do
		try(keyUp, name, by)
	end
	for id, press in table.clone(fingers) do
		if press.by == by then try(fingerUp, id, press) end
	end
	if turn and turn.by == by then finish(turn, isSent) elseif isSent then seen() end
end

-- The code that this is called from.
local function user(what: string): Scope.Scope
	if not RunService:IsRunning() or not RunService:IsClient() then
		fail(what, "only a playtest's client has a player's keys and mouse; call it on a client")
	end
	local code = Scope.Code()
	if not code then fail(what, "it's for code that a call runs, and none is running any") end
	assert(code)
	if code.ended then fail(what, ENDED) end
	if not users[code] then
		users[code] = true
		Scope.Within(code, function()
			Scope.Cleanup(function()
				letGo(code)
			end)
		end)
	end
	virtual = virtual or (UserInputService :: any):CreateVirtualInput()
	return code
end

-- Keys get through with the display off, but nothing that points does.
local function pointed(what: string)
	seen()
	if frozen then fail(what, Drawn.FROZEN) end
end

-- Code may cancel a gesture halfway.
local function isLeft(gesture: Gesture): boolean
	return coroutine.status(gesture.thread) == "dead"
end

local function withMouse(what: string, gesture: (by: Scope.Scope) -> ())
	local by = user(what)
	while turn do
		if isLeft(turn) then finish(turn) else task.wait() end
	end
	if by.ended then fail(what, ENDED) end
	local mine: Gesture = { by = by, thread = coroutine.running() }
	turn = mine
	local ok, problem = pcall(gesture, by)
	-- Or else the end of its call has begun to.
	if mine.thread == coroutine.running() then finish(mine) end
	if not ok then error(problem, 0) end
	if frozen and not by.ended then pointed(what) end
end

-- A place in a call is x, y from the corner of the full screen, a Vector2, {x, y} or a GuiObject. Returns what comes after it too.
local function place(what: string, isPress: boolean, values: { any }, at: number): (Vector2, number)
	local value: any = values[at]
	if typeof(value) == "Instance" then
		local point, why = Aim.Reach(value, isPress, what ~= "Touch")
		return point or fail(what, why), at + 1
	end
	if typeof(value) == "Vector2" then return value, at + 1 end
	if typeof(value) == "table" and #value == 2 and tonumber(value[1]) and tonumber(value[2]) then
		return Vector2.new(tonumber(value[1]), tonumber(value[2])), at + 1
	end
	local x, y = tonumber(value), tonumber(values[at + 1])
	if x and y then return Vector2.new(x, y), at + 2 end
	return fail(what, `it wants x, y or a GuiObject, not {typeof(value)}`)
end

-- Nothing may follow `at`: what a method doesn't take would be dropped without a word.
local function nothingAfter(what: string, values: { any }, at: number, advice: string)
	for index in values do
		if index > at then fail(what, `it can't take {values[index]} there. {advice}`) end
	end
end

local function secondsOf(what: string, value: any): number?
	if value == nil then return nil end
	if type(value) ~= "number" or not (value >= 0 and value < math.huge) then fail(what, `it wants how many seconds to take, not {value}`) end
	return value
end

-- The points of {x, y, gui, x, y, ...}.
local function pathOf(what: string, places: { any }, isPress: boolean): { Vector2 }
	local path: { Vector2 } = {}
	local index = 1
	repeat
		local point: Vector2
		point, index = place(what, isPress and index == 1, places, index)
		table.insert(path, point)
	until index > #places
	return path
end

local function pointAt(path: { Vector2 }, progress: number): Vector2
	local along = progress * (#path - 1)
	local nearest = math.round(along)
	if math.abs(along - nearest) < 1e-6 then return path[nearest + 1] end
	local leg = math.floor(along) + 1
	return path[leg]:Lerp(path[leg + 1], along - leg + 1)
end

-- Goes along all paths at once for `seconds`. A game that draws rarely is handed only what was sent last, or all of it at
-- once, so at each corner this waits until a frame had it, however long that makes the stroke.
local function follow(what: string, paths: { { Vector2 } }, seconds: number, goTo: (index: number, at: Vector2) -> ())
	local corners: { number } = {}
	for _, path in paths do
		for corner = 1, #path - 1 do
			local progress = corner / (#path - 1)
			if not table.find(corners, progress) then table.insert(corners, progress) end
		end
	end
	table.sort(corners)

	local started = os.clock()
	for _, corner in corners do
		local progress: number
		repeat
			task.wait()
			progress = if seconds > 0 then math.min((os.clock() - started) / seconds, corner) else corner
			for index, path in paths do
				if #path > 1 then goTo(index, pointAt(path, progress)) end
			end
		until progress >= corner
		seen()
	end
	local took = os.clock() - started
	if not frozen and took > seconds + LATE_SECONDS then
		warn(string.format("[Tart] input.%s took %.1fs, not %gs: each of its %d corners waits for a frame, and the game draws slowly", what, took, seconds, #corners))
	end
end

local function press(what: string, name: string, by: Scope.Scope, at: Vector2): Press
	-- Nothing would let it go again.
	if by.ended then fail(what, ENDED) end
	send(what, "SendMousePosition", at)
	send(what, "SendMouseButton", at, BUTTONS[name], true)
	local pressed = { by = by, at = at }
	buttons[name] = pressed
	if turn then turn.hasPressed = true end
	seen()
	return pressed
end

-- Another window that comes to the front, as when somebody works on beside the playtest, unlocks the mouse, and the engine
-- doesn't lock it again though the game still asks for it. It does for the other kind of lock, for as long as that is asked,
-- also behind that window. So this asks for it at the end of every frame, and shows the game its own again before the
-- camera looks: the default one saves what it finds, to give that back when it needs no lock any more.
local function relock(by: any)
	if relocked then return end
	local asked = UserInputService.MouseBehavior
	local lock = { by = by, asked = asked, other = asked }
	relocked = lock
	RunService:BindToRenderStep(ASK, Enum.RenderPriority.First.Value, function()
		if UserInputService.MouseBehavior == lock.other then UserInputService.MouseBehavior = lock.asked end
	end)
	RunService:BindToRenderStep(RELOCK, Enum.RenderPriority.Last.Value + 1, function()
		lock.asked = UserInputService.MouseBehavior
		-- A game that lets go of the mouse meanwhile, as for a menu, has the last word.
		if lock.asked == Enum.MouseBehavior.Default or isLeft(by) then return giveLockBack(by) end
		lock.other = if asked == Enum.MouseBehavior.LockCenter then Enum.MouseBehavior.LockCurrentPosition else Enum.MouseBehavior.LockCenter
		UserInputService.MouseBehavior = lock.other
	end)
end

-- A turn whose time is over says that, and not what it hadn't got to yet.
local function turned()
	pointed("Turn")
	local deadline = Scope.Deadline()
	if Deadline.Passed(deadline) then fail("Turn", `stopped {Deadline.Spent(deadline)}`) end
end

-- `by` is the turn that has the mouse. Code left behind when its call ended has it no longer.
local function moveLocked(by: any, move: Vector2)
	for frame = 0, RELOCK_FRAMES do
		if turn ~= by or by.by.ended then fail("Turn", ENDED) end
		local ok, problem = pcall(virtual.SendMouseDelta, virtual, move)
		if ok then return end
		if not string.find(tostring(problem), "not locked", 1, true) then fail("Turn", problem) end
		if UserInputService.MouseBehavior == Enum.MouseBehavior.Default then
			fail("Turn", "the mouse was let go halfway: the game did, or another window came to the front. Call it again")
		end
		if frame == RELOCK_FRAMES then
			fail("Turn", `the game locks the mouse, but another window came to the front and Studio can't lock it again ({problem})`)
		end
		relock(by)
		turned()
	end
end

local methods = {}

-- A key may come as its item of Enum.KeyCode, or as the letter or digit it types.
local function keyName(key: any): string
	if typeof(key) == "EnumItem" and key.EnumType == Enum.KeyCode then return key.Name end
	local name = tostring(key)
	return DIGITS[name] or if string.match(name, "^%l$") then string.upper(name) else name
end

local function hold(what: string, name: string): Scope.Scope
	local by = user(what)
	-- An unknown item of Enum.KeyCode throws.
	local isKey, code = pcall(function(): Enum.KeyCode return (Enum.KeyCode :: any)[name] end)
	if not isKey or not code then fail(what, `no KeyCode is named "{name}"`) end
	local key = keys[name]
	if key then
		key.holders[by] = true
		return by
	end
	send(what, "SendKey", true, code)
	keys[name] = { code = code, holders = { [by] = true } }
	seen()
	return by
end

local function holdFor(what: string, name: string, seconds: number)
	local by = hold(what, name)
	task.wait(seconds)
	if keyUp(name, by) then seen() end
end

-- Without seconds until Release or the end of the code.
function methods.Hold(key: any, seconds: number?)
	local name, length = keyName(key), secondsOf("Hold", seconds)
	if length then holdFor("Hold", name, length) else hold("Hold", name) end
end

function methods.Release(key: any)
	if keyUp(keyName(key), user("Release")) then seen() end
end

function methods.Tap(key: any, seconds: number?)
	holdFor("Tap", keyName(key), secondsOf("Tap", seconds) or TAP_SECONDS)
end

function methods.Move(...: any)
	local values = { ... }
	withMouse("Move", function()
		local at, after = place("Move", false, values, 1)
		nothingAfter("Move", values, after - 1, "It moves at once; Drag takes seconds")
		send("Move", "SendMousePosition", at)
		pointed("Move")
	end)
end

-- Turns a view that follows the mouse: moves a locked mouse, or else drags with the right button, as in third person.
-- `x` may be a function, asked for each next move until it has none.
function methods.Turn(x: any, y: number?)
	withMouse("Turn", function(by)
		local mine = turn
		if UserInputService.MouseBehavior == Enum.MouseBehavior.Default then
			press("Turn", "right", by, Aim.Free())
			for _ = 1, LOCK_FRAMES do
				-- With the display off no camera gets to lock the mouse.
				if frozen then fail("Turn", Drawn.FROZEN) end
				if UserInputService.MouseBehavior ~= Enum.MouseBehavior.Default then break end
				turned()
			end
		end
		if UserInputService.MouseBehavior == Enum.MouseBehavior.Default then
			fail("Turn", "this view doesn't turn: the mouse isn't locked, and the right button doesn't lock it (a menu, or a camera of the game's own)")
		end
		local move: Vector2? = if type(x) == "function" then x() else Vector2.new(x, y or 0)
		while move do
			moveLocked(mine, move)
			turned()
			move = if type(x) == "function" then x() else nil
		end
	end)
end

function methods.Click(...: any)
	local values = { ... }
	withMouse("Click", function(by)
		local at, after = place("Click", true, values, 1)
		local name = values[after] or "left"
		if not BUTTONS[name] then fail("Click", `no mouse button is named "{name}"`) end
		nothingAfter("Click", values, after, "To hold a button, Drag from a place to the same place")
		press("Click", name, by, at)
		task.wait(TAP_SECONDS)
	end)
end

-- From one place to another, or through a list of them as for Touch, in `seconds`.
function methods.Drag(...: any)
	local values = { ... }
	withMouse("Drag", function(by)
		local path: { Vector2 }
		local after = 2
		-- Drag({x, y}, {x, y}) is two places, and Drag({x, y, x, y}, seconds) a path.
		if typeof(values[1]) == "table" and (values[2] == nil or type(values[2]) == "number") then
			path = pathOf("Drag", values[1], true)
			if #path < 2 then fail("Drag", "a drag goes through two places or more") end
		else
			local from, second = place("Drag", true, values, 1)
			local to
			to, after = place("Drag", false, values, second)
			path = { from, to }
		end
		local seconds = secondsOf("Drag", values[after]) or SWIPE_SECONDS
		nothingAfter("Drag", values, after, "More than two places go in one list: input.Drag({x, y, x, y, ...}, seconds)")

		local pressed = press("Drag", "left", by, path[1])
		follow("Drag", { path }, seconds, function(_: number, at: Vector2)
			-- Teardown lets go of a button whose event is still going.
			if buttons.left ~= pressed then return end
			send("Drag", "SendMousePosition", at)
			pressed.at = at
		end)
	end)
end

-- A finger is the places it goes through, {x, y, x, y, ...}; pass a list of them for several. They touch
-- down together, move for `seconds` and lift together, so one point is a tap or a hold and two a drag.
function methods.Touch(gesture: any, seconds: number?, ...: any)
	local by = user("Touch")
	secondsOf("Touch", seconds)
	nothingAfter("Touch", { ... }, 0, "Places go in one list: input.Touch({x, y, x, y, ...}, seconds)")
	local paths: { { Vector2 } } = {}
	local longest = 0
	if typeof(gesture) ~= "table" then gesture = { gesture } end
	for _, places in if typeof(gesture[1]) == "table" then gesture else { gesture } do
		local path = pathOf("Touch", places, #places == 1)
		longest = math.max(longest, #path)
		table.insert(paths, path)
	end

	local touching: { { id: number, press: Press } } = {}
	local function lift(): boolean
		local lifted = false
		for _, finger in touching do
			lifted = fingerUp(finger.id, finger.press) or lifted
		end
		return lifted
	end
	local function sendOrLift(id: number, state: Enum.UserInputState, at: Vector2)
		local ok, problem = pcall(send, "Touch", "SendTouch", id, state, at)
		if ok then return end
		if lift() then seen() end
		error(problem, 0)
	end
	for _, path in paths do
		local id = 1
		while fingers[id] do
			id += 1
		end
		sendOrLift(id, Enum.UserInputState.Begin, path[1])
		local pressed = { by = by, at = path[1] }
		fingers[id] = pressed
		table.insert(touching, { id = id, press = pressed })
	end

	seen()

	local length = seconds or (if longest > 1 then SWIPE_SECONDS else TAP_SECONDS)
	if longest == 1 then task.wait(length) end
	follow("Touch", paths, length, function(index: number, at: Vector2)
		local id, pressed = touching[index].id, touching[index].press
		-- Teardown lifts a finger whose event is still going.
		if fingers[id] ~= pressed then return end
		sendOrLift(id, Enum.UserInputState.Change, at)
		pressed.at = at
	end)
	if lift() then pointed("Touch") end
end

function methods.Type(text: string)
	user("Type")
	if type(text) ~= "string" then fail("Type", `it wants the text to type, not {typeof(text)}`) end
	-- Still sent, since a game may listen for text without a TextBox.
	if not UserInputService:GetFocusedTextBox() then warn("[Tart] input.Type: no TextBox has the focus, so none gets this text. Click one first") end
	send("Type", "SendTextInput", text)
	seen()
end

function methods.Scroll(...: any)
	local values = { ... }
	withMouse("Scroll", function()
		local at, after = place("Scroll", false, values, 1)
		if type(values[after]) ~= "number" then fail("Scroll", "after the place it wants how far to scroll: 1 is one notch up, -1 one down") end
		send("Scroll", "SendPointerAction", at, { Wheel = values[after] })
		pointed("Scroll")
	end)
end

local Input: any = {}
EitherWay(Input, methods, Input)
-- Lib/Play adds to it.
return Input
