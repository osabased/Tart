--!strict
--!optimize 2

-- A rolling record of everything Studio logs, hooked once at plugin load.
--
-- This is the part run_luau structurally cannot do: a snippet only ever sees its own output, but
-- the errors worth reading are usually thrown by the place's own scripts, minutes before any tool
-- ran. Buffer.Since also backs run_luau's output capture -- note the cursor, run, read the tail.

local LogService = game:GetService("LogService")

local CAPACITY = 500

export type Entry = {
	cursor: number,
	time: number,
	severity: string,
	text: string,
	-- The key-value pairs of a structured message.
	context: { [string]: any }?,
	-- The variables where an error happened, in one line.
	locals: string?,
}

local SEVERITY: { [Enum.MessageType]: string } = {
	[Enum.MessageType.MessageOutput] = "print",
	[Enum.MessageType.MessageInfo] = "info",
	[Enum.MessageType.MessageWarning] = "warn",
	[Enum.MessageType.MessageError] = "error",
}

local Buffer = {
	-- Tells this log from every other one, such as that of the playtest before, whose cursors began at 0 too.
	id = `{os.time()}-{math.random(2 ^ 31 - 1)}`,
	-- Total entries ever written, so it doubles as a cursor that never repeats.
	written = 0,
	-- What Tart's own logpoints print. Lines holding it are left out, so nobody pays to read them.
	OWN = "[Tart is watching this line]",
	-- Told of every entry, those from before the hook included.
	heard = nil :: ((entry: Entry) -> ())?,
	-- Says which lines nobody asked for, which are left out too.
	isNoise = nil :: ((text: string) -> boolean)?,
}

local entries: { Entry } = table.create(CAPACITY)
local started = false

-- An error's variables are read before Studio logs it, and nothing says it can't be the other way round.
local unclaimed: { [string]: string } = {}
local SAME_ERROR_SECONDS = 1

local function isAbout(entry: Entry, message: string): boolean
	return entry.severity == "error" and message ~= "" and string.sub(entry.text, -#message) == message
end

local function push(messageType: Enum.MessageType, text: string, when: number, context: any)
	if string.find(text, Buffer.OWN, 1, true) then return end
	if Buffer.isNoise and Buffer.isNoise(text) then return end
	Buffer.written += 1
	local entry: Entry = {
		cursor = Buffer.written,
		time = when,
		severity = SEVERITY[messageType] or "print",
		text = text,
		context = context,
	}
	entries[(Buffer.written - 1) % CAPACITY + 1] = entry
	for message, locals in unclaimed do
		if not isAbout(entry, message) then continue end
		entry.locals = locals
		unclaimed[message] = nil
		break
	end
	if Buffer.heard then Buffer.heard(entry) end
end

-- Puts `locals` with the one error they are about.
function Buffer.Explain(message: string, locals: string)
	for cursor = Buffer.written, math.max(Buffer.written - CAPACITY, 0) + 1, -1 do
		local entry = entries[(cursor - 1) % CAPACITY + 1]
		if os.time() - entry.time > SAME_ERROR_SECONDS then break end
		if isAbout(entry, message) then
			entry.locals = locals
			return
		end
	end
	unclaimed[message] = locals
end

function Buffer.Start()
	if started then
		return
	end
	started = true

	-- MessageOut only fires from here on, so whatever Studio already has scrolls in first. Only
	-- the plugin can do that -- GetLogHistory is PluginSecurity and this module is also injected
	-- into playtest DataModels, where the backfill simply isn't available.
	pcall(function()
		for _, item in LogService:GetLogHistory() do
			push(item.messageType, item.message, item.timestamp, item.context)
		end
	end)
	LogService.MessageOut:Connect(function(text: string, messageType: Enum.MessageType, context: any)
		push(messageType, text, os.time(), context)
	end)
end

-- Entries newer than `cursor`, oldest first, plus how many fell off the ring before we got to
-- them -- a caller that asked for a gap it can't have should be able to say so.
function Buffer.Since(cursor: number): ({ Entry }, number)
	local oldest = math.max(Buffer.written - CAPACITY, 0)
	local dropped = math.max(oldest - cursor, 0)

	local out = {}
	for index = math.max(cursor, oldest) + 1, Buffer.written do
		table.insert(out, entries[(index - 1) % CAPACITY + 1])
	end
	return out, dropped
end

return Buffer
