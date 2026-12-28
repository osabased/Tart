--!strict

local Roblox = require("@lune/roblox")
local task = require("@lune/task")

local expectContains = require("./expectContains")
local loadPlugin = require("./loadPlugin")

local EitherWay = require("../src/plugin/Exec/EitherWay")
local Deadline, Scope = loadPlugin("Exec/Deadline"), loadPlugin("Exec/Scope")
local Runner = loadPlugin("Exec/Runner")

local Spec = {}

-- Like VirtualInput:SendTouch, it refuses a finger that's already down, or one that isn't.
-- As measured in Studio 0.752, a game is handed what was sent at the next drawn frame, all of it at once: `frames` holds
-- what each one handed over. `studio.isDrawing` is false while the display is off.
local function newInput(): (any, { string }, any)
	local sent: { string } = {}
	local down: { [any]: boolean } = {}
	local studio = { isDrawing = true, waits = 0, frame = 1 / 60, frames = {} :: { string }, unseen = {} :: { string }, warnings = {} :: { string }, box = nil :: any }
	local function send(what: string)
		table.insert(studio.unseen, what)
	end
	local virtual = {
		SendKey = function(_: any, isDown: boolean, key: string)
			assert(key ~= "Escape", "Escape is bound to a core action")
			send(`{key} {if isDown then "down" else "up"}`)
		end,
		SendMousePosition = function(_: any, at: any)
			assert(at.X < 1000, "off the screen")
			send(`at {at.X}`)
		end,
		SendMouseButton = function(_: any, at: any, button: string, isDown: boolean)
			assert(at.Y >= 58, "over the top bar")
			assert((down[button] == true) ~= isDown, `{button} is already so`)
			down[button] = isDown
			send(`{button} {if isDown then "down" else "up"}`)
		end,
		SendPointerAction = function() send("wheel") end,
		SendTextInput = function() send("text") end,
		SendTouch = function(_: any, id: number, state: string, at: any)
			assert((down[id] == true) == (state ~= "Begin"), `finger {id} can't {state}`)
			assert(at.X >= 0, "off the screen")
			down[id] = state ~= "End"
			send(`{id} {state}`)
			table.insert(sent, `{id} {state} {at.X},{at.Y}`)
		end,
	}
	local Input = loadPlugin("Lib/Input", {
		modules = { Aim = { Free = function(): any return { X = 9, Y = 99 } end }, EitherWay = EitherWay },
		drawn = {
			FROZEN = "Studio isn't drawing",
			Frames = function(_: number, seconds: number): boolean
				studio.waits += 1
				task.wait(studio.frame)
				if not studio.isDrawing then
					task.wait(seconds / 20)
					return false
				end
				table.insert(studio.frames, table.concat(studio.unseen, ","))
				table.clear(studio.unseen)
				return true
			end,
		},
		globals = {
			warn = function(said: string) table.insert(studio.warnings, said) end,
			Vector2 = (Roblox :: any).Vector2,
			Enum = setmetatable({}, {
				__index = function()
					return setmetatable({}, {
						__index = function(_: any, item: string)
							return item
						end,
					})
				end,
			}),
			game = {
				GetService = function()
					return {
						CreateVirtualInput = function() return virtual end,
						GetFocusedTextBox = function(): any return studio.box end,
						MouseBehavior = "Default",
						IsRunning = function(): boolean return true end,
						IsClient = function(): boolean return true end,
					}
				end,
			},
		},
	})
	return Input, sent, studio
end

-- Runs `case` as a call runs an agent's code, and lets go of what it held.
local function code(case: () -> ()): () -> ()
	return function()
		local ok, problem = Runner.Run(case, { deadline = Deadline.In(nil) })
		if not ok then error(problem, 0) end
	end
end

local function why(method: (...any) -> ...any, ...: any): string
	local ok, problem = pcall(method, ...)
	assert(not ok, "it worked")
	return problem
end

Spec["a tap goes down and up where it was asked"] = code(function()
	local input, sent = newInput()
	input:Touch({ 640, 400 })
	assert(table.concat(sent, "|") == "1 Begin 640,400|1 End 640,400", table.concat(sent, "|"))
end)

Spec["a pinch moves both fingers together and lifts them at their last points"] = code(function()
	local input, sent = newInput()
	input:Touch({ { 300, 400, 200, 400 }, { 500, 400, 600, 400 } }, 0.1)
	assert(sent[1] == "1 Begin 300,400" and sent[2] == "2 Begin 500,400")
	assert(#sent > 5, "the fingers never moved")
	local ending = { sent[#sent - 1], sent[#sent] }
	table.sort(ending)
	assert(ending[1] == "1 End 200,400" and ending[2] == "2 End 600,400", table.concat(sent, "|"))
end)

Spec["a finger follows every point it's given"] = code(function()
	local input, sent = newInput()
	input:Touch({ 0, 0, 100, 0, 100, 100 }, 0)
	assert(sent[#sent] == "1 End 100,100", table.concat(sent, "|"))
end)

Spec["a second touch running at once gets its own finger, and the end of the code lifts both"] = function()
	local input, sent = newInput()
	code(function()
		task.spawn(input.Touch, { 10, 10 }, 5)
		task.spawn(input.Touch, { 20, 20, 30, 30 }, 5)
		assert(sent[2] == "2 Begin 20,20")
	end)()
	local ups = 0
	for _, line in sent do
		if string.find(line, "End", 1, true) then ups += 1 end
	end
	assert(ups == 2, table.concat(sent, "|"))
end

Spec["a finger that can't go down lifts the others, and the error names the line that asked"] = code(function()
	local input, sent = newInput()
	local problem = why(input.Touch, { { 10, 10 }, { -5, 10 } }, 1)
	assert(sent[#sent] == "1 End 10,10" and string.find(problem, "input.Touch: .*off the screen"), problem)
	assert(string.find(why(function() input:Touch({ 1, 2, 3 }) end), "Touch.spec.*:%d+: input.Touch: it wants x, y"), "no line")
end)

Spec["every call returns once the game has seen it"] = code(function()
	local input, _, studio = newInput()
	for name, call in {
		Hold = function() input:Hold("W") end,
		Release = function() input:Hold("E") input:Release("E") end,
		Tap = function() input:Tap("Q") end,
		Move = function() input:Move(5, 100) end,
		Click = function() input:Click(5, 100) end,
		Drag = function() input:Drag(5, 100, 9, 100, 0) end,
		Touch = function() input:Touch({ 5, 100, 9, 100 }, 0) end,
		Scroll = function() input:Scroll(5, 100, -1) end,
		Type = function() input:Type("hi") end,
	} :: { [string]: () -> () } do
		table.clear(studio.frames)
		call()
		assert(#studio.unseen == 0 and #studio.frames > 0, `{name} came back before {table.concat(studio.unseen, ",")} was seen`)
	end
end)

Spec["a press is still down when a frame ends, however short it is"] = code(function()
	local input, _, studio = newInput()
	input:Tap("Q", 0)
	input:Click(5, 100)
	input:Touch({ 5, 100 }, 0)
	local expected = "Q down|Q up|at 5,MouseButton1 down|MouseButton1 up|1 Begin|1 End"
	assert(table.concat(studio.frames, "|") == expected, table.concat(studio.frames, "|"))
end)

Spec["a drag takes the seconds it's given, and is seen where it ends before the button comes up"] = code(function()
	local input, _, studio = newInput()
	local startedAt = os.clock()
	input:Drag(0, 100, 90, 100, 0.5)
	local took = os.clock() - startedAt
	assert(took > 0.5 and took < 0.6, `it took {took}s`)
	local first, moves, last = table.unpack(studio.frames)
	assert(first == "at 0,MouseButton1 down" and last == "MouseButton1 up" and string.find(moves, "at 90$"), table.concat(studio.frames, "|"))
	assert(select(2, string.gsub(moves, "at", "")) > 20, "it jumped")
end)

Spec["however rarely the game draws, every corner of a path is where the pointer was in some frame"] = code(function()
	local input, _, studio = newInput()
	studio.frame = 0.1
	input:Drag({ 0, 100, 10, 100, 20, 100, 30, 100 }, 0.1)
	input:Touch({ { 0, 100, 10, 100, 20, 100, 30, 100 }, { 50, 100, 90, 100 } }, 0.1)
	local seenAt: { string } = {}
	for _, frame in studio.frames do
		table.insert(seenAt, string.match(frame, "([^,]+)$") :: string)
	end
	assert(table.concat(seenAt, "|") == "MouseButton1 down|at 10|at 20|at 30|MouseButton1 up|2 Begin|2 Change|2 Change|2 Change|2 End", table.concat(seenAt, "|"))
end)

Spec["a place may come as a pair"] = code(function()
	local input, _, studio = newInput()
	input:Drag({ 5, 100 }, { 9, 100 }, 0)
	assert(table.concat(studio.frames, "|") == "at 5,MouseButton1 down|at 9|MouseButton1 up", table.concat(studio.frames, "|"))
end)

Spec["a key held for some seconds is let go after them, while the code goes on"] = code(function()
	local input, _, studio = newInput()
	local startedAt = os.clock()
	input.Hold("W", 0.5)
	local took = os.clock() - startedAt
	assert(took > 0.5 and took < 0.6, `it took {took}s`)
	assert(table.concat(studio.frames, "|") == "W down|W up", table.concat(studio.frames, "|"))
	expectContains(why(input.Hold, "W", "long"), "how many seconds")
end)

Spec["what a call doesn't take is refused with what to use instead"] = code(function()
	local input, sent = newInput()
	expectContains(why(input.Drag, 0, 100, 10, 100, 20, 100), "in one list")
	expectContains(why(input.Drag, { 0, 100 }), "two places")
	expectContains(why(input.Touch, 0, 100), "it wants x, y")
	expectContains(why(input.Scroll, 0, 100), "how far to scroll")
	assert(#sent == 0)
end)

Spec["a press that failed waits for nothing"] = code(function()
	local input, _, studio = newInput()
	local startedAt = os.clock()
	expectContains(why(input.Tap, "Escape", 5), "input.Tap: ")
	why(input.Click, 5, 10)
	why(input.Drag, 5, 10, 5, 100)
	expectContains(why(input.Click, 5, 100, "thumb"), 'no mouse button is named "thumb"')
	assert(studio.waits == 0 and os.clock() - startedAt < 1)
	input.Click(5, 100)
end)

Spec["with the display off keys go on, pointing fails after one long wait, and works when it's back"] = code(function()
	local input, _, studio = newInput()
	studio.isDrawing = false
	input:Tap("Q", 0)
	local startedAt = os.clock()
	for _ = 1, 3 do
		expectContains(why(input.Click, 5, 100), "input.Click: Studio isn't drawing")
	end
	assert(os.clock() - startedAt < 1, "a later call waited as long again")
	studio.isDrawing = true
	table.clear(studio.frames)
	input:Click(7, 100)
	assert(string.find(studio.frames[1] or "", "at 7,MouseButton1 down$"), "it still took the display for off, or left the button down")
end)

Spec["a view that doesn't turn is told apart from a display that is off"] = code(function()
	local input, _, studio = newInput()
	expectContains(why(input.Turn, 10, 0), "the right button doesn't lock it")
	studio.isDrawing = false
	expectContains(why(input.Turn, 10, 0), "input.Turn: Studio isn't drawing")
	assert(studio.unseen[#studio.unseen] == "MouseButton2 up", "the button stayed down")
end)

Spec["text that no box gets is sent, with a warning"] = code(function()
	local input, _, studio = newInput()
	studio.box = {}
	input.Type("hi")
	assert(#studio.warnings == 0)
	studio.box = nil
	input.Type("hi")
	assert(table.concat(studio.frames, "|") == "text|text" and #studio.warnings == 1)
	expectContains(studio.warnings[1], "no TextBox has the focus")
end)

Spec["a run whose time is over during a wait isn't told the display is off"] = code(function()
	local input, _, studio = newInput()
	studio.isDrawing = false
	local ok, problem = Runner.Run(function() input.Move(5, 100) end, { deadline = Deadline.In(0.01) })
	assert(not ok and not string.find(problem, "drawing", 1, true) and studio.waits == 1, problem)
end)

Spec["the end of the code lets go of all at once, where the button was, and the game has seen it when the call answers"] = function()
	local input, sent, studio = newInput()
	local waits = 0
	code(function()
		task.spawn(input.Tap, "Q")
		task.spawn(input.Drag, 5, 100, 9, 100)
		task.spawn(input.Touch, { 20, 20, 30, 30 }, 0.05)
		waits = studio.waits
	end)()
	assert(studio.waits == waits + 1 and #studio.unseen == 0, "it waited for each, or for none")
	task.wait(0.4)
	local all = `{table.concat(studio.frames, ",")},`
	for _, up in { "Q up", "MouseButton1 up", "1 End" } do
		assert(select(2, string.gsub(all, up, "")) == 1, `{up}: {all}`)
	end
	assert(string.find(all, "1 End,MouseButton1 up,+$") and #sent == 2, all)
end

Spec["a drag that fails halfway has let go of its button, and the game has seen it"] = code(function()
	local input, _, studio = newInput()
	expectContains(why(input.Drag, 5, 100, 2000, 100), "off the screen")
	assert(string.find(table.concat(studio.frames, ","), "MouseButton1 up") and #studio.unseen == 0, "the next gesture would find it down")
end)

Spec["code that runs at the same time shares one keyboard and one mouse"] = function()
	local input, _, studio = newInput()
	local walking = task.spawn(code(function()
		input.Hold("W")
		input.Drag(0, 100, 9, 100, 0.5)
		task.wait(1)
	end))
	code(function()
		input.Hold("W")
		input.Click(50, 100)
	end)()
	assert(not string.find(table.concat(studio.frames, ","), "W up", 1, true), "the second one's end let go of the first one's key")
	task.wait(3)
	assert(coroutine.status(walking) == "dead")
	local buttons: { string } = {}
	for way in string.gmatch(table.concat(studio.frames, ","), "MouseButton1 (%a+)") do
		table.insert(buttons, way)
	end
	assert(table.concat(buttons, ",") == "down,up,down,up", table.concat(buttons, ","))
	assert(string.find(table.concat(studio.frames, ","), "W up", 1, true), "the first one's key stayed down")
end

Spec["code left behind when its call ended is told so, and holds nothing"] = function()
	local input = newInput()
	local problem = ""
	code(function()
		Scope.Task.delay(0.1, function() problem = why(input.Hold, "W") end)
	end)()
	task.wait(0.2)
	expectContains(problem, "the call this code is from has ended")
end

return Spec
