--!strict

-- Reads the scopes of a MicroProfiler capture from its bytes. LibMP's iterator gives the same ones, but it's WebAssembly
-- turned into Luau and needs about 15 microseconds for each entry, which is 7 s for a capture of 2 s. LibMP still names the
-- frames, threads and timers; only the log, which is a plain array of 64-bit entries, is read here.
--
-- The layout is that of github.com/Roblox/libmp: gprx_container/block.h for blocks, mp_api/log_entry.h for entries and
-- mp_api/c_api_iterators.cpp for what a scope that is open across frames counts as. The iterator reads what isn't laid out so.
-- The two differ only for scopes 50 deep or more, which the iterator has no room for and leaves out.

export type ThreadLog = { ThreadId: number, LogStartLocator: number, LogEntriesNum: number, IsRemoved: boolean }
export type Frame = { FrameAbsoluteId: number, TickStartCpu: number, TickEndCpu: number, ThreadLogs: { ThreadLog } }

export type Visitor = {
	-- `level` is how many scopes of the thread were open around it. One that is still open as the frame ends isn't closed.
	Scope: (frameId: number, threadId: number, level: number, timerId: number, ticks: number, isClosed: boolean) -> (),
	ThreadEnd: (threadId: number) -> (),
}

type Block = { at: number, first: number, size: number }
type Stack = { depth: number, enteredAt: { number }, timers: { number } }

local DATA_VERSION_MAJOR = 1
local CONTAINER_VERSION = 1
local MAGIC = 0x46423041 -- "A0BF"
local HEADER_BYTES = 32
local DATA_BLOCK = 1050
-- A block that was written before its size was known.
local UNKNOWN_SIZE = 0xffffffff
local ENTRY_BYTES = 8
local LOCATOR_BLOCK = 2 ^ 32
-- A tick has 48 bits in the log and 64 in the frame it belongs to.
local TICK_RANGE = 2 ^ 48
-- From here on a number no longer has every bit of a tick or a locator.
local INEXACT = 2 ^ 53
local ENTER, LEAVE = 1, 0

local CaptureLog = {}

-- Every block of data that is there as it was recorded, by its number.
local function readBlocks(capture: buffer): { [number]: Block }?
	local length = buffer.len(capture)
	if length < HEADER_BYTES or buffer.readu32(capture, 0) ~= 0 or buffer.readu32(capture, 4) ~= MAGIC then return nil end
	if buffer.readu16(capture, 16) ~= CONTAINER_VERSION then return nil end
	local blocks: { [number]: Block } = {}
	local at = 0
	while at + HEADER_BYTES <= length do
		local size = buffer.readu32(capture, at + 28)
		if size == UNKNOWN_SIZE then break end
		local isRaw = buffer.readu8(capture, at + 19) == 0
		if isRaw and buffer.readu16(capture, at + 16) == DATA_BLOCK and at + HEADER_BYTES + size <= length then
			blocks[buffer.readu32(capture, at + 20)] = { at = at + HEADER_BYTES, first = buffer.readu32(capture, at + 8), size = size }
		end
		-- Each block starts on a whole 8 bytes.
		at += HEADER_BYTES + size + -size % ENTRY_BYTES
	end
	return blocks
end

-- Where a thread's entries of one frame start in the capture, or nil when they aren't all there.
local function startOf(log: ThreadLog, blocks: { [number]: Block }): number?
	if log.LogStartLocator >= INEXACT then return nil end
	local block = blocks[log.LogStartLocator // LOCATOR_BLOCK]
	if not block then return nil end
	local offset = log.LogStartLocator % LOCATOR_BLOCK * ENTRY_BYTES - block.first
	if offset < 0 or offset + log.LogEntriesNum * ENTRY_BYTES > block.size then return nil end
	return block.at + offset
end

-- Returns false, having told `visitor` nothing, when the capture is of a kind it can't read.
function CaptureLog.FromBytes(session: any, capture: buffer, frames: { [number]: Frame }, first: number, last: number, visitor: Visitor): boolean
	if session:GetDataFormatVersion() // 65536 ~= DATA_VERSION_MAJOR then return false end
	local blocks = readBlocks(capture)
	if not blocks then return false end
	local gpuThread: number = session:GetThreadIdGpu()
	local starts: { [ThreadLog]: number } = {}
	for id = first, last do
		if frames[id].TickEndCpu >= INEXACT then return false end
		for _, log in frames[id].ThreadLogs do
			if log.IsRemoved or log.ThreadId == gpuThread or log.LogEntriesNum == 0 then continue end
			local start = startOf(log, blocks)
			if not start then return false end
			starts[log] = start
		end
	end

	local stacks: { [number]: Stack } = {}
	local onScope, onThreadEnd = visitor.Scope, visitor.ThreadEnd
	local previousId: number? = nil
	for id = first, last do
		local frame = frames[id]
		local frameStart, frameEnd = frame.TickStartCpu, frame.TickEndCpu
		local epoch = frameStart - frameStart % TICK_RANGE
		local isAfterGap = previousId ~= nil and frame.FrameAbsoluteId ~= previousId + 1
		previousId = frame.FrameAbsoluteId
		for _, stack in stacks do
			-- What was open during a gap may have ended in it.
			if isAfterGap then stack.depth = 0 end
			for level = 1, stack.depth do
				stack.enteredAt[level] = frameStart
			end
		end

		for _, log in frame.ThreadLogs do
			local threadId = log.ThreadId
			if log.IsRemoved or threadId == gpuThread then continue end
			local stack = stacks[threadId]
			if not stack then
				stack = { depth = 0, enteredAt = {}, timers = {} }
				stacks[threadId] = stack
			end
			local depth, enteredAt, timers = stack.depth, stack.enteredAt, stack.timers
			local start = starts[log] or 0
			for at = start, start + (log.LogEntriesNum - 1) * ENTRY_BYTES, ENTRY_BYTES do
				local high = buffer.readu32(capture, at + 4)
				local kind = bit32.rshift(high, 29)
				if kind ~= ENTER and kind ~= LEAVE then continue end
				local tick = epoch + bit32.band(high, 0xffff) * 4294967296 + buffer.readu32(capture, at)
				-- The 48 bits started again within this frame, or just before it.
				if tick < frameStart - TICK_RANGE / 2 then
					tick += TICK_RANGE
				elseif tick > frameStart + TICK_RANGE / 2 then
					tick -= TICK_RANGE
				end
				local timerId = bit32.extract(high, 16, 13)
				if kind == ENTER then
					depth += 1
					enteredAt[depth] = tick
					timers[depth] = timerId
				elseif depth > 0 then
					depth -= 1
					onScope(id, threadId, depth, timerId, tick - enteredAt[depth + 1], true)
				else
					onScope(id, threadId, 0, timerId, tick - frameStart, true)
				end
			end
			stack.depth = depth
			for level = depth, 1, -1 do
				onScope(id, threadId, level - 1, timers[level], frameEnd - enteredAt[level], false)
			end
			onThreadEnd(threadId)
		end
	end
	return true
end

function CaptureLog.FromIterator(session: any, frames: { [number]: Frame }, first: number, last: number, visitor: Visitor)
	local iter = session:CreateLogIterator()
	iter:Configure({ SkipGpuThreads = true, SkipEvents = true, EmitThreadFrameEnd = true })
	local state = iter:GetState()
	iter:RewindTo(first, last)

	while iter:Step() do
		if state:IsThreadFrameEnd() then
			local frameId = state:FrameId()
			local threadId = state:ThreadId()
			local exitAt = state:Timestamp()
			local depth = state:ThreadStackDepth()
			for level = depth - 1, 0, -1 do
				local element = iter:GetCurrentThreadStackElement(level)
				if element then
					visitor.Scope(frameId, threadId, level, element:EnterTimerId(), exitAt - element:EnterTimestampFrameLocal(), false)
				end
			end
			visitor.ThreadEnd(threadId)
		elseif state:IsExit() and not state:ThreadStackWasOverflowed() then
			local frameId = state:FrameId()
			local depth = state:ThreadStackDepth()
			local enterAt
			if state:ThreadStackIsUnderflowed() then
				enterAt = frames[frameId].TickStartCpu
			else
				enterAt = iter:GetCurrentThreadStackElement(depth):EnterTimestampFrameLocal()
			end
			visitor.Scope(frameId, state:ThreadId(), depth, state:TimerId(), state:Timestamp() - enterAt, true)
		end
	end
	iter:Dispose()
end

-- Tells `visitor` every scope of the CPU threads in these frames, frame by frame and thread by thread.
function CaptureLog.Walk(session: any, capture: buffer, frames: { [number]: Frame }, first: number, last: number, visitor: Visitor)
	if not CaptureLog.FromBytes(session, capture, frames, first, last, visitor) then
		CaptureLog.FromIterator(session, frames, first, last, visitor)
	end
end

return CaptureLog
