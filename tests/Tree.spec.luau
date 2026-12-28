--!strict

local Roblox: any = require("@lune/roblox")
local loadPlugin = require("./loadPlugin")
-- For the box and the pivot of a Model, which it gives Lune.
require("./player")

local Instance = Roblox.Instance

local Spec = {}

-- What Studio's reflection says of a class, and what was set on an instance, as neither is in Lune.
local PROPERTIES = {
	Part = { { Name = "Anchored" }, { Name = "Position" }, { Name = "Color" }, { Name = "shape" }, { Name = "TopSurface" }, { Name = "Elasticity", Display = { DeprecationMessage = "gone" } }, { Name = "Mass" }, { Name = "Velocity" } },
	Decal = { { Name = "Texture" }, { Name = "ColorMap" }, { Name = "Name" } },
	ImageButton = { { Name = "HoverImage" }, { Name = "Image" }, { Name = "BackgroundColor" }, { Name = "BackgroundColor3" } },
	BrickColorValue = { { Name = "Value" } },
	Model = { { Name = "PrimaryPart" } },
	StringValue = { { Name = "Value" } },
	NumberValue = { { Name = "Value" } },
	MeshPart = { { Name = "Anchored", Permits = { Write = 0 } }, { Name = "Color" }, { Name = "MeshId", Permits = {} }, { Name = "CurrentPhysicalProperties", Permits = {} } },
	Frame = { { Name = "Size" } },
}
local modified: { [any]: { [string]: boolean } } = {}
Roblox.implementMethod("Instance", "IsPropertyModified", function(self: any, name: string): boolean
	if name == "Mass" then error("can't be read") end
	return modified[self] ~= nil and modified[self][name] == true
end)
Roblox.implementMethod("ReflectionService", "GetPropertiesOfClass", function(_: any, class: string): any return PROPERTIES[class] or {} end)

local breaths = 0

local function load(place: any): (...any) -> string
	local globals = { game = place, typeof = Roblox.typeof or typeof }
	return loadPlugin("Lib/Tree", { modules = { Query = loadPlugin("Lib/Query", { globals = globals }), Scope = { Breathe = function() breaths += 1 end } }, globals = globals })
end

local function make(class: string, name: string, parent: any, properties: { [string]: any }?): any
	local instance: any = Instance.new(class)
	instance.Name = name
	modified[instance] = {}
	for key, value in properties or {} do
		instance[key] = value
		modified[instance][key] = true
	end
	instance.Parent = parent
	return instance
end

local function expect(actual: string, expected: string)
	assert(actual == expected, `expected:\n{expected}\ngot:\n{actual}`)
end

Spec["Tree says of each instance what it is, where it is and what was set on it, each thing once"] = function()
	local place: any = Instance.new("DataModel")
	local harbor = make("Folder", "Harbor", place:GetService("Workspace"))
	local dock = make("Part", "Dock", harbor, { CFrame = Roblox.CFrame.new(1, 2.5, 0), Size = Roblox.Vector3.new(4, 1, 0.1), Anchored = true, Color = Roblox.Color3.new(1, 0, 0) })
	dock:SetAttribute("Price", 5)
	dock:AddTag("Solid")
	make("Decal", "Decal", dock, { Texture = "rbxassetid://5" })
	make("ModuleScript", "Tides", harbor).Source = "local a = 1\nreturn a\n"
	for _ = 1, 3 do
		make("Folder", "Empty", harbor)
	end
	local Tree = load(place)
	local text = Tree(harbor)
	expect(text, "Harbor (Folder)\n Dock (Part) at 1,2.5,0 size 4,1,0.1 Anchored=true Color=#FF0000 @Price=5 #Solid\n  Decal Texture=\"rbxassetid://5\"\n Tides (ModuleScript) 2 lines\n Empty (Folder) x3")
	assert(string.find(Tree(), `Workspace\n Harbor`, 1, true), "the place isn't what it lists without a root")
	expect(Tree({ dock, harbor.Tides }), `{string.gsub(string.split(text, "\n")[2], "^ ", "")}\n Decal Texture="rbxassetid://5"\nTides (ModuleScript) 2 lines`)
	assert(not pcall(Tree, "Harbor"), "a path isn't an Instance")
end

Spec["Tree says once what most children share, and of each only what differs"] = function()
	local place: any = Instance.new("DataModel")
	local crates = make("Folder", "Crates", place:GetService("Workspace"))
	for index = 1, 4 do
		local crate = make("Part", `Crate{index}`, crates, { CFrame = Roblox.CFrame.new(index, 0, 0), Size = Roblox.Vector3.new(4, 4, if index == 3 then 9 else 4), Anchored = index ~= 4 or nil })
		if index ~= 2 then crate:SetAttribute("Price", 5) end
		crate:SetAttribute("Row", 1)
	end
	make("Folder", "Lids", crates)
	expect(
		load(place)(crates),
		"Crates (Folder), each a Part with size 4,4,4 Anchored=true @Row=1 unless it says otherwise:\n Crate1 at 1,0,0 @Price=5\n Crate2 at 2,0,0\n Crate3 at 3,0,0 size 4,4,9 @Price=5\n Crate4 at 4,0,0 @Price=5 Anchored=false\n Lids (Folder) no @Row"
	)
end

Spec["Tree leaves out only what another property says, and keeps a long text whole characters"] = function()
	local place: any = Instance.new("DataModel")
	local folder = make("Folder", "Values", place:GetService("Workspace"))
	make("Decal", "Decal", folder, { Texture = "rbxassetid://5", ColorMap = "rbxassetid://5" })
	make("ImageButton", "Buy", folder, { Image = "rbxassetid://6", HoverImage = "rbxassetid://6", BackgroundColor3 = Roblox.Color3.new(1, 1, 1) })
	make("BrickColorValue", "Team", folder, { Value = Roblox.BrickColor.new("Bright red") })
	make("StringValue", "Motto", folder, { Value = `{string.rep("a", 79)}éa` })
	local lines = string.split(load(place)(folder), "\n")
	expect(lines[2], " Decal Texture=\"rbxassetid://5\"")
	assert(string.find(lines[3], "BackgroundColor3=#FFFFFF HoverImage=\"rbxassetid://6\" Image=\"rbxassetid://6\"", 1, true), lines[3])
	expect(lines[4], " Team (BrickColorValue) Value=Bright red")
	expect(lines[5], ` Motto (StringValue) Value="{string.rep("a", 79)}…(+3)"`)
end

Spec["Tree says which of several has no size, how a model is turned, and where a part is that another names"] = function()
	local place: any = Instance.new("DataModel")
	local yard = make("Folder", "Yard", place:GetService("Workspace"))
	for index = 1, 3 do
		local cart = make("Model", `Cart{index}`, yard)
		cart.PrimaryPart = make("Part", "Bed", cart, { CFrame = Roblox.CFrame.new(index, 0, 0) * Roblox.CFrame.Angles(0, if index == 2 then math.rad(90) else 0, 0), Size = Roblox.Vector3.new(4, 4, 4) })
	end
	make("Model", "Empty", yard)
	expect(load(place)(yard, 1), "Yard (Folder), each a Model with size 4,4,4 unless it says otherwise:\n Cart1 at 1,0,0 +1 inside\n Cart2 at 2,0,0 rot 0,90,0 +1 inside\n Cart3 at 3,0,0 +1 inside\n Empty no size\n-- 3 more not listed: Tree(one of these), or Tree(root, depth) for all down to a depth")

	local engine = make("Model", "Engine", place:GetService("Workspace"))
	local core = make("Part", "Core", engine)
	engine.PrimaryPart = core
	modified[engine].PrimaryPart = true
	assert(string.find(load(place)(engine), "PrimaryPart=Core\n", 1, true), load(place)(engine))
end

Spec["Tree reads only so many of a crowd, lets frames through, and counts the rest"] = function()
	local place: any = Instance.new("DataModel")
	local field = make("Folder", "Field", place:GetService("Workspace"))
	for _ = 1, 2500 do
		make("Folder", "Grass", field)
	end
	breaths = 0
	local lines = string.split(load(place)(field), "\n")
	assert(#lines == 3 and lines[2] == " Grass x1999", lines[2])
	assert(string.find(lines[3], "^%-%- 501 more not listed"), lines[3])
	assert(breaths == 2000, tostring(breaths))
	expect(load(place)(field, 1), "Field (Folder), each a Folder:\n Grass x2500")
end

Spec["Tree doesn't list Roblox's own windows in a player's screen"] = function()
	local place: any = Instance.new("DataModel")
	local screen = make("PlayerGui", "PlayerGui", place)
	make("Frame", "Bar", make("ScreenGui", "Chat", screen))
	make("Folder", "Bar", make("Folder", "Shop", screen))
	expect(load(place)(screen, 5), "PlayerGui\n Chat (ScreenGui) +1 inside\n Shop (Folder)\n  Bar (Folder)\n-- 1 more not listed: Tree(one of these), or Tree(root, depth) for all down to a depth")
end

Spec["Tree goes as deep as is short enough to read, and says how much it left out"] = function()
	local place: any = Instance.new("DataModel")
	local city = make("Folder", "City", place:GetService("Workspace"))
	for house = 1, 30 do
		local folder = make("Folder", `House{house}`, city)
		for room = 1, 10 do
			make("Folder", `Room{room}`, folder)
		end
	end
	local Tree = load(place)
	local lines = string.split(Tree(city), "\n")
	assert(#lines == 32 and lines[1] == "City (Folder), each a Folder:" and lines[2] == " House1 +10 inside", lines[2])
	assert(string.find(lines[32], "^%-%- 300 more not listed"), lines[32])
	assert(#string.split(Tree(city, 2), "\n") == 331, "a depth that was asked for is given")

	local crowd = make("Folder", "Crowd", place:GetService("Workspace"))
	for index = 1, 2000 do
		make("Folder", `Person{index}`, crowd)
	end
	local text = Tree(crowd)
	assert(#string.split(text, "\n") == 201, `{#string.split(text, "\n")} lines`)
	assert(string.find(text, "1801 more not listed", 1, true), string.sub(text, -100))
	assert(#string.split(Tree(crowd, 1), "\n") == 2001, "a depth that was asked for is given")
	assert(#string.split(Tree(crowd:GetChildren()), "\n") == 201, "a list has no limit")
end

Spec["Tree keeps to its characters, whatever takes them"] = function()
	local place: any = Instance.new("DataModel")
	local shelf = make("Folder", "Shelf", place:GetService("Workspace"))
	for index = 1, 3 do
		local book = make("Folder", `Book{index}\nof 3`, shelf)
		for page = 1, 60 * index do
			book:SetAttribute(`Book{index}Page{page}`, string.rep("é", 60))
		end
	end
	local Tree = load(place)
	local text = Tree(shelf)
	local lines = string.split(text, "\n")
	assert(#text < 9_300 and #lines == 3 , `{#text} characters, {#lines} lines`)
	assert(string.find(lines[2], "^ Book1\\nof 3 @Book1Page1=") and string.find(lines[3], "^%-%- 2 more not listed"), string.sub(lines[2], 1, 40))
	local alone = Tree(shelf:GetChildren()[3])
	assert(#alone < 9_100 and utf8.len(alone) and string.find(alone, "…%(%+%d+%)$"), `{#alone} characters`)
end

Spec["Tree says of each what it lacks or has otherwise, also past those it compared and of another class"] = function()
	local place: any = Instance.new("DataModel")
	local wall = make("Folder", "Wall", place:GetService("Workspace"))
	for index = 1, 400 do
		local brick = make("Part", "Brick", wall, { Anchored = true, Size = Roblox.Vector3.one, CFrame = Roblox.CFrame.new() })
		if index ~= 350 then
			brick:AddTag("Live")
			brick:SetAttribute("Price", 5)
		end
	end
	make("MeshPart", "Vase", wall, { MeshId = "rbxassetid://7", CurrentPhysicalProperties = Roblox.PhysicalProperties.new(1, 1, 1), Size = Roblox.Vector3.one, CFrame = Roblox.CFrame.new() }):SetAttribute("Price", 5)
	-- A child by the name of the property is not its value.
	make("Folder", "Anchored", make("Folder", "Box", wall))
	expect(
		load(place)(wall, 1),
		"Wall (Folder), each a Part with size 1,1,1 Anchored=true @Price=5 #Live unless it says otherwise:\n Brick at 0,0,0 x349\n Brick at 0,0,0 no #Live no @Price\n Brick at 0,0,0 x50\n Vase (MeshPart) at 0,0,0 size 1,1,1 MeshId=\"rbxassetid://7\" @Price=5 no #Live Anchored=false\n Box (Folder) no #Live no @Price +1 inside\n-- 1 more not listed: Tree(one of these), or Tree(root, depth) for all down to a depth"
	)
end

Spec["Tree gives a size that was set in pixels beside siblings that share a worked out one"] = function()
	local place: any = Instance.new("DataModel")
	local bar = make("Folder", "Bar", place:GetService("Workspace"))
	for index = 1, 4 do
		local slot = make("Frame", `Slot{index}`, bar, { Size = if index == 4 then Roblox.UDim2.fromOffset(50, 20) else Roblox.UDim2.fromScale(0.5, 1) })
		slot.AbsoluteSize, slot.AbsolutePosition = Roblox.Vector2.new(if index == 4 then 50 else 100, 20), Roblox.Vector2.zero
	end
	expect(load(place)(bar), "Bar (Folder), each a Frame with size 100,20 px Size={0.5,0},{1,0} unless it says otherwise:\n Slot1 at 0,0\n Slot2 at 0,0\n Slot3 at 0,0\n Slot4 at 0,0 Size={0,50},{0,20} size 50,20 px")
end

Spec["Tree writes a number so that it is right"] = function()
	local place: any = Instance.new("DataModel")
	local Tree = load(place)
	for text, value in { ["0.0004"] = 0.0004, ["0.1"] = 0.10000000149011612, ["12345678901"] = 12345678901, ["1234567.891"] = 1234567.891, ["-7"] = -7, ["1e+300"] = 1e300, inf = math.huge, nan = 0 / 0, ["0"] = -0 } do
		expect(Tree(make("NumberValue", "Rate", nil, { Value = value })), `Rate (NumberValue) Value={text}`)
	end
end

Spec["Tree rounds where a thing is and how big, and not what was set"] = function()
	local place: any = Instance.new("DataModel")
	-- Lune keeps a Vector3 coarsely once it is set, and this one whole.
	local small: any = Roblox.Vector3.new(2 ^ -11, 0, 1234.5)
	local part = make("Part", "Dust", nil, { CFrame = Roblox.CFrame.new(small), Size = Roblox.Vector3.new(1.00004, 1, 1), Velocity = small })
	part:SetAttribute("Flat", Roblox.Vector2.new(-0.0004, 2))
	part:SetAttribute("Frame", Roblox.CFrame.new(small))
	part:SetAttribute("Side", Roblox.UDim.new(0.0004, 3))
	part:SetAttribute("Sides", Roblox.UDim2.new(0.0004, 3, 0.3333, -4))
	expect(load(place)(part), "Dust (Part) at 0,0,1234.5 size 1,1,1 Velocity=0.000488281,0,1234.5 @Flat=-0.0004,2 @Frame=0,0,1234.5 rot 0,0,0 @Side={0.0004,3} @Sides={0.0004,3},{0.3333,-4}")
end

Spec["Tree raises an error for nil, which is not the whole place"] = function()
	local Tree = load(Instance.new("DataModel"))
	for _, arguments in { { n = 1 }, { n = 2, [2] = 3 } } :: { any } do
		local ok, problem = pcall(Tree, table.unpack(arguments, 1, arguments.n))
		assert(not ok and string.find(problem, "given nil", 1, true), problem)
	end
	assert(pcall(Tree), "nothing at all is the whole place")
end

Spec["Tree says when a script's lines can't be read, and where a model's pivot is"] = function()
	local place: any = Instance.new("DataModel")
	local tool = make("Model", "Tool", place:GetService("Workspace"))
	make("Part", "Blade", tool, { CFrame = Roblox.CFrame.new(1, 5, 0), Size = Roblox.Vector3.one })
	tool.PrimaryPart = make("Part", "Grip", tool, { CFrame = Roblox.CFrame.new(1, 0, 0), Size = Roblox.Vector3.one })
	expect(string.split(load(place)(tool), "\n")[1], "Tool (Model) at 1,5,0 pivot 1,0,0 size 1,1,1")
	tool.PrimaryPart.CFrame = Roblox.CFrame.new(1, 5.0001, 0)
	expect(string.split(load(place)(tool), "\n")[1], "Tool (Model) at 1,5,0 size 1,1,1")

	local closed = loadPlugin("Lib/Tree", {
		modules = { Query = { LinesOf = function() error("no readable source") end }, Scope = { Breathe = function() end } },
		globals = { game = place, typeof = Roblox.typeof or typeof },
	})
	expect(closed(make("ModuleScript", "Vault", place:GetService("Workspace"))), "Vault (ModuleScript) lines unreadable")
end

return Spec
