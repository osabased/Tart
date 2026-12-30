--!strict

local roblox: any = require("@lune/roblox")
local loadPlugin = require("./loadPlugin")

local LuauScan = loadPlugin("Lib/LuauScan", { modules = { LuauLexer = require("./lexer") } })
local Lint = loadPlugin("Lib/Lint", { modules = { LuauScan = LuauScan } })

local PLACE = {
	ResolveRoot = function(): any return {} end,
	Describe = function(): string return "the place" end,
}

local Spec: { [string]: () -> () } = {}

local function found(source: string): string
	local lines: { string } = {}
	for _, finding in assert(Lint.Script(source)) do
		table.insert(lines, `{finding.line} {finding.severity} {finding.context}: {finding.detail}`)
	end
	return table.concat(lines, "\n")
end

local function expect(source: string, expected: string)
	local got: string = found(source)
	assert(got == expected, `expected:\n{expected}\ngot:\n{got}`)
end

Spec["a handler is hot however it is written"] = function()
	local body = "local a = part:Clone()"
	expect(`RunService.Heartbeat:Connect(function() {body} end)`, "1 high Heartbeat: Clone()")
	expect(`RunService:BindToRenderStep("x", 1, function() {body} end)`, "1 high BindToRenderStep: Clone()")
	expect(`local function step() {body} end\nRunService.Heartbeat:Connect(step)`, "1 high Heartbeat > step: Clone()")
	expect(`local step = function() {body} end\nRunService:BindToRenderStep("x", 1, step)`, "1 high BindToRenderStep > step: Clone()")
	expect(`function M:Step() {body} end\nfunction M:Init() RunService.Heartbeat:Connect(function() self:Step() end) end`, "1 high Heartbeat > self.Step: Clone()")
	expect(`p:GetPropertyChangedSignal("Size"):Connect(function() {body} end)`, "1 high GetPropertyChangedSignal: Clone()")
end

Spec["what a hot function calls is hot, through any number of calls and round in circles"] = function()
	expect(
		"local function c() x:Clone() end\nlocal function b() c() a() end\nlocal function a() b() end\nR.PreRender:Connect(a)",
		"1 high PreRender > a > b > c: Clone()"
	)
end

Spec["what runs once, or could be either of two functions, isn't hot"] = function()
	expect("R.Heartbeat:Once(function() x:Clone() end)", "")
	expect("local function a() x:Clone() end\nR.Heartbeat:Once(a)", "")
	expect("local function a() x:Clone() end\nlocal function a() end\nR.Heartbeat:Connect(a)", "")
	expect("local function a() x:Clone() end\nR.Heartbeat:Connect(function() b.a() end)", "")
end

Spec["one string is one finding, and backticks build one too"] = function()
	expect("R.Heartbeat:Connect(function() l.Text = a .. b .. c end)", "1 medium Heartbeat: builds a string")
	expect("R.Heartbeat:Connect(function() l.Text = `{a} of {b}` end)", "1 medium Heartbeat: builds a string")
end

Spec["what a function does again on each call is a mild finding, and the same at the top of a script is none"] = function()
	local body = "local a = require(x) local b = p:GetDescendants() local c = game.Workspace.Map.Lobby"
	expect(`local function f() {body} end`, "1 low function: require() in a function (hoist it)\n1 low function: GetDescendants()\n1 low function: 3-step path (cache it)")
	expect(body, "")
end

local function reply(sources: { [string]: string }, arguments: any): string
	local scripts: { any } = {}
	for name, source in sources do
		table.insert(scripts, { Source = source, GetFullName = function(): string return name end })
	end
	return loadPlugin("Tools/LintHotpaths", {
		modules = { Lint = Lint, Path = PLACE, Query = { Scripts = function(): (any, number) return scripts, 0 end } },
		globals = { game = roblox.Instance.new("DataModel") },
	}).Run(arguments).content[1].text
end

Spec["lint_hotpaths accounts for every finding, and cuts the mildest first"] = function()
	local sources = {
		["A.Mild"] = string.rep("while true do wait() end\n", 6),
		["A.Hot"] = "R.Heartbeat:Connect(function()\nx:Clone()\nx:Clone()\nend)",
	}
	local text = reply(sources, { maxResults = 3 })
	assert(string.find(text, "14 finding(s) at medium or worse in 2 of 2 script(s) under the place, heaviest first", 1, true), text)
	assert(string.find(text, "A.Hot\n  high, Heartbeat: Clone() 2,3", 1, true), text)
	assert(string.find(text, "-- 11 more, none worse than medium", 1, true), text)
	text = reply(sources, {})
	assert(string.find(text, "wait() (use task.wait) 1,2,3,4,5,6", 1, true), text)
end

Spec["a second look lints only the scripts that changed"] = function()
	local linted = 0
	local counted = table.clone(Lint)
	function counted.Script(source: string): any
		linted += 1
		return Lint.Script(source)
	end
	local text = "wait()"
	local scripts = {}
	for _, name in { "A", "B" } do
		table.insert(scripts, { GetFullName = function(): string return name end })
	end
	local tool = loadPlugin("Tools/LintHotpaths", {
		modules = { Lint = counted, Path = PLACE, Query = { Scripts = function(): (any, number)
			scripts[1].Source, scripts[2].Source = "spawn(f)", text
			return scripts, 0
		end } },
		globals = { game = roblox.Instance.new("DataModel") },
	})
	local first = tool.Run({}).content[1].text
	assert(tool.Run({}).content[1].text == first and linted == 2, tostring(linted))
	text = "delay(1, f)"
	assert(string.find(tool.Run({}).content[1].text, "delay()", 1, true) and linted == 3)
	tool.Run({ minSeverity = "low" })
	assert(linted == 3, "a milder look read them again")
end

return Spec
