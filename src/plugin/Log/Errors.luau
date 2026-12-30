--!strict

-- The errors a playtest's own scripts threw. They go to the server as they happen, which puts them in the reply of
-- whoever is testing, so a game that throws none costs nothing and nobody has to ask.

local Buffer = require(script.Parent.Buffer)
local Serialize = require(script.Parent.Parent.Exec.Serialize)

local MAX_TEXTS = 20
local MAX_CHARS = 300
-- The first report goes at once, or a client's could come too late for the reply that ends its test. An error whose text
-- names no script waits for its stack, which is logged right after it.
local STACK_SECONDS = 0.05
local LATER_SECONDS = 0.1
-- How the full name of a script starts when it belongs to a plugin or to Studio itself.
local OUTSIDE: { string } = { "^user_", "^cloud_", "^builtin_", "^sabuiltin_", "^PluginDebugService%.", "^CoreGui%.", "^CorePackages%." }

export type Thrown = { text: string, at: string?, count: number, locals: string? }
export type Report = { total: number, list: { Thrown } }

local Errors = {}

local report: Report = { total = 0, list = {} }
local byText: { [string]: Thrown } = {}
local entryOf: { [Thrown]: Buffer.Entry } = {}
-- The error logged last, while its stack may still follow.
local open: { entry: Buffer.Entry, path: string?, line: string? }? = nil
local inStack: boolean = false
local send: ((report: Report) -> boolean)? = nil
local isUnsent: boolean, isWaiting: boolean, wasSent: boolean = false, false, false

local function settle()
	local thrown = open
	open = nil
	inStack = false
	-- What names no script and has no stack is the engine's own trouble, such as an asset that didn't load.
	if not thrown or not thrown.path then return end
	for _, prefix: string in OUTSIDE do
		if string.find(thrown.path, prefix) then return end
	end
	report.total += 1
	isUnsent = true
	local text: string = string.gsub(thrown.entry.text, "%s*\n%s*", " | ")
	text = Serialize.Clip(text, MAX_CHARS)
	local known: Thrown? = byText[text]
	if known then
		known.count += 1
	elseif #report.list < MAX_TEXTS then
		local where: string = `{thrown.path}:{thrown.line}`
		local new: Thrown = { text = text, at = if string.find(text, where, 1, true) then nil else where, count = 1 }
		byText[text] = new
		entryOf[new] = thrown.entry
		table.insert(report.list, new)
	end
end

function Errors.Flush()
	settle()
	for thrown, entry in entryOf do
		-- Read by the debugger, sometimes only after the error was logged.
		local locals: string? = (entry :: any).locals
		if locals ~= thrown.locals then
			thrown.locals = locals
			isUnsent = true
		end
	end
	if isUnsent and send and send(report) then
		isUnsent = false
		wasSent = true
	end
end

-- For every line logged, in order.
function Errors.Heard(entry: Buffer.Entry)
	if open then
		if inStack then
			local path: string?, line: string? = string.match(entry.text, "^Script '(.-)', Line (%d+)")
			if path and not open.path then
				open.path, open.line = path, line
			end
			if entry.text == "Stack End" then settle() end
			return
		elseif entry.text == "Stack Begin" then
			inStack = true
			return
		end
		settle()
	end
	if entry.severity ~= "error" then return end
	local path: string?, line: string? = string.match(entry.text, "^([^/\n]-):(%d+): ")
	open = { entry = entry, path = path, line = line }
	if isWaiting then return end
	if path and not wasSent then
		Errors.Flush()
		return
	end
	isWaiting = true
	task.delay(if wasSent then LATER_SECONDS else STACK_SECONDS, function()
		isWaiting = false
		Errors.Flush()
	end)
end

-- Each time a server accepts this DataModel, since a new one knows of nothing yet.
function Errors.Tell(to: (report: Report) -> boolean)
	send = to
	isUnsent = report.total > 0
	Errors.Flush()
end

return Errors
