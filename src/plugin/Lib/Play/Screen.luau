--!strict

-- What the player sees, as text: a picture costs an agent about a thousand tokens and can't be searched, and most of what
-- one step changes is words. Leaves out whatever a person couldn't read.

local GuiService = game:GetService("GuiService")
local Players = game:GetService("Players")
local UserInputService = game:GetService("UserInputService")

local Aim: any = require(script.Parent.Parent.Aim)
local Drawn = require(script.Parent.Parent.Parent.Exec.Drawn)
local Prompts = require(script.Parent.Prompts)
local Serialize = require(script.Parent.Parent.Parent.Exec.Serialize)
local Thing = require(script.Parent.Thing)

local MOST_CHARACTERS = 1500
local MOST_IN_WORLD = 12
local MOST_GONE = 5
local LONGEST = 120
local LONGEST_GONE = 40
local SEEN_THROUGH = 0.9
-- A background this solid hides what is under it. An image may have holes, so it never counts.
local SOLID = 0.1
-- Less of a text than this shows too little to read it.
local LEAST_SHOWN = 0.3
local SMALLEST_TEXT = 5 -- pixels high
local SAME_PLACE = 6 -- pixels, for a text drawn twice as its own shadow
local ROW = 12

local Screen = {}

type Item = { gui: any, text: string, at: Vector2, layer: number, isButton: boolean }

local lastSeen: { [any]: string } = {}
local hasLooked = false

local function short(text: string, most: number): string
	local clean = string.gsub(string.gsub(text, "%s+", " "), "^ *(.-) *$", "%1")
	return if #clean <= most then clean else `{Serialize.Clip(clean, most - 1)}…`
end

local function wordsOf(gui: any): string
	if not (gui:IsA("TextLabel") or gui:IsA("TextButton") or gui:IsA("TextBox")) then return "" end
	if Aim.Styled(gui, "TextTransparency") >= SEEN_THROUGH then return "" end
	local text: string = gui.ContentText
	if gui:IsA("TextBox") and gui.Text == "" then return if gui.PlaceholderText ~= "" then `type here: {gui.PlaceholderText}` else "type here" end
	return text
end

local function isShown(gui: any): boolean
	if gui:IsA("GuiObject") and Aim.Styled(gui, "Visible") == false then return false end
	return not (gui:IsA("CanvasGroup") and Aim.Styled(gui, "GroupTransparency") >= SEEN_THROUGH)
end

local function isPressable(gui: any): boolean
	return Aim.Styled(gui, "Active") == true and gui.GuiState ~= Enum.GuiState.NonInteractable
end

-- All that it and what is in it say, as one text.
local function saidIn(gui: any, separator: string, isLegible: ((at: any) -> boolean)?): string
	local said: { string } = {}
	local function visit(at: any)
		if not isShown(at) then return end
		local text = short(wordsOf(at), LONGEST)
		if text ~= "" and not table.find(said, text) and (not isLegible or isLegible(at)) then table.insert(said, text) end
		for _, child in at:GetChildren() do
			if child:IsA("GuiObject") then visit(child) end
		end
	end
	visit(gui)
	return table.concat(said, separator)
end

local function looksLikeOne(gui: any): boolean
	if gui:IsA("ImageButton") and gui.Image ~= "" and gui.ImageTransparency < SEEN_THROUGH then return true end
	for _, child in gui:GetChildren() do
		if child:IsA("ImageLabel") and isShown(child) and child.Image ~= "" and child.ImageTransparency < SEEN_THROUGH then return true end
	end
	return gui.BackgroundTransparency < SEEN_THROUGH and gui.Name ~= gui.ClassName
end

-- Where the middle of what shows of it is, if enough of it does.
local function shownAt(gui: any, clip: any): Vector2?
	local size = gui.AbsoluteSize
	if size.X < 1 or size.Y < 1 then return nil end
	local middle, area = Aim.MiddleOf(Aim.Overlap(Aim.BoxOf(gui), clip))
	return if area < size.X * size.Y * LEAST_SHOWN and area < 4000 then nil else middle
end

-- Whether something solid lies over it there.
local function isCovered(gui: any, middle: Vector2, playerGui: any): boolean
	for _, over in playerGui:GetGuiObjectsAtPosition(math.floor(middle.X), math.floor(middle.Y)) do
		if over == gui then break end
		if over:IsDescendantOf(gui) or gui:IsDescendantOf(over) then continue end
		if Aim.Styled(over, "BackgroundTransparency") <= SOLID then return true end
	end
	return false
end

local function onScreen(): { Item }
	local playerGui: any = Players.LocalPlayer:FindFirstChildOfClass("PlayerGui")
	local items: { Item } = {}
	local screen = Aim.BoxOfRect(GuiService:GetInsetArea(Enum.ScreenInsets.None))
	local function visit(gui: any, clip: any, layer: number)
		if not isShown(gui) then return end
		if gui:IsA("GuiObject") then
			local isButton = gui:IsA("GuiButton")
			local at = if isButton or gui:IsA("TextLabel") or gui:IsA("TextBox") then shownAt(gui, clip) else nil
			if at then
				local text = if isButton then saidIn(gui, " ") else short(wordsOf(gui), LONGEST)
				if isButton and text == "" and looksLikeOne(gui) then text = `#{gui.Name}` end
				if text ~= "" and not isCovered(gui, at, playerGui) then
					table.insert(items, { gui = gui, text = text, at = at, layer = layer, isButton = isButton and isPressable(gui) })
				end
			end
			if isButton then return end
		end
		if Aim.Clips(gui) then
			clip = Aim.Overlap(clip, Aim.BoxOf(gui))
			if #clip < 3 then return end
		end
		for _, child in gui:GetChildren() do
			if child:IsA("GuiObject") or child:IsA("Folder") then visit(child, clip, layer) end
		end
	end
	for _, layer: any in playerGui:QueryDescendants("ScreenGui") do
		-- The default prompts are listed apart, with their keys.
		if layer.Enabled and layer.Name ~= "ProximityPrompts" then visit(layer, screen, layer.DisplayOrder) end
	end

	table.sort(items, function(a: Item, b: Item): boolean
		if a.layer ~= b.layer then return a.layer > b.layer end
		local rowA, rowB = a.at.Y // ROW, b.at.Y // ROW
		if rowA ~= rowB then return rowA < rowB end
		return a.at.X < b.at.X
	end)
	local kept: { Item } = {}
	for _, item in items do
		local isTwice = false
		for _, other in kept do
			if other.text == item.text and (other.at - item.at).Magnitude < SAME_PLACE then
				isTwice = true
				break
			end
		end
		if not isTwice then table.insert(kept, item) end
	end
	return kept
end

type Sign = { gui: any, text: string, at: Vector3, away: number }

-- What a text of the world is written on, and where.
local function placeOf(gui: any): (any, Vector3?)
	local on = gui.Adornee or gui.Parent
	if not on or not on:IsDescendantOf(workspace) then return nil, nil end
	if on:IsA("Attachment") then return on, on.WorldPosition end
	if on:IsA("Model") then return on, on:GetPivot().Position end
	return on, if on:IsA("BasePart") then on.Position else nil
end

-- Pixels on screen for each stud, as far away as `point` is.
local function pixelsPerStud(point: Vector3): number
	local camera: any = workspace.CurrentCamera
	local depth = math.max((point - camera.CFrame.Position):Dot(camera.CFrame.LookVector), 0.1)
	return camera.ViewportSize.Y / (2 * math.tan(math.rad(camera.FieldOfView) / 2)) / depth
end

local function signOf(gui: any): Sign?
	if not gui.Enabled then return nil end
	local on, at = placeOf(gui)
	if not on or not at then return nil end
	local camera: any = workspace.CurrentCamera
	local eye: Vector3 = camera.CFrame.Position
	local scale = 1
	if gui:IsA("SurfaceGui") then
		if not on:IsA("BasePart") then return nil end
		local normal = on.CFrame:VectorToWorldSpace(Vector3.fromNormalId(gui.Face))
		at += normal * (Vector3.fromNormalId(gui.Face):Abs():Dot(on.Size) / 2 + 0.05)
		if normal:Dot(eye - at) <= 0 then return nil end
		local isSide = gui.Face == Enum.NormalId.Left or gui.Face == Enum.NormalId.Right
		scale = (if isSide then on.Size.Z else on.Size.X) / math.max(gui.AbsoluteSize.X, 1) * pixelsPerStud(at)
	else
		at += gui.StudsOffsetWorldSpace + gui.ExtentsOffsetWorldSpace * (if on:IsA("BasePart") then on.Size / 2 else Vector3.zero)
	end
	local away = (at - eye).Magnitude
	if gui.MaxDistance > 0 and away > gui.MaxDistance then return nil end
	local _, isInView = camera:WorldToViewportPoint(at)
	if not isInView then return nil end
	local text = saidIn(gui, " / ", function(label: any): boolean
		local lines = math.max(1, math.floor(label.TextBounds.Y / math.max(label.TextSize, 1) + 0.5))
		return label.TextBounds.Y / (if label.TextScaled then 1 else lines) * scale >= SMALLEST_TEXT
	end)
	if text == "" or not gui.AlwaysOnTop and Thing.Between(eye, at, Thing.Of(on), true) then return nil end
	return { gui = gui, text = text, at = at, away = away }
end

local function inWorld(): { Sign }
	local playerGui: any = Players.LocalPlayer:FindFirstChildOfClass("PlayerGui")
	local signs: { Sign } = {}
	for _, root in { workspace :: any, playerGui } do
		for _, gui: any in root:QueryDescendants("BillboardGui, SurfaceGui") do
			if gui.Parent and gui.Parent.Name == "ProximityPrompts" then continue end
			local sign = signOf(gui)
			if sign then table.insert(signs, sign) end
		end
	end
	table.sort(signs, function(a: Sign, b: Sign): boolean return a.away < b.away end)
	return signs
end

-- What a person would click for `words`: the button that says just that or has that name, or else the TextBox, or else a
-- button that says more. A box takes all of its words, so that one which only mentions a button isn't taken for it.
function Screen.Button(words: string): Instance
	if not string.find(words, "%S") then error("no words to find a button by", 0) end
	local wanted = string.lower(words)
	local exact: { any }, partly: { any }, boxes: { any }, all: { string } = {}, {}, {}, {}
	for _, item in onScreen() do
		if item.gui:IsA("TextBox") and isPressable(item.gui) and item.gui.TextEditable then
			for _, said in { item.text, item.gui.ContentText, item.gui.PlaceholderText, item.gui.Name } do
				if said == "" or string.lower(short(said, #said)) ~= string.lower(short(words, #words)) then continue end
				table.insert(boxes, item.gui)
				break
			end
			table.insert(all, item.text)
		end
		if not item.isButton then continue end
		local said = string.lower(item.text)
		if said == wanted or string.lower(item.gui.Name) == wanted then
			table.insert(exact, item.gui)
		elseif string.find(said, wanted, 1, true) then
			table.insert(partly, item.gui)
		end
		table.insert(all, `[{item.text}]`)
	end
	local found = if #exact > 0 then exact elseif #boxes > 0 then boxes else partly
	if #found == 1 then return found[1] end
	if #found == 0 then
		error(`no button on screen says "{words}". There {if #all == 0 then "is none" else `are {short(table.concat(all, " "), 400)}`}`, 0)
	end
	local paths: { string } = {}
	for index = 1, math.min(#found, 6) do
		table.insert(paths, Aim.NameOf(found[index]))
	end
	return error(`{#found} {if found == boxes then "boxes" else "buttons"} say "{words}": {table.concat(paths, ", ")}. Pass the one you mean`, 0)
end

local function where(at: Vector3): string
	return string.format("(%.0f, %.0f, %.0f)", at.X, at.Y, at.Z)
end

local function you(isButtonUp: boolean): string
	local character: any = Players.LocalPlayer.Character
	local root = Thing.Root()
	local humanoid = character and character:FindFirstChildOfClass("Humanoid")
	local look: Vector3 = (workspace.CurrentCamera :: any).CFrame.LookVector
	local said = if root then `you {where(root.Position)}` else "no character"
	-- Adding 0 keeps it from writing -0.
	local function tenth(value: number): number return math.round(value * 10) / 10 + 0 end
	said ..= `, looking {tenth(look.X)}, {tenth(look.Y)}, {tenth(look.Z)}`
	if humanoid and humanoid.Health < humanoid.MaxHealth then said ..= `, health {math.ceil(humanoid.Health)}/{math.ceil(humanoid.MaxHealth)}` end
	if isButtonUp and UserInputService.MouseBehavior == Enum.MouseBehavior.LockCenter then said ..= ", mouse locked, so no button can be clicked" end
	return said
end

-- What the player sees now. `+` marks what wasn't there, or said something else, the last time this was asked.
function Screen.Text(most: number?): string
	if not Drawn.Frames(1) then error(`tart.Screen: {Drawn.FROZEN}`, 0) end
	local limit = most or MOST_CHARACTERS
	local seen: { [any]: string } = {}
	local spent, left = 0, 0
	local prompts: { any }, labels: { any }, signs: { any } = {}, {}, {}
	for _, prompt: any in Prompts.Shown() do
		local ok, thing = pcall(Thing.Of, prompt)
		if not ok then continue end
		local key = prompt.KeyboardKeyCode.Name
		local text = `{if prompt.HoldDuration > 0 then `hold {key} {math.round(prompt.HoldDuration * 10) / 10}s` else key} "{Thing.Words(prompt)}"`
		table.insert(prompts, { key = prompt, text = text, shown = `{text} {where(thing.point())}` })
	end
	local isButtonUp = false
	for _, item in onScreen() do
		isButtonUp = isButtonUp or item.isButton
		table.insert(labels, { key = item.gui, text = item.text, shown = if item.isButton then `[{item.text}]` else item.text })
	end
	for index, sign in inWorld() do
		if index > MOST_IN_WORLD then
			left += 1
			continue
		end
		table.insert(signs, { key = sign.gui, text = sign.text, shown = `{sign.text} {where(sign.at)}` })
	end

	local lines: { string } = { you(isButtonUp) }
	local function line(first: string, entries: { { key: any, text: string, shown: string } })
		local said: { string } = {}
		for _, entry in entries do
			seen[entry.key] = entry.text
			local text = (if hasLooked and lastSeen[entry.key] ~= entry.text then "+" else "") .. entry.shown
			if spent + #text > limit then
				left += 1
				continue
			end
			spent += #text + 3
			table.insert(said, text)
		end
		if #said > 0 then table.insert(lines, first .. table.concat(said, " | ")) end
	end
	-- Prompts first: they are few, and what one plays by.
	line("prompts: ", prompts)
	line("screen: ", labels)
	line("world: ", signs)
	if #lines == 1 then table.insert(lines, "no text on screen") end
	local gone: { string } = {}
	for key, text in lastSeen do
		if seen[key] == nil and not table.find(gone, short(text, LONGEST_GONE)) then table.insert(gone, short(text, LONGEST_GONE)) end
	end
	if #gone > 0 then
		table.sort(gone)
		local more = if #gone > MOST_GONE then ` and {#gone - MOST_GONE} more` else ""
		table.insert(lines, `gone: {table.concat(gone, " | ", 1, math.min(#gone, MOST_GONE))}{more}`)
	end
	if left > 0 then table.insert(lines, `{left} more left out: tart.Screen({limit * 3}) has room for them`) end
	lastSeen, hasLooked = seen, true
	return table.concat(lines, "\n")
end

return Screen
