--!strict

-- Draws a GUI tree as a picture. Studio has no screenshot a plugin can take, so the Tart server draws it from a flat list
-- this makes by walking the GuiObjects in render order and reading every visual property through GetStyled.
--
-- It is a layout check, not a render: boxes and their rotation are exact, strokes, gradients and corners nearly; text is a
-- bitmap font; EditableImage pixels are real, asset images are real when this server uploaded them
-- (~/.tart/images/assets.json) and a placeholder otherwise, and a ViewportFrame is a box naming what's inside it.

local Arguments = require(script.Parent.Parent.Exec.Arguments)
local Canvas = require(script.Parent.Parent.Lib.Canvas)
local Styled = require(script.Parent.Parent.Capture.Styled)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Style = require(script.Parent.Parent.Lib.Style)
local Path = require(script.Parent.Parent.Path)

local MAX_NODES = 4000
-- Pixels for an ImageLabel backed by an EditableImage are shipped when it's this small or less;
-- bigger ones (a wall of previews) get the placeholder so the payload stays sane.
local MAX_IMAGE_SIDE = 128
local DEFAULT_MAX_SIDE = 1024

type Result = Reply.Result

type Rect = { x: number, y: number, w: number, h: number }

local Tool = {}

Tool.Definition = {
	name = "screenshot_ui",
	description = "Draws a ScreenGui (or any GuiObject) as a PNG so you can look at the layout "
		.. "instead of reading AbsolutePosition numbers. Reads styled values, so StyleSheet rules "
		.. "show. Boxes and rotation are exact, strokes, gradients and corners nearly; text is a bitmap "
		.. "font (check overflow with TextFits, not by eye); EditableImage icons and assets that "
		.. "upload_image published are real pixels, other asset images a tinted placeholder, "
		.. "ViewportFrames a box naming their contents. "
		.. "context plugin draws StarterGui as Studio lays it out; context client draws the "
		.. "player's live PlayerGui.",
	inputSchema = {
		type = "object",
		properties = {
			root = {
				type = "string",
				description = "Dotted path to a ScreenGui, GuiObject, or a container of ScreenGuis. "
					.. "Defaults to StarterGui in the edit session and the local PlayerGui in a client.",
			},
			context = Arguments.context,
			player = Arguments.player,
			scale = {
				type = "number",
				description = "Output pixels per screen pixel, 0.1 to 1. Defaults to whatever fits the longer side into 1024.",
				minimum = 0.1,
				maximum = 1,
			},
			name = {
				type = "string",
				description = "File name, letters digits underscore hyphen. Defaults to a timestamp.",
			},
		},
	},
	tags = { title = "Screenshot UI", readOnly = true },
	timeoutMs = 60000,
}

local function styled(instance: Instance, name: string): any
	local ok, value = pcall(function()
		return (instance :: any):GetStyled(name)
	end)
	if ok then
		return value
	end
	return (instance :: any)[name]
end

local function guisIn(parent: Instance): { GuiObject }
	local guis: { GuiObject } = {}
	for _, child in parent:GetChildren() do
		if child:IsA("GuiObject") then table.insert(guis, child) end
	end
	return guis
end

-- Siblings of one ZIndex keep their order.
local function inZOrder(guis: { GuiObject }): { GuiObject }
	local zOf: { [GuiObject]: number }, place: { [GuiObject]: number } = {}, {}
	for index, gui in guis do
		zOf[gui], place[gui] = styled(gui, "ZIndex"), index
	end
	local sorted = table.clone(guis)
	table.sort(sorted, function(a, b)
		if zOf[a] ~= zOf[b] then return zOf[a] < zOf[b] end
		return place[a] < place[b]
	end)
	return sorted
end

local function rgb(color: Color3): { number }
	return { color.R, color.G, color.B }
end

local function intersect(a: Rect?, b: Rect): Rect
	if not a then
		return b
	end
	local x1, y1 = math.max(a.x, b.x), math.max(a.y, b.y)
	local x2, y2 = math.min(a.x + a.w, b.x + b.w), math.min(a.y + a.h, b.y + b.h)
	return { x = x1, y = y1, w = math.max(x2 - x1, 0), h = math.max(y2 - y1, 0) }
end

local ALIGN_X = { [Enum.TextXAlignment.Left] = 0, [Enum.TextXAlignment.Center] = 0.5, [Enum.TextXAlignment.Right] = 1 }
local ALIGN_Y = { [Enum.TextYAlignment.Top] = 0, [Enum.TextYAlignment.Center] = 0.5, [Enum.TextYAlignment.Bottom] = 1 }

-- One EditableImage's pixels are read once however many labels show it.
local pixelCache: { [EditableImage]: { px: string, pw: number, ph: number }? } = {}

local function imagePixels(image: EditableImage): { px: string, pw: number, ph: number }?
	local cached = pixelCache[image]
	if cached ~= nil then
		return cached
	end
	local size = image.Size
	local result = nil
	if size.X <= MAX_IMAGE_SIDE and size.Y <= MAX_IMAGE_SIDE then
		local pixels = Canvas.Base64Pixels(image)
		if pixels then result = { px = pixels, pw = size.X, ph = size.Y } end
	end
	pixelCache[image] = result
	return result
end

type Walk = { nodes: { any }, origin: Vector2, count: number, skipped: number, global: boolean, named: { string } }

local function describe(state: Walk, gui: GuiObject, clip: Rect?)
	local pos = gui.AbsolutePosition - state.origin
	local size = gui.AbsoluteSize
	local node: { [string]: any } = {
		k = "rect",
		x = pos.X,
		y = pos.Y,
		w = size.X,
		h = size.Y,
		rot = gui.AbsoluteRotation,
		bg = rgb(styled(gui, "BackgroundColor3")),
		a = 1 - styled(gui, "BackgroundTransparency"),
		clip = clip,
		z = styled(gui, "ZIndex"),
	}

	for _, read in Style.Modifiers(gui, "UIStroke", state.named) do
		if read("ApplyStrokeMode") ~= Enum.ApplyStrokeMode.Border then continue end
		node.stroke = { color = rgb(read("Color")), a = 1 - read("Transparency"), t = read("Thickness") }
	end
	for _, read in Style.Modifiers(gui, "UICorner", state.named) do
		local radius: UDim = read("CornerRadius")
		node.corner = radius.Offset + radius.Scale * math.min(size.X, size.Y)
	end
	for _, read in Style.Modifiers(gui, "UIGradient", state.named) do
		local colors, alphas = {}, {}
		for _, key in (read("Color") :: ColorSequence).Keypoints do
			table.insert(colors, { key.Time, key.Value.R, key.Value.G, key.Value.B })
		end
		for _, key in (read("Transparency") :: NumberSequence).Keypoints do
			table.insert(alphas, { key.Time, key.Value })
		end
		node.grad = { rot = read("Rotation"), colors = colors, alphas = alphas }
	end

	if gui:IsA("TextLabel") or gui:IsA("TextButton") or gui:IsA("TextBox") then
		node.k = "text"
		local text: string = styled(gui, "Text")
		if gui:IsA("TextBox") and text == "" then
			text = styled(gui, "PlaceholderText")
		end
		local textSize: number = if styled(gui, "TextScaled")
			then math.min(gui.TextBounds.Y, size.Y)
			else styled(gui, "TextSize")
		node.text = {
			s = text,
			size = textSize,
			color = rgb(styled(gui, "TextColor3")),
			a = 1 - styled(gui, "TextTransparency"),
			ax = ALIGN_X[styled(gui, "TextXAlignment")] or 0.5,
			ay = ALIGN_Y[styled(gui, "TextYAlignment")] or 0.5,
			wrap = styled(gui, "TextWrapped") == true,
		}
	elseif gui:IsA("ImageLabel") or gui:IsA("ImageButton") then
		node.k = "image"
		local image: { [string]: any } = {
			color = rgb(styled(gui, "ImageColor3")),
			a = 1 - styled(gui, "ImageTransparency"),
		}
		local content: Content = styled(gui, "ImageContent")
		local object = if content.SourceType == Enum.ContentSourceType.Object then content.Object else nil
		if object and object:IsA("EditableImage") then
			local pixels = imagePixels(object)
			if pixels then
				image.px, image.pw, image.ph = pixels.px, pixels.pw, pixels.ph
			end
		else
			local uri: string = if content.SourceType == Enum.ContentSourceType.Uri
				then content.Uri
				else styled(gui, "Image")
			local id = string.match(uri, "^rbxassetid://(%d+)$") or string.match(uri, "[?&]id=(%d+)")
			if id then
				-- The server draws real pixels when it uploaded this id itself (assets.json).
				image.asset = tonumber(id)
			elseif uri == "" then
				image.a = 0
			end
		end
		local scaleType = styled(gui, "ScaleType")
		if scaleType == Enum.ScaleType.Fit then
			image.fit = true
		end
		if scaleType == Enum.ScaleType.Tile then
			local tile: UDim2 = styled(gui, "TileSize")
			image.tile = { w = tile.X.Offset + tile.X.Scale * size.X, h = tile.Y.Offset + tile.Y.Scale * size.Y }
		end
		node.image = image
	elseif gui:IsA("ViewportFrame") then
		node.k = "viewport"
		local parts = 0
		for _, d in gui:GetDescendants() do
			if d:IsA("BasePart") then
				parts += 1
			end
		end
		node.label = if parts > 0 then `VIEWPORT: {parts} PARTS` else "VIEWPORT: EMPTY"
	end

	return node
end

local function walk(state: Walk, gui: GuiObject, clip: Rect?, order: { any })
	if state.count >= MAX_NODES then
		state.skipped += 1
		return
	end
	if not styled(gui, "Visible") then
		return
	end
	state.count += 1
	local node = describe(state, gui, clip)
	table.insert(order, node)

	local childClip = clip
	if styled(gui, "ClipsDescendants") then
		childClip = intersect(clip, { x = node.x, y = node.y, w = node.w, h = node.h })
	end

	local children = guisIn(gui)
	for _, child in if state.global then children else inZOrder(children) do
		walk(state, child, childClip, order)
	end
end

-- ScreenGuis in a container draw by DisplayOrder, then by the order they were added.
local function screenGuisUnder(container: Instance): { ScreenGui }
	local guis = {}
	local place: { [ScreenGui]: number } = {}
	for index, child in container:GetChildren() do
		if child:IsA("ScreenGui") and child.Enabled then
			table.insert(guis, child)
			place[child] = index
		end
	end
	table.sort(guis, function(a, b)
		if a.DisplayOrder ~= b.DisplayOrder then return a.DisplayOrder < b.DisplayOrder end
		return place[a] < place[b]
	end)
	return guis
end

Tool.Before = Styled.Await

function Tool.Run(arguments: { root: string?, scale: number?, name: string? }): (Result, { [string]: any }?)
	local root: Instance
	if type(arguments.root) == "string" and arguments.root ~= "" then
		local found, problem = Path.Resolve(arguments.root)
		if not found then
			return Reply.Fail(problem :: string)
		end
		root = found
	else
		local player = game:GetService("Players").LocalPlayer
		local playerGui = if player then player:FindFirstChild("PlayerGui") else nil
		root = playerGui or game:GetService("StarterGui")
	end

	-- Every list of GuiObjects to draw, each with the ScreenGui whose ZIndexBehavior governs it.
	local layers: { { guis: { GuiObject }, global: boolean } } = {}
	local reference: GuiBase2d? = nil
	if root:IsA("GuiObject") then
		local screen = root:FindFirstAncestorWhichIsA("ScreenGui")
		local global = screen ~= nil and screen.ZIndexBehavior == Enum.ZIndexBehavior.Global
		table.insert(layers, { guis = { root }, global = global })
		reference = root
	elseif root:IsA("ScreenGui") then
		table.insert(layers, { guis = guisIn(root), global = root.ZIndexBehavior == Enum.ZIndexBehavior.Global })
		reference = root
	else
		for _, screen in screenGuisUnder(root) do
			table.insert(layers, { guis = guisIn(screen), global = screen.ZIndexBehavior == Enum.ZIndexBehavior.Global })
			reference = reference or screen
		end
	end
	if not reference then
		return Reply.Fail(`{root:GetFullName()} has no ScreenGui or GuiObject to draw`)
	end

	local origin = reference.AbsolutePosition
	local size = reference.AbsoluteSize
	if size.X < 1 or size.Y < 1 then
		return Reply.Fail(`{reference:GetFullName()} has no size yet -- nothing is laid out`)
	end

	local scale = arguments.scale or math.min(1, DEFAULT_MAX_SIDE / math.max(size.X, size.Y))
	local described = `{root:GetFullName()}, {math.round(size.X)}x{math.round(size.Y)} at {string.format("%.2f", scale)}x`
	local job: { [string]: any } = { name = arguments.name, width = size.X, height = size.Y, scale = scale }

	table.clear(pixelCache)
	local state: Walk = { nodes = {}, origin = origin, count = 0, skipped = 0, global = false, named = Style.NamedPhantoms(root) }
	for _, layer in layers do
		state.global = layer.global
		local order = {}
		for _, gui in inZOrder(layer.guis) do
			walk(state, gui, nil, order)
		end
		if layer.global then
			-- Global: every descendant sorts by ZIndex alone, ties keep tree order.
			for index, node in order do
				node.i = index
			end
			table.sort(order, function(a, b)
				if a.z ~= b.z then
					return a.z < b.z
				end
				return a.i < b.i
			end)
		end
		for _, node in order do
			node.z, node.i = nil, nil
			table.insert(state.nodes, node)
		end
	end
	table.clear(pixelCache)

	job.nodes = state.nodes
	local note = if state.skipped > 0 then `, stopped after {MAX_NODES} elements` else ""
	return Reply.Text(`{state.count} element(s) under {described}{note}`), job
end

return Tool
