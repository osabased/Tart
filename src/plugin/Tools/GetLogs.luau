--!strict

local Buffer = require(script.Parent.Parent.Log.Buffer)
local Fold = require(script.Parent.Parent.Log.Fold)
local Reply = require(script.Parent.Parent.Exec.Reply)

local DEFAULT_COUNT = 50
local MAX_COUNT = 300

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "get_logs",
	description = "Reads Studio's output window from a buffer the plugin has been filling since "
		.. "it loaded. This is how you see an error thrown by the place's own scripts -- run_luau "
		.. "only ever shows you output from its own snippet.",
	inputSchema = {
		type = "object",
		properties = {
			context = {
				type = "string",
				description = "Whose output window. During a playtest the game's own prints and errors "
					.. "are in server and client, not plugin (Studio's edit session, the default).",
				enum = { "plugin", "server", "client" },
			},
			player = {
				type = "integer",
				description = "Which test client, 1-based. Only meaningful with context client.",
				minimum = 1,
				maximum = 8,
			},
			count = {
				type = "integer",
				description = "How many of the most recent lines to return. Defaults to 50.",
				minimum = 1,
				maximum = MAX_COUNT,
			},
			severity = {
				type = "string",
				description = "Only lines at this level. Defaults to everything.",
				enum = { "print", "info", "warn", "error" },
			},
			sinceSeconds = {
				type = "number",
				description = "Only lines logged in the last this many seconds.",
				minimum = 1,
			},
			onlyNew = {
				type = "boolean",
				description = "Only lines logged since your last get_logs of that context, whatever it showed.",
			},
			raw = {
				type = "boolean";
				description = "One full line per message. By default a time covers the lines after it, plain prints have no "
					.. "[level], #N alone repeats the message marked #N, xN is a run of it, and a stack is one line, innermost call first.";
			};
			match = {
				type = "string",
				description = "Only lines matching this Luau string pattern (not a regex).",
			},
		},
	},
	tags = { title = "Get Logs", readOnly = true },
}

-- A print that reads like the reply's own marks gets its level spelled out, so it can't pass for one.
local LOOKS_LIKE_A_MARK: { string } = {
	"^%[print%] ", "^%[info%] ", "^%[warn%] ", "^%[error%] ", "^#%d", "^x%d", "^%d%d:%d%d:%d%d", "^%-%- ", "^  at ", "^  locals", "^| ",
}

local function renderMessage(message: Fold.Message): string
	local parts: { string } = {}
	local text: string? = message.text
	if text then
		local isPlain: boolean = message.severity == "print"
		for _, mark: string in LOOKS_LIKE_A_MARK do
			isPlain = isPlain and not string.find(text, mark)
		end
		local shown: string = string.gsub(text, "\n", "\n| ")
		table.insert(parts, if isPlain then shown else `[{message.severity}] {shown}`)
	end
	if message.stack then
		table.insert(parts, `  at {string.gsub(message.stack, "\n", "\n| ")}`)
	end
	return table.concat(parts, "\n")
end

-- What a line-per-entry reply shows, for the messages kept.
local function renderRaw(entries: { Buffer.Entry }, messages: { Fold.Message }): { string }
	local lines: { string } = {}
	for _, message: Fold.Message in messages do
		for index: number = message.first, message.last do
			local entry: Buffer.Entry = entries[index]
			table.insert(lines, `{os.date("%H:%M:%S", entry.time)} [{entry.severity}] {entry.text}{if entry.locals then `\n  {entry.locals}` else ""}`)
		end
	end
	return lines
end

type Arguments = {
	count: number?,
	severity: string?,
	sinceSeconds: number?,
	match: string?,
	raw: boolean?,
	onlyNew: boolean?,
	-- The server sends how far the chat has read each log it knows.
	_readTo: { [string]: number }?,
}

function Tool.Run(arguments: Arguments): Result
	local all, dropped = Buffer.Since(0)
	local written: number = Buffer.written
	-- Nil for a log this chat hasn't read, which is all new.
	local after: number? = if arguments.onlyNew and arguments._readTo then arguments._readTo[Buffer.id] else nil
	if after then dropped = math.max(dropped - after, 0) end
	local function answer(text: string): Result
		local reply: Result = Reply.Text(text)
		reply.readTo = { [Buffer.id] = written }
		return reply
	end
	local severity = arguments.severity
	local match = arguments.match
	local cutoff = if arguments.sinceSeconds then os.time() - arguments.sinceSeconds else nil

	if match then
		-- A bad pattern raises rather than returning nothing, and "malformed pattern" is a
		-- much more useful answer than an empty log.
		local ok, problem = pcall(string.find, "", match)
		if not ok then
			return Reply.Fail(`match isn't a valid pattern: {problem}`)
		end
	end

	local kept: { Fold.Message } = {}
	local keptLines: number = 0
	for _, message in Fold.Messages(all) do
		if after and all[message.last].cursor <= after then
			continue
		end
		if severity and message.severity ~= severity then
			continue
		end
		if cutoff and message.time < cutoff then
			continue
		end
		local found: boolean = match == nil
		for index = message.first, message.last do
			found = found or string.find(all[index].text, match :: string) ~= nil
		end
		if not found then
			continue
		end
		table.insert(kept, message)
		keptLines += message.last - message.first + 1
	end

	if #kept == 0 then
		local gone: string = if dropped > 0 then `; {dropped} older lines are no longer held` else ""
		return answer(`no log lines matched{if after then " since your last get_logs" else ""}{gone}`)
	end

	-- Counted in Studio's lines, but a message is never cut in two.
	local count = math.clamp(arguments.count or DEFAULT_COUNT, 1, MAX_COUNT)
	local shownLines: number = 0
	local first: number = #kept + 1
	while first > 1 and shownLines < count do
		first -= 1
		shownLines += kept[first].last - kept[first].first + 1
	end
	local shown: { Fold.Message } = table.move(kept, first, #kept, 1, {})
	local lines: { string } = if arguments.raw then renderRaw(all, shown) else Fold.Lines(shown, renderMessage, true)

	if first > 1 or dropped > 0 then
		local gone: string = if dropped > 0 then `, {dropped} older no longer held` else ""
		table.insert(lines, 1, `-- the last {shownLines} of {keptLines}{if after then " new" else ""} lines{gone}`)
	end

	return answer(table.concat(lines, "\n"))
end

return Tool
