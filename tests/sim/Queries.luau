--!strict

-- For test-studio-sim.mjs: runs the Luau the server writes for each query it's given on a small place, and prints what they return.

local luau = require("@lune/luau")
local process = require("@lune/process")
local roblox: any = require("@lune/roblox")
local serde = require("@lune/serde")
local loadPlugin = require("../loadPlugin")

local place: any = roblox.Instance.new("DataModel")
local function make(className: string, name: string, parent: any): any
	local made: any = roblox.Instance.new(className)
	made.Name = name
	made.Parent = parent
	return made
end
local map = make("Folder", "Map", place:GetService("Workspace"))
make("Part", "Floor", map)
local glow = make("PointLight", "Glow", make("Part", "Lamp", map))
glow:AddTag("Lit")
glow:SetAttribute("Watts", 9)
make("Sky", "Sky", place:GetService("Lighting"))
make("Part", "StudiosOwn", place:GetService("CoreGui"))

local engine: { [string]: any } = { game = place, typeof = roblox.typeof or typeof }
local Query = loadPlugin("Lib/Query", { globals = engine })
local tart = { Find = Query.Find, Rows = Query.Rows, Resolve = loadPlugin("Path", { globals = engine }).Resolve }
local answers: { [string]: any } = {}
for name, code in serde.decode("json", process.args[1]) do
	answers[name] = luau.load(code, { environment = { tart = tart, game = place } } :: any)()
end
print(serde.encode("json", answers))
