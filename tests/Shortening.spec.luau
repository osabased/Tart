--!strict

-- The rule for a shortened reply: every fact is still there, or the reply says how much it left out. Checked on
-- generated inputs, by reading the reply back and comparing it with what went in.

local Roblox: any = require("@lune/roblox")
local Serialize = require("../src/plugin/Exec/Serialize")
local loadPlugin = require("./loadPlugin")

local ROUNDS = 60

local Spec: { [string]: () -> () } = {}

local function pick(list: { any }): any
	return list[math.random(#list)]
end

local function eachRound(check: (round: number) -> ())
	for round = 1, ROUNDS do
		math.randomseed(round)
		local ok: boolean, problem: any = pcall(check, round)
		assert(ok, `round {round}: {problem}`)
	end
end

type Logged = { time: string, severity: string, text: string?, stack: string? }

local TEXTS = {
	"ready", "", "Shop:12: boom", "[error] Shop:12: boom", "[Shop] open", "#1", "#1 (2 total) ready", "x2 ready",
	"a\nb\nc", "a", "b", "| b", "  at Shop:1", "10:00:00 ready", "-- the last 2 of 9 lines", "ready x2",
}
local FRAMES = {
	{ "Script 'A.Shop', Line 12 - function buy", "A.Shop:12 buy" },
	{ "Script 'A.Shop', Line 12 - buy", "A.Shop:12 buy" },
	{ "Script 'A.Shop', Line 3 - upvalue sell", "A.Shop:3 upvalue sell" },
	{ "Script 'A.Main', Line 4", "A.Main:4" },
	{ "[C] in function 'error'", "[C] in function 'error'" },
}

local function logEntries(): ({ any }, { Logged })
	local entries: { any }, logged: { Logged } = {}, {}
	local time: number = 43_200
	local function log(severity: string, text: string)
		table.insert(entries, { cursor = #entries + 1, time = time, severity = severity, text = text })
	end
	for _ = 1, math.random(1, 25) do
		time += pick({ 0, 0, 0, 1 })
		local message: Logged = {
			time = os.date("%H:%M:%S", time) :: string,
			severity = pick({ "print", "print", "info", "warn", "error", "error" }),
			text = pick(TEXTS),
		}
		log(message.severity, message.text :: string)
		if message.severity == "error" and math.random() < 0.7 then
			local frames: { string } = {}
			log("info", "Stack Begin")
			for _ = 1, math.random(1, 3) do
				local frame = pick(FRAMES)
				log("info", frame[1])
				table.insert(frames, frame[2])
			end
			log("info", "Stack End")
			message.stack = table.concat(frames, " < ")
		end
		table.insert(logged, message)
	end
	return entries, logged
end

local function readBack(reply: string): { Logged }
	local logged: { { time: string, of: Logged } } = {}
	local numbered: { [number]: Logged } = {}
	local totals: { [Logged]: number } = {}
	local time: string = ""
	local open: Logged? = nil
	for _, line: string in string.split(reply, "\n") do
		if open and string.sub(line, 1, 2) == "| " then
			open.text = `{open.text}\n{string.sub(line, 3)}`
			continue
		end
		if open and string.sub(line, 1, 5) == "  at " then
			open.stack = string.sub(line, 6)
			continue
		end
		local clock: string?, afterClock: string? = string.match(line, "^(%d%d:%d%d:%d%d) (.*)$")
		if clock then time, line = clock, afterClock :: string end
		local number: string?, total: string?, afterTotal: string? = string.match(line, "^#(%d+) %((%d+) total%) (.*)$")
		if number then line = afterTotal :: string end
		local run: string?, afterRun: string? = string.match(line, "^x(%d+) (.*)$")
		if run then line = afterRun :: string end

		local message: Logged
		local earlier: string? = string.match(line, "^#(%d+)$")
		if earlier then
			message = numbered[tonumber(earlier) :: number]
			assert(message, `#{earlier} points at nothing`)
			open = nil
		else
			local severity: string?, text: string? = string.match(line, "^%[(%a+)%] (.*)$")
			local isLevel: boolean = severity ~= nil and table.find({ "print", "info", "warn", "error" }, severity) ~= nil
			message = { time = "", severity = if isLevel then severity :: string else "print", text = if isLevel then text else line }
			open = message
			if number then
				numbered[tonumber(number) :: number] = message
				totals[message] = tonumber(total) :: number
			end
		end
		for _ = 1, tonumber(run or "1") :: number do
			table.insert(logged, { time = time, of = message })
		end
	end
	local out: { Logged } = {}
	local counted: { [Logged]: number } = {}
	for _, item in logged do
		local message: Logged = item.of
		counted[message] = (counted[message] or 0) + 1
		table.insert(out, { time = item.time, severity = message.severity, text = message.text, stack = message.stack })
	end
	for message, total in totals do
		assert(counted[message] == total, `said {total} in total, showed {counted[message]}`)
	end
	return out
end

local function describe(logged: { Logged }): string
	local lines: { string } = {}
	for _, message in logged do
		table.insert(lines, string.format("%s %s %q %q", message.time, message.severity, message.text or "", message.stack or ""))
	end
	return table.concat(lines, "\n")
end

local Fold = loadPlugin("Log/Fold", { modules = { Buffer = {} } })

local function readLogs(entries: { any }, arguments: any): string
	local tool = loadPlugin("Tools/GetLogs", {
		modules = { Fold = Fold, Buffer = { id = "log", Since = function(): ({ any }, number) return entries, 0 end } },
	})
	return tool.Run(arguments).content[1].text
end

Spec["get_logs reads back as exactly what was logged, in no more characters than raw"] = function()
	eachRound(function()
		local entries, logged = logEntries()
		local reply: string = readLogs(entries, { count = 300 })
		local wanted: string, got: string = describe(logged), describe(readBack(reply))
		assert(got == wanted, `logged:\n{wanted}\nread back:\n{got}\nfrom:\n{reply}`)
		assert(#reply <= #readLogs(entries, { count = 300, raw = true }), `longer than raw:\n{reply}`)
	end)
end

Spec["get_logs says how many lines it left out"] = function()
	eachRound(function()
		local entries = logEntries()
		local reply: string = readLogs(entries, { count = 5 })
		local shown: string?, all: string? = string.match(reply, "^%-%- the last (%d+) of (%d+) lines\n")
		if #entries <= 5 then return end
		local raw: string = readLogs(entries, { count = 5, raw = true })
		if not shown then
			assert(raw == readLogs(entries, { count = 300, raw = true }), "left lines out without a word")
			return
		end
		assert(tonumber(all) == #entries and tonumber(shown) :: number >= 5, reply)
	end)
end

local CLASSES = { "Folder", "Part", "Model", "StyleRule", "ModuleScript" }

local function grow(parent: any, levels: number)
	local many: string? = if math.random() < 0.3 then pick(CLASSES) else nil
	for _ = 1, if many then math.random(8, 14) else math.random(0, 5) do
		local child: any = Roblox.Instance.new(many or pick(CLASSES))
		if math.random() < 0.6 then child.Name = pick({ "Door", "Lamp", "Wall", "Sign", "Shelf", "Till", "Tray" }) end
		child.Parent = parent
		if levels > 1 and math.random() < 0.4 then grow(child, levels - 1) end
	end
end

local function readTree(root: any, arguments: any): string
	arguments.root = "Root"
	local place: any = Roblox.Instance.new("DataModel")
	return loadPlugin("Tools/GetTree", {
		modules = {
			Path = { Resolve = function(): any return root end },
			Query = loadPlugin("Lib/Query", { globals = { game = place, typeof = function() return "Instance" end } }),
		},
		globals = { game = place },
	}).Run(arguments).content[1].text
end

local function countIn(line: string): number
	local run: string?, under: string? = string.match(line, "^%s*(%d+) x %a+ %+(%d+): ")
	if run then return tonumber(run) :: number + tonumber(under) :: number end
	run = string.match(line, "^%s*(%d+) x %a+: ")
	if run then return tonumber(run) :: number end
	local twins: string? = string.match(line, " x(%d+)$")
	if twins then return tonumber(twins) :: number end
	return 1 + (tonumber(string.match(line, " %+(%d+)$") or "0") :: number)
end

Spec["get_tree accounts for every instance"] = function()
	eachRound(function()
		local root: any = Roblox.Instance.new("Folder")
		root.Name = "Root"
		grow(root, 4)
		local reply: string = readTree(root, { depth = math.random(1, 5), maxNodes = pick({ 1, 3, 10, 300 }) })
		local accounted: number = 0
		for _, line in string.split(reply, "\n") do
			if line == "" then continue end
			local leftOut: string? = string.match(line, "^%-%- (%d+) more instances")
			accounted += if leftOut then tonumber(leftOut) :: number else countIn(line)
		end
		local total: number = #root:GetDescendants() + 1
		assert(accounted == total, `{total} instances, {accounted} accounted for:\n{reply}`)
	end)
end

Spec["a get_tree class search finds every one at any depth, or says how many it left out"] = function()
	eachRound(function()
		local root: any = Roblox.Instance.new("Configuration")
		root.Name = "Root"
		grow(root, 5)
		local total: number = 0
		for _, instance in root:GetDescendants() do
			if instance.ClassName == "StyleRule" then total += 1 end
		end
		local reply: string = readTree(root, {
			className = "StyleRule", maxNodes = pick({ 2, 300 }), depth = if math.random() < 0.5 then 2 else nil,
		})
		local accounted: number = 0
		for _, line in string.split(reply, "\n") do
			local leftOut: string? = string.match(line, "^%-%- (%d+) more StyleRule")
			if leftOut then
				accounted += tonumber(leftOut) :: number
			elseif string.find(line, "^%s*StyleRule$") or string.find(line, "(StyleRule)", 1, true) then
				accounted += 1
			end
		end
		assert(accounted == total, `{total} StyleRules, {accounted} accounted for:\n{reply}`)
		assert(total > 0 or string.find(reply, "no StyleRule at or under", 1, true), reply)
	end)
end

Spec["a rendered number reads back as the number it was"] = function()
	local box: buffer = buffer.create(4)
	eachRound(function()
		local value: number = (math.random() - 0.5) * 10 ^ math.random(-8, 12)
		assert(tonumber(Serialize.Render(value)) == value, Serialize.Render(value))
		buffer.writef32(box, 0, value)
		local single: number = buffer.readf32(box, 0)
		local text: string = Serialize.Render(single)
		buffer.writef32(box, 0, tonumber(text) :: number)
		assert(buffer.readf32(box, 0) == single and #text <= 16, text)
	end)
	assert(Serialize.Render(0.30000001192092896) == "0.3")
end

Spec["clipped text stays UTF-8 and says how much is gone"] = function()
	eachRound(function()
		local characters: { string } = {}
		for index = 1, math.random(1, 400) do
			characters[index] = pick({ "a", "\u{e9}", "\u{3042}", "\u{1F600}" })
		end
		local text: string = table.concat(characters)
		local rendered: string = Serialize.Render(text)
		assert(utf8.len(rendered), "cut a character in half")
		local gone: string? = string.match(rendered, "%(%+(%d+) more%)")
		local kept: string = string.match(rendered, '^"(.-)%.%.%. %(') or string.sub(rendered, 2, -2)
		assert(#kept + (tonumber(gone or "0") :: number) == #text, "miscounted")
		local clipped: string = Serialize.Clip(text, 50, math.random(1, #text))
		assert(utf8.len(clipped) and #clipped <= 50, "Clip cut a character in half")
	end)
end

Spec["no two keys of a table become one in JSON"] = function()
	eachRound(function()
		local value: { [any]: number } = {}
		for _ = 1, 12 do
			value[pick({ "\255\1", "\255\2", "\\255\2", "1", 1, 2, "2", "1'", true, "true" })] = 1
		end
		local wanted: number, got: number = 0, 0
		for _ in value do wanted += 1 end
		for key in Serialize.ToJsonValue(value) do
			assert(type(key) ~= "string" or utf8.len(key), "a key isn't UTF-8")
			got += 1
		end
		assert(got == wanted, `{wanted} keys in, {got} out`)
	end)
end

Spec["run_luau's output is whole, or says how many messages and characters are gone"] = function()
	local excerpt = loadPlugin("Log/Excerpt", { modules = { Buffer = {}, Fold = Fold, Serialize = Serialize } })
	eachRound(function()
		local size: number = pick({ 5, 40, 3000 })
		local logged: { any } = {}
		for index = 1, pick({ 0, 1, 3, 30, 250, 600 }) do
			local text: string = string.rep(pick({ "a", "\u{3042}", "x\n", "[error] " }), math.random(1, size))
			logged[index] = { cursor = index, time = 0, severity = "print", text = text }
		end
		local lost: number = pick({ 0, 7 })
		local lines: { string }, clipped: boolean = excerpt(logged, lost)
		local reply: string = table.concat(lines, "\n")
		assert(#reply < 7000 and utf8.len(reply), "too long, or cut in half")

		local messages: number, gone: number, cut: boolean = 0, 0, false
		local index: number = 0
		local totals: { [string]: number }, counted: { [string]: number } = {}, {}
		for _, line in string.split(reply, "\n") do
			local number: string?, total: string?, afterTotal: string? = string.match(line, "^  #(%d+) %((%d+) total%) (.*)$")
			if number then
				totals[number], counted[number] = tonumber(total) :: number, 0
				line = `  {afterTotal}`
			end
			local run: string?, afterRun: string? = string.match(line, "^  x(%d+) (.*)$")
			if run then line = `  {afterRun}` end
			local times: number = tonumber(run or "1") :: number
			local again: string? = string.match(line, "^  #(%d+)$")
			local mark: string? = again or number
			if mark then
				assert(counted[mark], `#{mark} points at nothing`)
				counted[mark] += times
			end
			local dropped: string? = string.match(line, "^  …%(%+(%d+) lines dropped")
			if dropped then
				gone, cut = tonumber(dropped) :: number, true
				index += gone
			elseif lost > 0 and index == 0 and string.find(line, "^  …%(7 earlier lines are lost") then
				cut = true
			elseif again or string.find(line, "^  %[print%] ") then
				messages += times
				index += times
			else
				assert(line == "" or string.find(line, "^    ") or #lines == 0, `reads as something else: {line}`)
			end
			local more: string? = string.match(line, "…%(%+(%d+) more chars")
			if more then
				cut = true
				local kept: number = #logged[index].text - (tonumber(more) :: number)
				assert(kept > 2290 and kept <= 2300, `{kept} characters kept`)
			end
		end
		for mark, total in totals do assert(counted[mark] == total, `said #{mark} comes {total} times, showed {counted[mark]}`) end
		assert(messages + gone == #logged, `{#logged} messages, {messages} shown, {gone} said to be gone`)
		assert(clipped == cut, "the flag and the words disagree")
	end)
end

Spec["what a run printed over and over takes one line, and leaves the rest its room"] = function()
	local logged: { any } = {}
	local function log(severity: string, text: string) table.insert(logged, { cursor = 0, time = #logged, severity = severity, text = text }) end
	log("print", "start")
	for _ = 1, 200 do log("print", "tick") end
	log("error", "Shop:12: boom")
	for _, line in { "Stack Begin", "Script 'Shop', Line 12 - function buy", "Script 'Main', Line 4", "Stack End" } do log("info", line) end
	for _ = 1, 200 do log("print", "tick") end
	log("print", "end")
	local lines: { string }, clipped: boolean = loadPlugin("Log/Excerpt", { modules = { Buffer = {}, Fold = Fold, Serialize = Serialize } })(logged, 0)
	local text: string = table.concat(lines, "\n")
	assert(not clipped and text == "  [print] start\n  #2 (400 total) x200 [print] tick\n  [error] Shop:12: boom\n    at Shop:12 buy < Main:4\n  x200 #2\n  [print] end", text)
end

Spec["a printed table says how many entries it left out"] = function()
	eachRound(function()
		local value: { [any]: any } = {}
		for index = 1, math.random(1, 90) do value[index] = pick({ index, "text", true }) end
		for index = 1, math.random(0, 40) do value[`key{index}`] = index end
		local total: number = 0
		for _ in value do total += 1 end
		local rendered: string = Serialize.Render(value)
		local left: string? = string.match(rendered, "%-%- (%d+) more entries not shown")
		local _, shown = string.gsub(rendered, ",\n", "")
		assert(shown + (tonumber(left or "0") :: number) == total, `{total} entries, {shown} shown, {left} left out`)
	end)
end

return Spec
