--!strict

local roblox: any = require("@lune/roblox")
local loadPlugin = require("./loadPlugin")

local Spec: { [string]: () -> () } = {}

local function make(name: string, parent: any, class: string?): any
	local folder = roblox.Instance.new(class or "Folder")
	folder.Name = name
	folder.Parent = parent
	return folder
end

local function resolver(): (any, any)
	local place: any = roblox.Instance.new("DataModel")
	local game: any = setmetatable({
		GetService = function(_: any, name: string): any return place:GetService(name) end,
		FindFirstChild = function(_: any, name: string): any return place:FindFirstChild(name) end,
		GetFullName = function(): string return "game" end,
	}, { __index = {} })
	return loadPlugin("Path", { globals = { game = game } }), place:GetService("ReplicatedStorage")
end

Spec["every full name resolves to its instance, dots in names included"] = function()
	local Path, storage = resolver()
	local card = make("Card", storage)
	make("Dr", storage)
	for _, instance in { card, make("Card.story", card), make("v1.2", make("Card.old", storage)), make("Deep", make("a.b.c", storage)), make("Dr.", storage), make("Loading...", storage), make("In", make("..", storage)) } do
		for _, path in { instance:GetFullName(), `game.{instance:GetFullName()}` } do
			local found, why = Path.Resolve(path)
			assert(found == instance, `{path}: {why}`)
		end
	end
	assert(Path.Resolve("") and Path.Resolve("").GetFullName() == "game", "a tool's empty root is the whole place")
	assert(Path.Resolve("workspace") and Path.Resolve("workspace").ClassName == "Workspace", "workspace is a global in Luau, so people write it")
end

Spec["a stray dot in a path is passed over, unless a name ends in it"] = function()
	local Path, storage = resolver()
	local workspace = storage.Parent:GetService("Workspace")
	local house = make("House", workspace)
	local brain = make("Brain", house, "Script")
	for path, instance in { ["Workspace."] = workspace, ["Workspace.House."] = house, [".Workspace.House"] = house, ["Workspace..House"] = house, ["House..Brain."] = brain } :: any do
		assert(Path.Resolve(path) == instance, path)
		assert(Path.ResolveScript(path) == instance, path)
	end
	assert(Path.Resolve("game.").GetFullName() == "game")
	local dotted = make("Brain.", house, "Script")
	assert(Path.Resolve("House.Brain.") == dotted and Path.ResolveScript("House.Brain.") == dotted, "the name as it is written comes first")
	local _, why = Path.Resolve("Workspace.Hut.")
	assert(string.find(why, `"Hut" isn't under Workspace`, 1, true), why)
end

Spec["a path may leave out Workspace, and one that names nothing there says how far that got"] = function()
	local Path, storage = resolver()
	local door = make("Door.v2", make("House", storage.Parent:GetService("Workspace")))
	for _, path in { "House.Door.v2", "game.House.Door.v2", "workspace.House.Door.v2" } do
		assert(Path.Resolve(path) == door, path)
	end
	local _, why = Path.Resolve("House.Dor")
	assert(string.find(why, `"Dor" isn't under Workspace.House`, 1, true), why)
end

Spec["the names of an instance lead back to it, dots in them or not"] = function()
	local place: any = roblox.Instance.new("DataModel")
	local story = make("Card.story", make("a.b", place:GetService("ReplicatedStorage")))
	local names = loadPlugin("Path", { globals = { game = place } }).Names(story)
	assert(table.concat(names, "/") == "ReplicatedStorage/a.b/Card.story", table.concat(names, "/"))
end

Spec["a path that names nothing says how far it got"] = function()
	local Path, storage = resolver()
	make("Shelf", make("Card", storage))
	local found, why = Path.Resolve("ReplicatedStorage.Card.Shelf.Top.Left")
	assert(found == nil and string.find(why, `"Top" isn't under ReplicatedStorage.Card.Shelf`, 1, true), why)
end

Spec["a path that several scripts share names none of them for a change, and still the first for a read"] = function()
	local Path, storage = resolver()
	local workspace = storage.Parent:GetService("Workspace")
	local brain = make("Brain", make("Zombie", workspace), "Script")
	make("Brain", brain.Parent)
	assert(Path.ResolveScript("Zombie.Brain") == brain, "a folder of that name isn't a script")
	make("Brain", make("Zombie", workspace), "Script")
	make("Zombie.Brain", workspace, "Script")
	for _, path in { "Workspace.Zombie.Brain", "Zombie.Brain" } do
		local found, why = Path.ResolveScript(path)
		assert(found == nil and string.find(why, "3 scripts have the path Workspace.Zombie.Brain, so nothing was changed", 1, true), why)
		assert(Path.Resolve(path) == brain)
	end

	local card = make("Card", storage)
	assert(Path.ResolveScript("ReplicatedStorage.Card") == card, "what isn't a script is for the caller to refuse")
	local _, why = Path.ResolveScript("ReplicatedStorage.Cart")
	assert(string.find(why, "no instance at", 1, true), why)
end

return Spec
