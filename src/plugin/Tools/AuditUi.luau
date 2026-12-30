--!strict

-- Counts the tells of generated-looking UI on a mounted tree, so "it looks generic" is a number
-- that fails a pass before the critique runs: a stroke on every rounded box, one corner radius
-- everywhere, an outline lighter than its fill, flat fills with no depth cue, bold on every label.
-- Strokes, corners, gradients and shadows mostly come from rules as `::` phantoms, which aren't children but which
-- GetStyled reads by their selector.

local Arguments = require(script.Parent.Parent.Exec.Arguments)
local percentile = require(script.Parent.Parent.Lib.Percentile)
local Styled = require(script.Parent.Parent.Capture.Styled)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Style = require(script.Parent.Parent.Lib.Style)
local Path = require(script.Parent.Parent.Path)
local Scope = require(script.Parent.Parent.Exec.Scope)

type Result = Reply.Result

type Surface = {
	instance: GuiObject,
	fill: Color3?,
	isPlate: boolean,
	cornerRadius: UDim?,
	borderStroke: Color3?,
	borderStrokeTransparency: number,
	hasGradient: boolean,
	hasShadow: boolean,
}

type Check = {
	name: string,
	value: number,
	limit: number,
	failed: boolean,
	note: string,
	offenders: { GuiObject },
}

local Tool = {}

Tool.Definition = {
	name = "audit_ui",
	description = "Scores a mounted UI tree for the tells of generated-looking UI and fails the ones over "
		.. "their limit: strokeAndCorner (share of boxes with both a border stroke and a corner), lightRim "
		.. "(border strokes lighter than their fill; the selected state is the only place for one), "
		.. "radiusTiers (one corner radius on every rounded box), flatShare (boxes with no gradient, shadow "
		.. "or painted plate), heavyText (share of labels at Bold or heavier), heavySmallText (bold on the "
		.. "smaller half of the text), fontFamilies, centeredBody (multi-line text centred). Reads styled "
		.. "values, `::` phantoms included. Run after mount_story keep=true, or with "
		.. "context client on a playtest. Limits are defaults; pass the ones refs/spec.md sets.",
	inputSchema = {
		type = "object",
		properties = {
			root = { type = "string", description = "Dotted path to the UI root; what's inside it counts, less what is hidden. Defaults to the mounted story." },
			limits = {
				type = "object",
				description = "Overrides by check name, e.g. {\"flatShare\":0.8}.",
				additionalProperties = { type = "number" },
			},
			context = Arguments.context,
			player = Arguments.player,
		},
	},
	tags = { title = "Audit UI", readOnly = true },
	timeoutMs = 20000,
}

local DEFAULT_LIMITS: { [string]: number } = {
	strokeAndCorner = 0.25;
	lightRim = 1;
	radiusTiers = 1;
	flatShare = 0.6;
	heavyText = 0.5;
	heavySmallText = 0.2;
	fontFamilies = 2;
	centeredBody = 0.3;
}

local DEFAULT_ROOT = "StarterGui.TartStory.Target"
local MIN_SURFACE_PIXELS = 4
local LIGHT_RIM_MARGIN = 0.08 -- luminance a stroke has to clear its fill by to read as a highlight rim
local OFFENDERS_SHOWN = 5

local function luminance(color: Color3): number
	return 0.2126 * color.R + 0.7152 * color.G + 0.0722 * color.B
end

local function styled(instance: Instance, property: string): any
	local ok, value = pcall((instance :: any).GetStyled, instance, property)
	return if ok then value else nil
end

local function isTextObject(instance: GuiObject): boolean
	return instance:IsA("TextLabel") or instance:IsA("TextButton") or instance:IsA("TextBox")
end

local function readSurface(instance: GuiObject, named: { string }): Surface?
	local backgroundTransparency: number = styled(instance, "BackgroundTransparency") or 1
	local image: string = if instance:IsA("ImageLabel") or instance:IsA("ImageButton") then styled(instance, "Image") or "" else ""
	local isPlate: boolean = image ~= ""
	local strokes, corners = Style.Modifiers(instance, "UIStroke", named), Style.Modifiers(instance, "UICorner", named)
	local stroke, corner = strokes[#strokes], corners[#corners]
	local strokeIsTextOutline = stroke ~= nil
		and isTextObject(instance)
		and stroke("ApplyStrokeMode") ~= Enum.ApplyStrokeMode.Border
	local isOutlineOnly = stroke ~= nil and not strokeIsTextOutline -- a see-through box with a border still draws a box
	if backgroundTransparency >= 0.95 and image == "" and not isOutlineOnly then
		return nil
	end

	return {
		instance = instance,
		fill = if backgroundTransparency < 0.95 then styled(instance, "BackgroundColor3") else nil,
		isPlate = isPlate,
		cornerRadius = if corner then corner("CornerRadius") else nil,
		borderStroke = if stroke and not strokeIsTextOutline then stroke("Color") else nil,
		borderStrokeTransparency = if stroke then stroke("Transparency") else 1,
		hasGradient = #Style.Modifiers(instance, "UIGradient", named) > 0,
		hasShadow = #Style.Modifiers(instance, "UIShadow", named) > 0,
	}
end

local function share(count: number, total: number): number
	return if total > 0 then math.round(count / total * 100) / 100 else 0
end

-- What is on screen under `parent`. Whatever is in something hidden is hidden too.
local function collectShown(parent: Instance, shown: { GuiObject })
	for _, child in parent:GetChildren() do
		Scope.Breathe()
		if child:IsA("GuiObject") then
			if styled(child, "Visible") == false then continue end
			table.insert(shown, child)
		elseif child:IsA("LayerCollector") and not child.Enabled then
			continue
		end
		collectShown(child, shown)
	end
end

local function audit(root: Instance, limits: { [string]: number }): ({ Check }, string)
	local surfaces: { Surface } = {}
	local texts: { GuiObject } = {}
	local shown: { GuiObject } = {}
	collectShown(root, shown)
	local named = Style.NamedPhantoms(root)
	for _, guiObject in shown do
		Scope.Breathe()
		if guiObject.AbsoluteSize.X < MIN_SURFACE_PIXELS or guiObject.AbsoluteSize.Y < MIN_SURFACE_PIXELS then
			continue
		end
		local surface = readSurface(guiObject, named)
		if surface then
			table.insert(surfaces, surface)
		end
		if isTextObject(guiObject) and (guiObject :: any).Text ~= "" then
			table.insert(texts, guiObject)
		end
	end

	local boxes: { Surface } = {}
	for _, surface in surfaces do
		if not surface.isPlate then
			table.insert(boxes, surface)
		end
	end

	local strokedAndCornered: { GuiObject } = {}
	local lightRims: { GuiObject } = {}
	local flatBoxes: { GuiObject } = {}
	local radii: { [string]: boolean } = {}
	local radiusCount = 0
	local corneredCount = 0
	for _, box in boxes do
		if box.borderStroke and box.cornerRadius then
			table.insert(strokedAndCornered, box.instance)
		end
		if box.borderStroke and box.fill and box.borderStrokeTransparency < 0.5
			and luminance(box.borderStroke) > luminance(box.fill) + LIGHT_RIM_MARGIN then
			table.insert(lightRims, box.instance)
		end
		if not box.hasGradient and not box.hasShadow then
			table.insert(flatBoxes, box.instance)
		end
		if box.cornerRadius then
			corneredCount += 1
			local radiusKey = tostring(box.cornerRadius)
			if not radii[radiusKey] then
				radii[radiusKey] = true
				radiusCount += 1
			end
		end
	end

	local sizeOf: { [GuiObject]: number } = {}
	local textSizes: { number } = {}
	for _, text in texts do
		local size: number = styled(text, "TextSize") or 14
		sizeOf[text] = size
		table.insert(textSizes, size)
	end
	table.sort(textSizes)
	local medianTextSize = percentile(textSizes, 0.5)

	local heavy: { GuiObject } = {}
	local heavySmall: { GuiObject } = {}
	local smallCount = 0
	local families: { [string]: boolean } = {}
	local familyCount = 0
	local multiLine: { GuiObject } = {}
	local centeredMultiLine: { GuiObject } = {}
	for _, text in texts do
		Scope.Breathe()
		local fontFace: Font? = styled(text, "FontFace")
		local textSize: number = sizeOf[text]
		local isHeavy = fontFace ~= nil and fontFace.Weight.Value >= Enum.FontWeight.Bold.Value
		if isHeavy then
			table.insert(heavy, text)
		end
		if textSize < medianTextSize then
			smallCount += 1
			if isHeavy then
				table.insert(heavySmall, text)
			end
		end
		if fontFace and not families[fontFace.Family] then
			families[fontFace.Family] = true
			familyCount += 1
		end
		if (text :: any).TextBounds.Y > textSize * 1.6 then
			table.insert(multiLine, text)
			if styled(text, "TextXAlignment") == Enum.TextXAlignment.Center then
				table.insert(centeredMultiLine, text)
			end
		end
	end

	local function check(name: string, value: number, note: string, offenders: { GuiObject }, failWhen: ((number, number) -> boolean)?): Check
		local limit = limits[name]
		local failed = if failWhen then failWhen(value, limit) else value > limit
		return { name = name, value = value, limit = limit, failed = failed, note = note, offenders = offenders }
	end

	local checks = {
		check("strokeAndCorner", share(#strokedAndCornered, #boxes), `{#strokedAndCornered} of {#boxes} boxes`, strokedAndCornered),
		check("lightRim", #lightRims, "outlines lighter than their fill", lightRims),
		check("radiusTiers", radiusCount, `one radius on all {corneredCount} rounded boxes`, {}, function(value, limit)
			return corneredCount >= 5 and value <= limit
		end),
		check("flatShare", share(#flatBoxes, #boxes), `{#flatBoxes} of {#boxes} boxes with no gradient or shadow`, flatBoxes),
		check("heavyText", share(#heavy, #texts), `{#heavy} of {#texts} labels`, heavy),
		check("heavySmallText", share(#heavySmall, smallCount), `{#heavySmall} of {smallCount} labels under {medianTextSize}px`, heavySmall),
		check("fontFamilies", familyCount, "distinct families", {}),
		check("centeredBody", share(#centeredMultiLine, #multiLine), `{#centeredMultiLine} of {#multiLine} multi-line labels`, centeredMultiLine),
	}
	return checks, `{#boxes} boxes, {#surfaces - #boxes} painted plates, {#texts} labels`
end

-- Where the offenders are, seen from the root: "Row.Plate x12, Header.Title".
local function nameOffenders(root: Instance, offenders: { GuiObject }): string
	local countOf: { [string]: number } = {}
	local names: { string } = {}
	for _, offender in offenders do
		local parts: { string } = {}
		local node: Instance? = offender
		while node and node ~= root do
			table.insert(parts, 1, node.Name)
			node = node.Parent
		end
		local name = table.concat(parts, ".")
		if not countOf[name] then table.insert(names, name) end
		countOf[name] = (countOf[name] or 0) + 1
	end
	local shown: { string } = {}
	for index = 1, math.min(OFFENDERS_SHOWN, #names) do
		local count = countOf[names[index]]
		table.insert(shown, if count > 1 then `{names[index]} x{count}` else names[index])
	end
	if #names > OFFENDERS_SHOWN then table.insert(shown, `{#names - OFFENDERS_SHOWN} more`) end
	return table.concat(shown, ", ")
end

Tool.Before = Styled.Await

function Tool.Run(arguments: { root: string?, limits: { [string]: number }? }): Result
	local rootPath = arguments.root or DEFAULT_ROOT
	local found, problem = Path.Resolve(rootPath)
	if not found then
		return Reply.Fail(problem :: string)
	end
	local limits = table.clone(DEFAULT_LIMITS)
	local overrides: { [string]: number } = arguments.limits or {}
	for checkName, limit in overrides do
		if limits[checkName] == nil then
			return Reply.Fail(`unknown check "{checkName}"`)
		end
		limits[checkName] = limit
	end

	local checks, counted = audit(found :: Instance, limits)
	local failures: { string } = {}
	local passes: { string } = {}
	for _, result in checks do
		if not result.failed then
			table.insert(passes, `{result.name} {result.value}/{result.limit}`)
			continue
		end
		local where = if #result.offenders > 0 then `: {nameOffenders(found :: Instance, result.offenders)}` else ""
		table.insert(failures, `FAIL {result.name} {result.value} (limit {result.limit}) -- {result.note}{where}`)
	end
	local lines = { `{#failures} of {#checks} checks failed in {rootPath}: {counted}` }
	table.move(failures, 1, #failures, 2, lines)
	if #passes > 0 then table.insert(lines, `passed (value/limit): {table.concat(passes, ", ")}`) end
	return Reply.Text(table.concat(lines, "\n"))
end

return Tool
