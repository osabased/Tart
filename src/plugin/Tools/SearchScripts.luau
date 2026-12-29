--!strict

local Bridge = require(script.Parent.Parent.Bridge)
local fnv = require(script.Parent.Parent.Lib.Fnv)
local Path = require(script.Parent.Parent.Path)
local Query = require(script.Parent.Parent.Lib.Query)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Serialize = require(script.Parent.Parent.Exec.Serialize)

local DEFAULT_MAX_RESULTS = 40
local HARD_MAX_RESULTS = 200
local MAX_CONTEXT = 10
local MAX_LINE_CHARS = 240
-- A second call to read what the first one found costs more than this many characters do.
local FOUND_WHOLE_CHARS = 3000
local PLACE_WHOLE_CHARS = 10000
local MAX_LISTED = 80

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "search_scripts",
	description = "Reads and searches the place's scripts, without Studio's own. query keeps the scripts that "
		.. "have it. Those named in scripts come whole, and so do a few small ones; of others you get the "
		.. "matching lines and each script's size, or only the sizes without a query. Reads what Studio has now, "
		.. "which isn't always what's on disk: drift = true lists the scripts where the two disagree.",
	inputSchema = {
		type = "object",
		properties = {
			query = {
				type = "string",
				description = "A word, a Luau string pattern, or either|or. Tried as plain text, and then in any case, when it finds nothing as a pattern. "
					.. ".* .+ .- stay within one line, unless the query holds a newline.",
			},
			scripts = {
				type = "array",
				items = { type = "string" },
				description = "Names or paths of scripts to read whole, or with query to look in. Name:120-180, Name:120 or Name:120- takes only those lines, numbered.",
			},
			pattern = { type = "string", description = "The same as query." },
			drift = {
				type = "boolean",
				description = "Skip searching and instead report every script whose source no "
					.. 'longer matches the file Rojo syncs it from. Answers "is Studio showing '
					.. 'me the same code as the repo" in one call.',
			},
			root = {
				type = "string",
				description = 'Dotted path to look under, like "ServerScriptService". Defaults to the whole place.',
			},
			listOnly = {
				type = "boolean",
				description = "Only the path, class and size of each script, or of each that has the query.",
			},
			contextLines = {
				type = "integer",
				description = "Lines of source to show around each hit, instead of small scripts whole.",
				minimum = 0,
				maximum = MAX_CONTEXT,
			},
			maxResults = {
				type = "integer",
				description = "Stop after this many matching lines. Defaults to 40.",
				minimum = 1,
				maximum = HARD_MAX_RESULTS,
			},
		},
	},
	tags = { title = "Search Scripts", readOnly = true, idempotent = true },
}

-- The server hashes the file on disk the same way.
local function fingerprint(source: string): number
	-- Line endings and a trailing newline are the editor's business, not a real difference.
	return fnv((source:gsub("\r\n", "\n"):gsub("%s+$", "")))
end

-- A minified line would be most of the reply, so only what surrounds the match is shown.
local function clipLine(line: string, matchStart: number): string
	if #line <= MAX_LINE_CHARS then return line end
	local first: number = math.max(1, matchStart - MAX_LINE_CHARS // 3)
	local clipped: string = Serialize.Clip(line, MAX_LINE_CHARS, first)
	return `{if first > 1 then "…" else ""}{clipped}… ({#line} chars)`
end

-- Hands `take` the text of each, and returns how many have none to read.
local function readEach(scripts: { Instance }, sourceOf: (script: any) -> any, take: (script: Instance, source: string) -> ()): number
	local unreadable: number = 0
	for _, instance in scripts do
		Scope.Breathe()
		-- Reading Source needs the same script injection permission writing it does.
		local readable, source = pcall(sourceOf, instance)
		if readable and type(source) == "string" then take(instance, source) else unreadable += 1 end
	end
	return unreadable
end

local function checkDrift(root: Instance): Result
	local scripts = {}
	local unreadable: number = readEach(Query.Scripts(root), Query.ReadSource, function(instance, source)
		table.insert(scripts, {
			path = Path.Names(instance),
			className = instance.ClassName,
			hash = fingerprint(source),
		})
	end)

	local ok, payload = Bridge.Request("source/drift", { scripts = scripts, root = Path.Names(root) }, 30)
	if not ok then
		return Reply.Fail(tostring(payload))
	end

	local drift = payload.drift or {}
	local skipped: number = payload.skipped or 0
	local rest: string = if skipped > 0 then ` Not compared: {skipped} more, which no script file of the project makes.` else ""
	if unreadable > 0 then
		rest ..= ` {unreadable} couldn't be read -- allow script injection for Tart in Plugin Management.`
	end
	for _, note in payload.notes or {} do
		rest ..= `\n{note}`
	end
	if #drift == 0 then
		return Reply.Text(`Studio and {payload.projectPath} agree on all {#scripts - skipped} script(s).{rest}`)
	end

	local lines = { `{#drift} of {#scripts - skipped} script(s) disagree with {payload.projectPath}:` }
	for _, entry in drift do
		local where = if entry.file then ` -> {entry.file}` else ""
		table.insert(lines, `  {entry.problem}: {entry.path}{where}`)
	end
	table.insert(lines, "")
	table.insert(lines, '"not in studio" means the file exists but never synced; "not on disk"')
	table.insert(lines, `means the script was made in Studio and Rojo has nothing to write it to.{rest}`)

	return Reply.Text(table.concat(lines, "\n"))
end

local function splitLines(source: string): { string }
	local normalizedSource: string = string.gsub(source, "\r\n", "\n")
	return string.split(normalizedSource, "\n")
end

type Range = { first: number, last: number }
-- `ranges` are the only lines asked for, unless there are none.
type Read = { instance: Instance, path: string, className: string, source: string, ranges: { Range } }
-- Where the text has what is looked for, or nil. Raises for a pattern that is malformed there.
type Finder = (text: string) -> number?

local function patternFinder(pattern: string): Finder?
	-- What starts with .* is found from the start of a line or nowhere, and trying every other place takes seconds in a long line.
	local tried: string = if string.find(pattern, "^%.[%*%+%-]") then `^{pattern}` else pattern
	local function find(text: string): number?
		return (string.find(text, tried))
	end
	return if pcall(find, "") and pcall(find, pattern) then find else nil
end

local function plainFinder(wanted: string): Finder
	return function(text: string): number?
		return (string.find(text, wanted, 1, true))
	end
end

-- Any of them, wherever the first is.
local function anyOf(each: { Finder }): Finder
	return function(text: string): number?
		local first: number? = nil
		for _, find in each do
			local at = find(text)
			if at and (not first or at < first) then first = at end
		end
		return first
	end
end

local function setAt(pattern: string, start: number): string
	local at: number = start + (if string.sub(pattern, start + 1, start + 1) == "^" then 2 else 1)
	-- A ] that comes first is one of the set.
	repeat
		at += if string.sub(pattern, at, at) == "%" then 2 else 1
	until at > #pattern or string.sub(pattern, at, at) == "]"
	return string.sub(pattern, start, at)
end

-- Whether it has a .* .+ or .-, and whether something else in it takes a newline.
local function readPattern(pattern: string): (boolean, boolean)
	local isWild: boolean, takesNewline: boolean = false, false
	local at: number = 1
	while at <= #pattern do
		local isFrontier: boolean = string.sub(pattern, at, at + 1) == "%f"
		if isFrontier then at += 2 end
		local item: string = if string.sub(pattern, at, at) == "["
			then setAt(pattern, at)
			else string.match(pattern, "^%%b..", at) or string.match(pattern, "^%%.", at) or string.sub(pattern, at, at)
		at += #item
		if item == "." then
			isWild = isWild or string.find(pattern, "^[%*%+%-]", at) ~= nil
		elseif #item > 1 and not isFrontier then
			local ok, found = pcall(string.find, "\n", `^{item}`)
			takesNewline = takesNewline or #item == 4 and string.sub(item, 1, 2) == "%b" or ok and found ~= nil
		end
	end
	return isWild, takesNewline
end

type Way = { find: Finder, note: string?, isByLine: boolean?, takesNewline: boolean? }

-- The ways to take a query, from the most exact. The first that finds something is the one meant.
local function readings(query: string): { Way }
	local ways: { Way } = {}
	local hasNewline: boolean = string.find(query, "\n", 1, true) ~= nil
	local function add(find: Finder, patterns: { string }, note: string?)
		local way: Way = { find = find, note = note }
		for _, pattern in patterns do
			local isWild, takesNewline = readPattern(pattern)
			-- To .* and its like a newline is a character like any other, so they'd match across the whole script, and for seconds.
			way.isByLine = way.isByLine or isWild and not hasNewline
			way.takesNewline = way.takesNewline or takesNewline
		end
		table.insert(ways, way)
	end
	local exact = patternFinder(query)
	if exact then add(exact, { query }) end
	local lower: Finder = plainFinder(string.lower(query))
	if string.find(query, "|", 1, true) then
		local each: { Finder }, lowered: { Finder }, patterns: { string } = {}, {}, {}
		for _, part in string.split(query, "|") do
			if part == "" then continue end
			local find = patternFinder(part)
			if find then table.insert(patterns, part) end
			table.insert(each, find or plainFinder(part))
			table.insert(lowered, plainFinder(string.lower(part)))
		end
		add(anyOf(each), patterns, "either side of |")
		lower = anyOf(lowered)
	end
	add(plainFinder(query), {}, "as plain text")
	add(function(text: string): number?
		return lower(string.lower(text))
	end, {}, "as plain text in any case")
	return ways
end

-- `^` and `$` mean the ends of a line, so a source that doesn't match as a whole still may.
local function linesWith(find: Finder, read: Read, isAnchored: boolean, isByLine: boolean): { [number]: number }
	local found: { [number]: number } = {}
	local ok: boolean, at: number? = false, nil
	if not isByLine then ok, at = pcall(find, read.source) end
	if ok and not at and not isAnchored then return found end
	for number, line in splitLines(read.source) do
		local matched, column = pcall(find, line)
		if matched and column then found[number] = column end
	end
	if ok and at and not next(found) then
		local _, before: number = string.gsub(string.sub(read.source, 1, at), "\n", "")
		found[before + 1] = 1
	end
	return found
end

local function isAsked(read: Read, number: number): boolean
	for _, range in read.ranges do
		if number >= range.first and number <= range.last then return true end
	end
	return #read.ranges == 0
end

type Listed = { instance: Instance, path: string, name: string }

-- Fills `rangesOf` with the lines that were asked for of each: none for a whole one.
local function chooseNamed(scripts: { Instance }, names: { string }, rangesOf: { [Instance]: { Range } }): ({ Instance }?, string?)
	local listed: { Listed } = {}
	for _, instance in scripts do
		table.insert(listed, { instance = instance, path = instance:GetFullName(), name = instance.Name })
	end
	local chosen: { Instance } = {}
	for _, given in names do
		local isKnown: boolean = false
		local function choose(range: Range?, isIt: (script: Listed) -> boolean)
			for _, script in listed do
				if not isIt(script) then continue end
				isKnown = true
				local ranges = rangesOf[script.instance]
				if not ranges then table.insert(chosen, script.instance) end
				if not ranges or not range then
					rangesOf[script.instance] = { range }
				elseif #ranges > 0 then
					table.insert(ranges, range)
				end
			end
		end
		local function find(called: string, range: Range?)
			local name: string = string.gsub(string.gsub(called, "^game%.", ""), "^workspace%.", "Workspace.")
			choose(range, function(script)
				return script.path == name or script.name == name or string.sub(script.path, -#name - 1) == `.{name}`
			end)
			if isKnown then return end
			choose(range, function(script)
				return string.find(`.{script.path}`, `.{name}.`, 1, true) ~= nil
			end)
		end
		find(given)
		-- Second, since a script's own name may end like this.
		local called, first, dash, last = string.match(given, "^(.+):(%d+)(%-?)(%d*)$")
		if called and not isKnown then
			local from: number = tonumber(first) :: number
			local to: number = tonumber(last) or (if dash == "" then from else math.huge)
			find(called, { first = math.max(math.min(from, to), 1), last = math.max(from, to, 1) })
		end
		if not isKnown then return nil, `no script is called {given}, or is in something called that` end
	end
	return chosen, nil
end

local function totalOf(reads: { Read }): number
	local total: number = 0
	for _, read in reads do
		total += #read.source
	end
	return total
end

local function heading(read: Read): string
	return `{read.path} ({read.className}, {#read.source} characters)`
end

local function showRanges(read: Read, out: { string })
	local lines: { string } = splitLines(read.source)
	local count: number = Query.CountLines(read.source)
	for _, range in read.ranges do
		if range.first > count then
			table.insert(out, `=== {heading(read)}: it has only {count} line(s)`)
			continue
		end
		local last: number = math.min(range.last, count)
		table.insert(out, `=== {heading(read)}, lines {range.first}-{last} of {count}`)
		for number = range.first, last do
			table.insert(out, `{number}: {lines[number]}`)
		end
	end
end

-- Whole, or as much of each as was asked for.
local function showWhole(reads: { Read }, out: { string })
	for _, read in reads do
		if #read.ranges > 0 then
			showRanges(read, out)
			continue
		end
		table.insert(out, `=== {heading(read)}`)
		table.insert(out, (string.gsub(string.gsub(read.source, "\r\n", "\n"), "%s+$", "")))
	end
end

local function showLines(read: Read, found: { [number]: number }, context: number, room: number, out: { string }): number
	local lines: { string } = splitLines(read.source)
	local numbers: { number } = {}
	for number in found do
		table.insert(numbers, number)
	end
	table.sort(numbers)
	table.insert(out, heading(read))
	local lastLine: number = 0
	for index, number in numbers do
		if index > room then break end
		local shown: string = clipLine(lines[number], found[number])
		if context == 0 then
			table.insert(out, `{number}: {string.match(shown, "^%s*(.*)$")}`)
			continue
		end
		if number <= lastLine then
			out[#out - (lastLine - number)] = `>{number}: {shown}`
		end
		local endLine: number = math.min(number + context, #lines)
		for at = math.max(number - context, lastLine + 1), endLine do
			table.insert(out, if at == number then `>{at}: {shown}` else ` {at}: {clipLine(lines[at], 1)}`)
		end
		lastLine = endLine
	end
	return math.min(#numbers, room)
end

local function showSizes(reads: { Read }, out: { string })
	for index, read in reads do
		if index > MAX_LISTED then break end
		table.insert(out, heading(read))
	end
	if #reads > MAX_LISTED then table.insert(out, `-- and {#reads - MAX_LISTED} more; name a root`) end
end

-- Every script whole but the huge ones, or when that is too much, only how large each is.
local function showPlace(reads: { Read }, out: { string })
	local small: { Read }, large: { Read } = {}, {}
	for _, read in reads do
		table.insert(if #read.source > PLACE_WHOLE_CHARS / 2 then large else small, read)
	end
	if totalOf(small) <= PLACE_WHOLE_CHARS then
		showWhole(small, out)
	else
		large = reads
	end
	showSizes(large, out)
	if #large > 0 then table.insert(out, "-- only sizes: pass query for lines, or scripts for whole ones") end
end

type Arguments = {
	query: string?,
	pattern: string?,
	scripts: { string }?,
	root: string?,
	listOnly: boolean?,
	contextLines: number?,
	maxResults: number?,
	drift: boolean?,
}

function Tool.Run(arguments: Arguments): Result
	local root: Instance = game
	if type(arguments.root) == "string" and arguments.root ~= "" then
		local found, why = Path.Resolve(arguments.root :: string)
		if not found then
			return Reply.Fail(why :: string)
		end
		root = found
	end

	if arguments.drift then
		return checkDrift(root)
	end

	local scripts: { Instance } = Query.Scripts(root)
	local named: { string }? = arguments.scripts
	local rangesOf: { [Instance]: { Range } } = {}
	if named and #named > 0 and #scripts > 0 then
		local chosen, problem = chooseNamed(scripts, named, rangesOf)
		if not chosen then return Reply.Fail(problem :: string) end
		scripts = chosen
	end
	local reads: { Read } = {}
	-- As the editor has it, which is what tart.Edit looks for text in.
	local unreadable: number = readEach(scripts, Query.ReadSource, function(instance, source)
		table.insert(reads, { instance = instance, path = instance:GetFullName(), className = instance.ClassName, source = source, ranges = rangesOf[instance] or {} })
	end)
	local out: { string } = {}
	local function answer(): Result
		if unreadable > 0 then
			table.insert(out, `-- {unreadable} script(s) couldn't be read: allow script injection for Tart in Plugin Management`)
		end
		return Reply.Text(table.concat(out, "\n"))
	end
	if #reads == 0 then
		if #scripts == 0 then table.insert(out, `no script under {if root == game then "the place" else root:GetFullName()}`) end
		return answer()
	end

	local query: string? = arguments.query or arguments.pattern
	if not query or query == "" then
		local show = if arguments.listOnly then showSizes elseif named and #named > 0 then showWhole else showPlace
		show(reads, out)
		return answer()
	end

	local isAnchored: boolean = string.sub(query, 1, 1) == "^" or string.sub(query, -1) == "$" or string.find(query, "%f", 1, true) ~= nil
	local isCutShort: boolean = false
	local matching: { Read } = {}
	local linesOf: { [Read]: { [number]: number } } = {}
	for _, way in readings(query) do
		isCutShort = isCutShort or (way.isByLine and way.takesNewline) == true
		for _, read in reads do
			Scope.Breathe()
			local found = linesWith(way.find, read, isAnchored, way.isByLine == true)
			for number in found do
				if not isAsked(read, number) then found[number] = nil end
			end
			if not next(found) then continue end
			table.insert(matching, read)
			linesOf[read] = found
		end
		if #matching == 0 then continue end
		if way.note then table.insert(out, `-- found {way.note}`) end
		break
	end
	if #matching == 0 then
		local isScoped: boolean = named ~= nil and #named > 0
		local parts: { [Instance]: { Range } } = {}
		local chosen = if isScoped then nil else chooseNamed(scripts, { query }, parts)
		table.insert(out, `no script under {if root == game then "the place" else root:GetFullName()} matched{if chosen then ", but this is called that:" else ""}`)
		if isCutShort then table.insert(out, "-- .* .+ .- stayed within one line; put a newline in the query to match across lines") end
		local called: { Read } = {}
		local isPart: boolean = false
		for _, read in reads do
			if not chosen or not table.find(chosen, read.instance) then continue end
			table.insert(called, read)
			read.ranges = parts[read.instance]
			isPart = isPart or #read.ranges > 0
		end
		local show = if not arguments.listOnly and (isPart or totalOf(called) <= FOUND_WHOLE_CHARS) then showWhole else showSizes
		show(called, out)
		return answer()
	end

	if arguments.listOnly then
		showSizes(matching, out)
		return answer()
	end
	if not arguments.contextLines and not arguments.maxResults then
		-- One large script that matches too is no reason to cut the small ones.
		local small: { Read }, large: { Read } = {}, {}
		for _, read in matching do
			table.insert(if #read.source > FOUND_WHOLE_CHARS then large else small, read)
		end
		if totalOf(small) <= FOUND_WHOLE_CHARS then
			showWhole(small, out)
			matching = large
		end
		if #matching == 0 then return answer() end
	end
	local context: number = math.clamp(arguments.contextLines or 0, 0, MAX_CONTEXT)
	local limit: number = math.clamp(arguments.maxResults or DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS)
	local hits: number, total: number, unshown: number = 0, 0, 0
	for _, read in matching do
		for _ in linesOf[read] do
			total += 1
		end
		if hits < limit then
			hits += showLines(read, linesOf[read], context, limit - hits, out)
			continue
		end
		unshown += 1
		if unshown <= MAX_LISTED then table.insert(out, heading(read)) end
	end
	if total > limit then table.insert(out, `-- {limit} of {total} lines; narrow the query or the root`) end
	if unshown > MAX_LISTED then table.insert(out, `-- {unshown - MAX_LISTED} more scripts matched`) end
	return answer()
end

return Tool
