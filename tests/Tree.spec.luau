--!strict

local Roblox: any = require("@lune/roblox")
local loadPlugin = require("./loadPlugin")

local Instance = Roblox.Instance

local Spec = {}

-- What Studio's reflection says of a class, and what was set on an instance, as neither is in Lune.
local PROPERTIES = {
	Part = { { Name = "Anchored" }, { Name = "Position" }, { Name = "Color" }, { Name = "shape" }, { Name = "TopSurface" }, { Name = "Elasticity", Display = { DeprecationMessage = "gone" } }, { Name = "Mass" } },
	Decal = { { Name = "Texture" }, { Name = "ColorMap" }, { Name = "Name" } },
	ImageButton = { { Name = "HoverImage" }, { Name = "Image" }, { Name = "BackgroundColor" }, { Name = "BackgroundColor3" } },
	BrickColorValue = { { Name = "Value" } },
	Model = { { Name = "PrimaryPart" } },
	StringValue = { { Name = "Value" } },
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
		"Crates (Folder), each a Part with size 4,4,4 Anchored=true @Row=1 unless it says otherwise:\n Crate1 at 1,0,0 @Price=5\n Crate2 at 2,0,0\n Crate3 at 3,0,0 size 4,4,9 @Price=5\n Crate4 at 4,0,0 @Price=5 Anchored=false\n Lids (Folder)"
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
	local listed = #string.split(text, "\n") - 2
	assert(#text < 10_000 and listed > 200, `{#text} characters`)
	assert(string.find(text, `{2000 - listed} more not listed`, 1, true), string.sub(text, -100))
end

return Spec
