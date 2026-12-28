--!strict

local serde = require("@lune/serde")
local task = require("@lune/task")
local roblox: any = require("@lune/roblox")
local PanelWindow = require("./sim/PanelWindow")
local loadPlugin = require("./loadPlugin")
local Reply = require("../src/plugin/Exec/Reply")

local Spec: { [string]: () -> () } = {}

local RED = roblox.Color3.new(1, 0, 0)

-- Canvas over an EditableImage that takes every call, as large as asked, and Studio's upload answering `uploads`.
local function load(uploads: (() -> (any, any))?): any
	local services: any = {
		AssetService = {
			CreateEditableImage = function(_: any, options: any): any
				return setmetatable({ Size = options.Size, ReadPixelsBuffer = function(): buffer return buffer.create(4) end }, { __index = function(): any
					return function() end
				end })
			end,
			CreateAssetAsync = uploads,
		},
		EncodingService = { Base64Encode = function(): buffer return buffer.fromstring("AAAA") end },
	}
	return loadPlugin("Lib/Canvas", { globals = {
		Enum = {
			AntiAliasing = {}, AssetType = {}, ImageCombineType = {}, CreateAssetResult = { Success = "Success" },
		},
		Vector2 = roblox.Vector2,
		game = { GetService = function(_: any, name: string): any return services[name] end },
	} })
end

local function drawn(Canvas: any, side: number): any
	return assert(Canvas.new(side, side)):Clear(RED):Rect(1, 2, 3, 4, RED, 0.5):Circle(5, 6, 7, RED):Line(0, 0, 9, 9, RED, 3)
end

Spec["tart.Render sends what was drawn, with the pixels unless there are too many, and says where it went"] = function()
	local posted: any = nil
	local window = PanelWindow.open({ settings = { token = "secret" }, hears = function(message, reply)
		if message.method == "post/process" then posted = message.params end
		if message.id then reply({ id = message.id, result = { ok = true, outcome = "wrote card.png" } }) end
	end })
	task.wait(0.5)
	local modules: any = { Bridge = window.load("Bridge"), Drawn = {}, Host = { UserId = function(): number return 7 end }, Libs = {}, Path = {}, Pictures = {}, Play = {}, Runner = {}, Steps = {}, Query = {}, Tree = {}, Reply = Reply }
	for _, name in { "Scene", "ScriptEdit", "Bench", "Equiv", "Exploit", "Lint", "Load", "Profile", "Remotes", "Style", "Serialize", "GameVm" } do
		modules[name] = {}
	end
	modules.Canvas = load(function() error("not allowed") end)
	modules.Inject, modules.Input = {}, {}
	local Env = loadPlugin("Env", { modules = modules })

	local ok, said = Env.Render(drawn(modules.Canvas, 16), "card")
	assert(ok and said == "wrote card.png", said)
	assert(posted.kind == "png" and posted.name == "card" and posted.width == 16 and posted.pixels == "AAAA", serde.encode("json", posted))
	-- The words that server/src/image.ts draws by.
	assert(serde.encode("json", posted.ops[2]) == serde.encode("json", { kind = "rect", x = 1, y = 2, w = 3, h = 4, color = { 1, 0, 0 }, alpha = 0.5 }))
	assert(posted.ops[1].kind == "clear" and posted.ops[3].kind == "circle" and posted.ops[3].r == 7 and posted.ops[4].kind == "line" and posted.ops[4].thickness == 3)

	Env.Render(drawn(modules.Canvas, 600), "big", { upload = true })
	assert(posted.pixels == nil and #posted.ops == 4)
	assert(posted.upload and posted.userId == 7, "Studio couldn't upload it and the server wasn't asked to")
	ok, said = Env.Render("card")
	assert(not ok and string.find(said, "Render wants a Canvas", 1, true), said)
end

Spec["a canvas that can't be made or uploaded says why, and an uploaded one keeps its id"] = function()
	local canvas, problem = load().new(2000, 10)
	assert(not canvas and string.find(problem, "1 to 1024", 1, true), problem)
	local id: number?, refused: string? = drawn(load(function(): (any, any) return "Success", 42 end), 8):Upload("card")
	assert(id == 42 and not refused)
	id, refused = drawn(load(function(): (any, any) return "Moderated", nil end), 8):Upload("card")
	assert(not id and string.find(refused :: string, "Moderated", 1, true))
end

return Spec
