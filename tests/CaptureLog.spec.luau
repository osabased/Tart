--!strict

local CaptureLog = require("../src/plugin/Lib/CaptureLog")

local Spec = {}

local ENTER, LEAVE, EVENT = 1, 0, 2
local HEADER_BYTES = 32
local GPU = 99

type Entry = { kind: number, timer: number, tick: number }
type Written = { capture: buffer, session: any, frames: any }

local function enter(timer: number, tick: number): Entry
	return { kind = ENTER, timer = timer, tick = tick }
end

local function leave(timer: number, tick: number): Entry
	return { kind = LEAVE, timer = timer, tick = tick }
end

-- A capture of 100 ticks a frame, with one block of data for each thread's entries in it. `given` has frames of threads.
local function write(given: { { [number]: { Entry } } }, absoluteIds: { number }?): Written
	local blocks: { { Entry } } = { {} }
	local frames: any = {}
	for id, threads in given do
		local logs = {}
		for threadId, entries in threads do
			table.insert(blocks, entries)
			table.insert(logs, { ThreadId = threadId, LogStartLocator = (#blocks - 1) * 2 ^ 32, LogEntriesNum = #entries, IsRemoved = false })
		end
		frames[id] = { FrameAbsoluteId = if absoluteIds then absoluteIds[id] else id, TickStartCpu = id * 100, TickEndCpu = id * 100 + 100, ThreadLogs = logs }
	end
	local length = 0
	for _, entries in blocks do
		length += HEADER_BYTES + #entries * 8
	end
	-- One block of another kind first, whose size isn't a whole 8 bytes.
	local capture = buffer.create(length + HEADER_BYTES + 8)
	local at = 0
	local function header(kind: number, id: number, size: number)
		buffer.writeu32(capture, at + 4, 0x46423041)
		buffer.writeu16(capture, at + 16, 1)
		buffer.writeu16(capture, at + 18, 0)
		buffer.writeu32(capture, at + 20, id)
		buffer.writeu32(capture, at + 28, size)
		if kind ~= 0 then buffer.writeu16(capture, at + 16, kind) end
		at += HEADER_BYTES
	end
	header(0, 0, 3)
	at += 8
	for index, entries in blocks do
		header(1050, index - 1, #entries * 8)
		for _, entry in entries do
			buffer.writeu32(capture, at, entry.tick % 2 ^ 32)
			buffer.writeu32(capture, at + 4, entry.kind * 2 ^ 29 + entry.timer * 2 ^ 16 + entry.tick // 2 ^ 32 % 2 ^ 16)
			at += 8
		end
	end
	local session = {
		GetDataFormatVersion = function(): number return 65536 end,
		GetThreadIdGpu = function(): number return GPU end,
	}
	return { capture = capture, session = session, frames = frames }
end

local function read(written: Written): (boolean, string)
	local told: { string } = {}
	local isRead = CaptureLog.FromBytes(written.session, written.capture, written.frames, 1, #written.frames, {
		Scope = function(frameId: number, threadId: number, level: number, timerId: number, ticks: number, isClosed: boolean)
			table.insert(told, `{frameId}/{threadId} {string.rep(">", level)}{timerId}={ticks}{if isClosed then "" else " open"}`)
		end,
		ThreadEnd = function(threadId: number)
			table.insert(told, `end {threadId}`)
		end,
	})
	return isRead, table.concat(told, ", ")
end

local function expect(written: Written, said: string)
	local isRead, told = read(written)
	assert(isRead and told == said, `{isRead}: {told}`)
end

Spec["scopes are told as they close, with how deep they were"] = function()
	expect(write({ { [7] = { enter(1, 110), enter(2, 120), { kind = EVENT, timer = 5, tick = 125 }, leave(2, 150), leave(1, 190) } } }),
		"1/7 >2=30, 1/7 1=80, end 7")
end

Spec["a scope open across frames counts in each for what it took of it"] = function()
	expect(write({ { [7] = { enter(1, 140), enter(2, 160) } }, { [7] = {} }, { [7] = { leave(2, 310), leave(1, 330) } } }),
		"1/7 >2=40 open, 1/7 1=60 open, end 7, 2/7 >2=100 open, 2/7 1=100 open, end 7, 3/7 >2=10, 3/7 1=30, end 7")
end

Spec["what closes without having opened began with its frame, and so does what was open before a gap"] = function()
	expect(write({ { [7] = { leave(3, 125) } } }), "1/7 3=25, end 7")
	expect(write({ { [7] = { enter(1, 140) } }, { [7] = { leave(1, 230) } } }, { 1, 9 }), "1/7 1=60 open, end 7, 2/7 1=30, end 7")
	expect(write({ { [7] = { enter(1, 140), enter(2, 150) } }, { [7] = {} } }, { 1, 9 }), "1/7 >2=50 open, 1/7 1=60 open, end 7, end 7")
end

Spec["scopes deeper than LibMP has room for are told as well"] = function()
	local entries = {}
	for level = 1, 60 do
		table.insert(entries, enter(level, 100 + level))
	end
	for level = 60, 1, -1 do
		table.insert(entries, leave(level, 300 - level))
	end
	local written = write({ { [7] = entries } })
	written.frames[1].TickEndCpu = 400
	local isRead, told = read(written)
	local scopes = string.split(told, ", ")
	assert(isRead and #scopes == 61, told)
	assert(scopes[1] == `1/7 {string.rep(">", 59)}60=80` and scopes[60] == "1/7 1=198", told)
end

Spec["the GPU's thread and threads that are gone aren't told"] = function()
	local written = write({ { [GPU] = { enter(1, 110), leave(1, 120) } } })
	expect(written, "")
	written = write({ { [7] = { enter(1, 110), leave(1, 120) } } })
	written.frames[1].ThreadLogs[1].IsRemoved = true
	expect(written, "")
end

Spec["ticks above 48 bits are put back together, also where the 48 bits start again"] = function()
	local top = 2 ^ 48
	local written = write({ { [7] = { enter(1, top * 3 - 20), leave(1, top * 3 + 30) } } })
	written.frames[1].TickStartCpu, written.frames[1].TickEndCpu = top * 3 - 50, top * 3 + 50
	expect(written, "1/7 1=50, end 7")
	written.frames[1].TickStartCpu = top * 3 + 1
	expect(written, "1/7 1=50, end 7")
end

Spec["a capture it can't read tells nothing, so that LibMP's iterator reads it"] = function()
	local entries = { { [7] = { enter(1, 110), leave(1, 120) } } }
	local spoil: { [string]: (Written) -> () } = {
		["another version of the data"] = function(written) written.session.GetDataFormatVersion = function() return 2 * 65536 end end,
		["another version of the container"] = function(written) buffer.writeu16(written.capture, 16, 2) end,
		["no container"] = function(written) written.capture = buffer.create(1) end,
		["a compressed block"] = function(written) buffer.writeu8(written.capture, buffer.len(written.capture) - 16 - HEADER_BYTES + 19, 1) end,
		["entries that aren't all there"] = function(written) written.frames[1].ThreadLogs[1].LogEntriesNum = 3 end,
		["ticks past what a number holds"] = function(written) written.frames[1].TickEndCpu = 2 ^ 53 end,
		["a locator past what a number holds"] = function(written) written.frames[1].ThreadLogs[1].LogStartLocator = 2 ^ 53 end,
		["a block that isn't there"] = function(written) written.frames[1].ThreadLogs[1].LogStartLocator = 40 * 2 ^ 32 end,
	}
	for what, change in spoil do
		local written = write(entries)
		change(written)
		local isRead, told = read(written)
		assert(not isRead and told == "", `{what}: {told}`)
	end
end

Spec["an unknown capture is read by the iterator"] = function()
	local steps = 0
	local state = {
		IsThreadFrameEnd = function(): boolean return steps == 2 end,
		IsExit = function(): boolean return true end,
		ThreadStackWasOverflowed = function(): boolean return false end,
		ThreadStackIsUnderflowed = function(): boolean return true end,
		ThreadStackDepth = function(): number return 0 end,
		FrameId = function(): number return 1 end,
		ThreadId = function(): number return 7 end,
		TimerId = function(): number return 3 end,
		Timestamp = function(): number return 125 end,
	}
	local isDisposed = false
	local iterator = {
		Configure = function() end,
		RewindTo = function() end,
		GetState = function(): any return state end,
		Step = function(): boolean
			steps += 1
			return steps <= 2
		end,
		Dispose = function() isDisposed = true end,
	}
	local written = write({ { [7] = {} } })
	written.session.CreateLogIterator = function(): any return iterator end
	local told = {}
	CaptureLog.Walk(written.session, buffer.create(1), written.frames, 1, 1, {
		Scope = function(_: number, _threadId: number, _level: number, timerId: number, ticks: number) table.insert(told, `{timerId}={ticks}`) end,
		ThreadEnd = function(threadId: number) table.insert(told, `end {threadId}`) end,
	})
	assert(isDisposed and table.concat(told, ", ") == "3=25, end 7", table.concat(told, ", "))
end

return Spec
