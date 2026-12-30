--!strict

-- Answers "why does this rule do nothing" in one call. The engine has no API that says which rules matched an
-- instance, so this lays out what decides it: the instance's class, name and tags, the direct value next to the
-- styled one, and the rules whose selector fits.

local CollectionService = game:GetService("CollectionService")

local Arguments = require(script.Parent.Parent.Exec.Arguments)
local Styled = require(script.Parent.Parent.Capture.Styled)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Serialize = require(script.Parent.Parent.Exec.Serialize)
local Path = require(script.Parent.Parent.Path)
local Style = require(script.Parent.Parent.Lib.Style)

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "inspect_style",
	description = "Explains what StyleSheet rules did to one instance. For each property: its value, whether that "
		.. "comes from the instance, a rule or the class default, and the rules in the linked sheets that "
		.. "set it and whose selector fits the instance's class, tags and name ([priority] selector = value; "
		.. "ancestors and states aren't checked). Rules that don't fit are counted, and listed when "
		.. "properties names one. Also lists SelectorErrors and the instance's tags, since `.Name` is a tag and `#Name` is the "
		.. "instance name. A direct value that isn't the class default beats every rule; a rule whose "
		.. "stored value is the class default may not reach a playtest client. Run it with context "
		.. "client to see what the player actually gets.",
	inputSchema = {
		type = "object",
		properties = {
			root = { type = "string", description = "Dotted path to the GuiObject to inspect." },
			properties = {
				type = "array",
				items = { type = "string" },
				description = "Property names to explain. Defaults to the common visual ones.",
			},
			context = Arguments.context,
			player = Arguments.player,
		},
		required = { "root" },
	},
	tags = { title = "Inspect Style", readOnly = true },
	timeoutMs = 15000,
}

local DEFAULT_PROPERTIES: { string } = {
	"BackgroundColor3", "BackgroundTransparency", "TextColor3", "TextSize", "TextXAlignment",
	"FontFace", "ImageColor3", "ImageTransparency", "Size", "Position", "Visible",
}

local function show(value: any): string
	local kind = typeof(value)
	if kind == "Color3" then
		local c = value :: Color3
		return `rgb({math.round(c.R * 255)}, {math.round(c.G * 255)}, {math.round(c.B * 255)})`
	elseif kind == "Font" then
		local font = value :: Font
		local family = string.match(font.Family, "([^/]+)%.json$") or font.Family
		local weight = if font.Weight == Enum.FontWeight.Regular then "" else ` {font.Weight.Name}`
		return `{family}{weight}{if font.Style == Enum.FontStyle.Italic then " Italic" else ""}`
	end
	return Serialize.Render(value)
end

Tool.Before = Styled.Await

function Tool.Run(arguments: { root: string, properties: { string }? }): Result
	local found, problem = Path.Resolve(arguments.root)
	if not found then
		return Reply.Fail(problem :: string)
	end
	local instance = found :: Instance
	local asked: { string }? = if arguments.properties and #arguments.properties > 0 then arguments.properties else nil

	-- Nil for a class only the engine makes, whose defaults can't be read.
	local _, blank: any = pcall(Instance.new, instance.ClassName)
	local defaults: any = if typeof(blank) == "Instance" then blank else nil

	local sheets = Style.Sheets(instance)
	local rules = Style.Rules(sheets)
	local tags = CollectionService:GetTags(instance)
	local lines = {
		`{instance:GetFullName()} ({instance.ClassName}), {if #tags > 0 then `tags: {table.concat(tags, ", ")}` else "no tags"}, {#rules} rule(s) in {#sheets} sheet(s)`,
	}
	local broken: { [StyleRule]: boolean } = {}
	for _, selected in rules do
		local rule = selected.rule
		if rule.SelectorError == "" or broken[rule] then continue end
		broken[rule] = true
		table.insert(lines, `SELECTOR ERROR in {rule.Selector}: {rule.SelectorError}`)
	end

	local isFit: { [Style.Selected]: boolean } = {}
	for _, selected in rules do
		isFit[selected] = Style.Fits(selected.compound, instance)
	end

	local untouched: { string } = {}
	for _, name in asked or DEFAULT_PROPERTIES do
		local onInstance, direct = pcall(function()
			return (instance :: any)[name]
		end)
		local default: any = if onInstance and defaults then defaults[name] else nil
		local fits: { string } = {}
		local misses: { string } = {}
		local phantoms: { string } = {}
		for index = #rules, 1, -1 do
			local selected = rules[index]
			local value = selected.rule:GetProperty(name)
			if value == nil or onInstance and selected.phantom then continue end
			if not isFit[selected] then
				table.insert(misses, selected.selector)
				continue
			end
			if selected.phantom and not table.find(phantoms, selected.phantom) then table.insert(phantoms, selected.phantom) end
			local resolved = Style.Resolve(value, selected.sheet)
			local meaning = if value == resolved then show(value) else `{value} ({if resolved == nil then "NO SUCH TOKEN" else show(resolved)})`
			local risk = if defaults and resolved == default and onInstance then " (class default: may not reach a client)" else ""
			-- Without the sheet, a [0] listed over a [9] looks like a mistake.
			local from = if selected.sheet == sheets[1] then "" else `, in {selected.sheet.Name}`
			table.insert(fits, `  [{selected.rule.Priority}] {selected.selector} = {meaning}{risk}{from}`)
		end

		if not onInstance then
			if not asked then continue end
			if #fits == 0 then table.insert(lines, `{name}: not a property of {instance.ClassName}, and no phantom that fits sets it`) end
			for _, phantom in phantoms do
				local isThere, value = pcall((instance :: any).GetStyled, instance, name, `::{phantom}`)
				table.insert(lines, `{name} {if isThere then show(value) else "not in effect"}, on ::{phantom}`)
			end
		else
			local okStyled, styled = pcall(function()
				return (instance :: any):GetStyled(name)
			end)
			local origin: string
			if okStyled and styled ~= direct then
				origin = "from a rule"
			elseif not defaults then
				origin = "set on the instance, or the class default"
			elseif direct ~= default then
				origin = `set on the instance, which beats every rule; class default {show(default)}`
			elseif #fits == 0 and #misses == 0 then
				table.insert(untouched, if asked then `{name} {show(direct)}` else name)
				continue
			else
				origin = "class default"
			end
			table.insert(lines, `{name} {show(if okStyled then styled else direct)}, {origin}{if okStyled then "" else " (GetStyled failed)"}`)
		end
		table.move(fits, 1, #fits, #lines + 1, lines)
		if #misses > 0 then
			table.insert(lines, `  {#misses} rule(s) that don't fit{if asked and #asked == 1 then `: {table.concat(misses, " | ")}` else ""}`)
		end
	end
	if #untouched > 0 then
		table.insert(lines, `class default and in no rule: {table.concat(untouched, ", ")}`)
	end
	if defaults then
		defaults:Destroy()
	end
	return Reply.Text(table.concat(lines, "\n"))
end

return Tool
