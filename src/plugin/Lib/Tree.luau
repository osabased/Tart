--!strict

-- Everything under an instance as indented text, one line each: what it is, where, how big, and what was set on it.
-- An agent that wants this writes it by hand, property by property, for every class it expects.

local Query = require(script.Parent.Query)
local Scope = require(script.Parent.Parent.Exec.Scope)

-- What comes back from a call is cut hard past 12,000 characters, so this stops well before it.
local MAX_LINES = 200
local MAX_CHARACTERS = 9_000
local MAX_TEXT = 80
local MAX_DEPTH = 50
-- In studs, and in the length of a turned unit vector.
local ROUNDING = 0.002
-- As many of an instance's children as are compared for what they share.
local MAX_COMPARED = 300
-- Fifty thousand parts that are all the same make one line, and half a minute of reading.
local MAX_READ = 2_000

-- Said by the line itself, or another way of saying a property that is listed.
local SAID: { [string]: boolean } = {
	Name = true,
	Parent = true,
	Font = true,
	WorldPivot = true,
	Origin = true,
	LocalTransparencyModifier = true,
	DiagonalFieldOfView = true,
	MaxAxisFieldOfView = true,
	-- Off on all that Roblox itself puts in a running game.
	Archivable = true,
}
-- Set in Studio, though no script can write them.
local SET_IN_STUDIO: { [string]: boolean } = { MeshContent = true, MeshId = true }
local SAID_OF_PART: { [string]: boolean } = { Position = true, Orientation = true, Rotation = true, Size = true, CFrame = true }

-- Each says the same as the other, which is the one to set it by.
local ALSO: { [string]: { string } } = { AudioContent = { "SoundId" }, ColorMap = { "Texture" }, ColorMapContent = { "ColorMap", "Texture" }, MeshContent = { "MeshId" }, TextureContent = { "Texture", "TextureID", "TextureId" } }

-- `also` has those that say what another in `names` says, if they are no more than an asset's address.
type Settable = { names: { string }, also: { [string]: boolean } }
local settableOf: { [string]: Settable } = {}

-- The properties of a class that a person can set. Without Studio's reflection there are none to list.
local function settable(instance: any): Settable
	local class: string = instance.ClassName
	if settableOf[class] then return settableOf[class] end
	local read: boolean, properties: any = pcall(function(): any
		return (game :: any):GetService("ReflectionService"):GetPropertiesOfClass(class)
	end)
	local names: { string }, also: { [string]: boolean } = {}, {}
	if read then
		local has: { [string]: boolean } = {}
		for _, property in properties do
			has[property.Name] = true
		end
		local isPart: boolean = instance:IsA("BasePart")
		for _, property in properties do
			local name: string, display: any = property.Name, property.Display
			if SAID[name] or (isPart and SAID_OF_PART[name]) or (name == "CFrame" and has.Position) or has[string.match(name, "^World(.+)") or ""] or (name == "Transparency" and has.BackgroundTransparency) then continue end
			if has[`{name}3`] or (name == "BrickColor" and has.Color) then continue end
			if string.find(name, "^%l") or string.find(name, "Surface$") or string.find(name, " ", 1, true) then continue end
			-- What the engine works out, like TextBounds, counts as modified too.
			if property.Permits and not property.Permits.Write and not SET_IN_STUDIO[name] then continue end
			if display and display.DeprecationMessage and display.DeprecationMessage ~= "" then continue end
			table.insert(names, name)
		end
		table.sort(names)
		for _, name in names do
			for _, other in ALSO[name] or { (string.gsub(name, "Content$", "")) } do
				if other ~= name and table.find(names, other) then also[name] = true end
			end
		end
	end
	settableOf[class] = { names = names, also = also }
	return settableOf[class]
end

local function number(value: number): string
	local text: string = string.format("%.3f", value)
	text = string.gsub(string.gsub(text, "0+$", ""), "%.$", "")
	return if text == "-0" then "0" else text
end

-- Six digits, or as many as leave three decimals.
local function exact(value: number): string
	if value == math.floor(value) then return if math.abs(value) < 2 ^ 53 then string.format("%.0f", value + 0) else tostring(value) end
	if value ~= value then return "nan" end
	local digits: number = math.max(6, math.ceil(math.log10(math.abs(value))) + 3)
	return string.format(`%.{digits}g`, value)
end

local function join(write: (number) -> string, ...: number): string
	local parts: { string } = {}
	for _, value in { ... } do
		table.insert(parts, write(value))
	end
	return table.concat(parts, ",")
end

local WRITTEN: { [string]: (any) -> string? } = {
	number = exact,
	Vector3 = function(v): string return join(exact, v.X, v.Y, v.Z) end,
	Vector2 = function(v): string return join(exact, v.X, v.Y) end,
	UDim = function(u): string return `\{{join(exact, u.Scale, u.Offset)}}` end,
	UDim2 = function(u): string return `\{{join(exact, u.X.Scale, u.X.Offset)}},\{{join(exact, u.Y.Scale, u.Y.Offset)}}` end,
	Color3 = function(c): string return `#{c:ToHex()}` end,
	CFrame = function(c): string
		local x, y, z = c:ToOrientation()
		return `{join(number, c.X, c.Y, c.Z)} rot {join(number, math.deg(x), math.deg(y), math.deg(z))}`
	end,
	EnumItem = function(item): string return item.Name end,
	Font = function(font): string return `{string.match(font.Family, "([^/]+)%.json$") or font.Family} {font.Weight.Name}{if font.Style == Enum.FontStyle.Italic then " Italic" else ""}` end,
	Instance = function(instance): string return instance:GetFullName() end,
	Content = function(content): string return if content.Uri then `"{content.Uri}"` else content.SourceType.Name end,
	["nil"] = function(): string? return nil end,
}

local function cut(text: string, limit: number): string
	if #text <= limit then return text end
	while string.find(string.sub(text, limit + 1, limit + 1), "[\128-\191]") do
		limit -= 1
	end
	return `{string.sub(text, 1, limit)}…(+{#text - limit})`
end

local function written(value: any): string?
	local write = WRITTEN[typeof(value)]
	if write then return write(value) end
	local text: string = tostring(value)
	if not utf8.len(text) then return `<{#text} bytes>` end
	text = cut(text, MAX_TEXT)
	return if type(value) == "string" then `"{string.gsub(text, "\n", "\\n")}"` else text
end

-- What one instance is, before it is known what it shares with those beside it.
type Fact = { key: string, text: string }
-- `size` is there also when a Size in the facts says it already.
type Reading = { instance: any, name: string, class: string, place: string?, size: string?, facts: { Fact } }
-- What most children of one instance have in common, which is said once above them.
type Shared = { class: string, facts: { [string]: string }, text: string }

-- Roblox's own windows in every player's screen.
local OWN_WINDOWS: { [string]: boolean } = { BubbleChat = true, Chat = true, Freecam = true }

local function word(fact: Fact): string
	return if fact.key == "size" then `size {fact.text}` elseif string.sub(fact.key, 1, 1) == "#" then fact.key else `{fact.key}={fact.text}`
end

local function frameOf(frame: CFrame): string
	return (string.gsub(written(frame) :: string, " rot 0,0,0$", ""))
end

local function sizeOf(size: Vector3): string
	return join(number, size.X, size.Y, size.Z)
end

local function isApart(a: CFrame, b: CFrame): boolean
	return (a.Position - b.Position).Magnitude > ROUNDING or (a.RightVector - b.RightVector).Magnitude > ROUNDING or (a.UpVector - b.UpVector).Magnitude > ROUNDING
end

-- Where it is, how big, and whether its Size says that already.
local function placed(instance: any): (string?, string?, boolean?)
	if instance:IsA("BasePart") then
		return `at {frameOf(instance.CFrame)}`, sizeOf(instance.Size)
	elseif instance:IsA("Model") and not instance:IsA("WorldRoot") then
		local frame: CFrame, size: Vector3 = instance:GetBoundingBox()
		if size.Magnitude == 0 then return nil, nil end
		local pivot: CFrame = instance:GetPivot()
		return `at {frameOf(frame)}{if isApart(frame, pivot) then ` pivot {frameOf(pivot)}` else ""}`, sizeOf(size)
	elseif instance:IsA("GuiObject") then
		-- One in no screen has no place on it yet, and a Size in pixels alone is listed as what was set.
		local size: Vector2, wanted: UDim2 = instance.AbsoluteSize, instance.Size
		if size.X == 0 and size.Y == 0 then return nil, nil end
		local isAsSet: boolean = wanted.X.Scale == 0 and wanted.Y.Scale == 0 and wanted.X.Offset == size.X and wanted.Y.Offset == size.Y
		local corner: Vector2 = instance.AbsolutePosition
		return `at {join(number, corner.X, corner.Y)}`, `{join(number, size.X, size.Y)} px`, isAsSet
	elseif instance:IsA("LuaSourceContainer") then
		local isRead: boolean, count: any = pcall(Query.LinesOf, instance)
		return if isRead then `{count} lines` else "lines unreadable"
	end
	return nil, nil
end

local function add(facts: { Fact }, values: { [string]: any }, prefix: string)
	local names: { string } = {}
	for name in values do
		if not string.find(name, "^RBX") then table.insert(names, name) end
	end
	table.sort(names)
	for _, name in names do
		local text: string? = written(values[name])
		if text then table.insert(facts, { key = prefix .. name, text = text }) end
	end
end

local function valueOf(instance: any, name: string): string?
	local value: any = instance[name]
	local text: string? = written(value)
	if text and typeof(value) == "Instance" and value:IsDescendantOf(instance) then return string.sub(text, #instance:GetFullName() + 2) end
	return text
end

local function read(instance: any): Reading
	local facts: { Fact } = {}
	local isPlaced: boolean, place: any, size: any, isSaid: any = pcall(placed, instance)
	if not isPlaced then place, size = nil, nil end
	if size and not isSaid then table.insert(facts, { key = "size", text = size }) end
	local own: Settable = settable(instance)
	for _, name in own.names do
		-- Some can be listed and not read.
		local isRead: boolean, text: any = pcall(function(): string?
			if not instance:IsPropertyModified(name) then return nil end
			local value: any = instance[name]
			if own.also[name] and (typeof(value) ~= "Content" or value.Uri) then return nil end
			return valueOf(instance, name)
		end)
		if isRead and text then table.insert(facts, { key = name, text = text }) end
	end
	if instance:IsA("StyleRule") then add(facts, instance:GetProperties(), "") end
	add(facts, instance:GetAttributes(), "@")
	for _, tag in instance:GetTags() do
		table.insert(facts, { key = `#{tag}`, text = "" })
	end
	return { instance = instance, name = instance.Name, class = instance.ClassName, place = place, size = size, facts = facts }
end

-- The one that comes most often, and how often.
local function commonest(counts: { [string]: number }): (string?, number)
	local best: string?, most: number = nil, 0
	for value, count in counts do
		if count > most or (count == most and value < best :: string) then best, most = value, count end
	end
	return best, most
end

-- Only what two in three have, so that those that differ stand out, and are few.
local function shared(readings: { Reading }): Shared?
	local classes: { [string]: number } = {}
	for _, reading in readings do
		classes[reading.class] = (classes[reading.class] or 0) + 1
	end
	local class: string?, members: number = commonest(classes)
	if not class or members < 3 or members * 3 < #readings * 2 then return nil end
	local texts: { [string]: { [string]: number } }, order: { string } = {}, {}
	for _, reading in readings do
		if reading.class ~= class then continue end
		for _, fact in reading.facts do
			if not texts[fact.key] then
				texts[fact.key] = {}
				table.insert(order, fact.key)
			end
			texts[fact.key][fact.text] = (texts[fact.key][fact.text] or 0) + 1
		end
	end
	local facts: { [string]: string }, words: { string } = {}, {}
	for _, key in order do
		local text: string?, count: number = commonest(texts[key])
		-- One without a tag or an attribute has nothing to say instead.
		local isEnough: boolean = if string.find(key, "^[@#]") then count == members else count * 3 >= members * 2
		if not isEnough then continue end
		facts[key] = text :: string
		table.insert(words, word({ key = key, text = text :: string }))
	end
	return { class = class, facts = facts, text = if #words == 0 then `, each a {class}:` else `, each a {class} with {table.concat(words, " ")} unless it says otherwise:` }
end

-- What it has of a fact that it doesn't list, or nil without it.
local function unlistedFact(reading: Reading, key: string): string?
	if key == "size" then return reading.size end
	if not table.find(settable(reading.instance).names, key) then return nil end
	local isRead: boolean, text: any = pcall(valueOf, reading.instance, key)
	return if isRead then text or "none" else "unreadable"
end

local function describe(reading: Reading, among: Shared?): string
	local isMember: boolean = among ~= nil and among.class == reading.class
	local common: { [string]: string } = if among then among.facts else {}
	local words: { string } = { if isMember or (not among and reading.name == reading.class) then reading.name else `{reading.name} ({reading.class})` }
	if reading.place then table.insert(words, reading.place) end
	local said: { [string]: boolean } = {}
	for _, fact in reading.facts do
		said[fact.key] = true
		if not isMember or common[fact.key] ~= fact.text then table.insert(words, word(fact)) end
	end
	local missing: { string } = {}
	for key in common do
		if not said[key] then table.insert(missing, key) end
	end
	table.sort(missing)
	for _, key in missing do
		local text: string? = unlistedFact(reading, key)
		if text and text ~= common[key] then
			table.insert(words, word({ key = key, text = text }))
		elseif not text and (isMember or string.find(key, "^[@#]")) then
			table.insert(words, `no {key}`)
		end
	end
	return table.concat(words, " ")
end

local function childrenOf(instance: Instance): { Instance }
	local parent: Instance? = instance.Parent
	return if parent and OWN_WINDOWS[instance.Name] and parent:IsA("PlayerGui") then {} else instance:GetChildren()
end

-- How deep it can go in as many lines as it may take, one level at the least.
local function reach(roots: { Instance }): number
	local level: { Instance } = roots
	local lines: number = #roots
	for depth = 1, MAX_DEPTH do
		local below: { Instance } = {}
		for _, instance in level do
			for _, child in childrenOf(instance) do
				table.insert(below, child)
			end
		end
		lines += #below
		if #below == 0 or lines > MAX_LINES then return math.max(1, depth - 1) end
		level = below
	end
	return MAX_DEPTH
end

-- `known` is what was read of each already, for one who asks again with less depth.
local function list(roots: { Instance }, depth: number, room: number, known: { [Instance]: Reading }): (string, number, boolean)
	local isWhole: boolean = room == math.huge
	local reads: number = 0
	for _ in known do
		reads += 1
	end
	local function readingOf(instance: Instance): Reading
		local reading: Reading? = known[instance]
		if reading then return reading end
		Scope.Breathe()
		local fresh: Reading = read(instance)
		known[instance] = fresh
		reads += 1
		return fresh
	end

	local lines: { string } = {}
	local length: number, unlisted: number, isFull = 0, 0, false
	local last: string?, times: number = nil, 1

	-- Whether there was room for it. The first line always has some.
	local function put(line: string, canRepeat: boolean): boolean
		line = string.gsub(line, "\n", "\\n")
		if canRepeat and line == last then
			times += 1
			length += #`{line} x{times}` - #lines[#lines]
			lines[#lines] = `{line} x{times}`
			return true
		end
		if #lines == 0 then
			line = if isWhole then line else cut(line, room)
		elseif not isWhole and (#lines >= MAX_LINES or length + #line + 1 > room) then
			isFull = true
			return false
		end
		last, times = if canRepeat then line else nil, 1
		length += #line + 1
		table.insert(lines, line)
		return true
	end

	local function walk(instance: Instance, level: number, among: Shared?)
		if isFull or (not isWhole and reads >= MAX_READ and not known[instance]) then
			unlisted += 1 + #instance:GetDescendants()
			return
		end
		local children: { Instance } = if level == 0 then instance:GetChildren() else childrenOf(instance)
		local line: string = string.rep(" ", level) .. describe(readingOf(instance), among)
		local count: number = if level >= depth or #children == 0 then #instance:GetDescendants() else 0
		if count > 0 then
			unlisted += count + if put(`{line} +{count} inside`, true) then 0 else 1
			return
		end
		local readings: { Reading } = {}
		for index = 1, math.min(#children, MAX_COMPARED) do
			readings[index] = readingOf(children[index])
		end
		local common: Shared? = shared(readings)
		if not put(if common then line .. common.text else line, #children == 0) then
			unlisted += 1 + #instance:GetDescendants()
			return
		end
		for _, child in children do
			walk(child, level + 1, common)
		end
	end
	for _, root in roots do
		walk(root, 0)
	end
	return table.concat(lines, "\n"), unlisted, isFull
end

-- `root` is an Instance or several, or nothing for the place. Without a depth it goes as deep as is short enough to read.
return function(...: any): string
	local root: any, depth: number? = ...
	-- What FindFirstChild gives when there is no such child, and not a wish for the whole place.
	if root == nil and select("#", ...) > 0 then error("tart.Tree was given nil, not an Instance. Tree() or Tree(game) lists the whole place", 2) end
	local roots: { Instance } = if root == nil or root == game then Query.Services() elseif typeof(root) == "Instance" then { root } else root
	if type(roots) ~= "table" then error(`tart.Tree takes an Instance, or a list of them, not {typeof(root)}`, 2) end
	local text: string, unlisted: number, isCut: boolean
	local known: { [Instance]: Reading } = {}
	if depth then
		text, unlisted = list(roots, depth, math.huge, known)
	else
		local deepest: number = reach(roots)
		repeat
			text, unlisted, isCut = list(roots, deepest, MAX_CHARACTERS, known)
			deepest -= 1
		until not isCut or deepest < 1
	end
	if root == nil or root == game then
		local unknown: { string } = {}
		for _, service in Query.UnknownServices() do
			table.insert(unknown, `{service.ClassName} +{#service:GetDescendants()} inside`)
		end
		if #unknown > 0 then text = `{text}\n-- not read as part of the place: {table.concat(unknown, ", ")}` end
	end
	if unlisted == 0 then return text end
	return `{text}\n-- {unlisted} more not listed: Tree(one of these), or Tree(root, depth) for all down to a depth`
end
