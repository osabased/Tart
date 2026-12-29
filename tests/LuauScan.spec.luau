--!strict

local fs = require("@lune/fs")

local loadPlugin = require("./loadPlugin")

local LuauScan = loadPlugin("Lib/LuauScan", { modules = { LuauLexer = require("./lexer") } })

local Spec = {}

local function openBlocks(source: string): string?
	local scan, why = LuauScan.Scan(source)
	if not scan then return why end
	for _, block in scan.blocks do
		if not block.close then return `the {block.kind} on line {scan.tokens[block.open].line} never closes` end
	end
	return nil
end

Spec["blocks close where they should around if expressions, types and strings with code in them"] = function()
	local cases = {
		"local a = `it's {if b then \"x\" else `{if c then 1 else 2}`} \"`",
		"local a = if b then if c then 1 else 2 elseif d then if e then 3 else 4 else if f then 5 else 6",
		"local a = if b then function() if c then d() end end else nil",
		"local a: string?\nif b then c() end",
		"local a: Map<string, Set<number>>\nif b then c() end",
		"local a = ...\nif a then b() end",
		"a();\nif (if b then c else d) then e() else f() end",
	}
	for _, case in cases do
		local source = `local function outer(...)\n{case}\nend\nlast()`
		local problem = openBlocks(source)
		assert(not problem, `{problem} in: {case}`)
		local scan = LuauScan.Scan(source)
		assert(scan.blockOf[#scan.tokens] == nil, `the function ends in the wrong place in: {case}`)
		assert(scan.tokens[scan.blocks[1].close].line == select(2, string.gsub(source, "\n", "")), `the function ends early in: {case}`)
	end
end

Spec["code that can't be read says why"] = function()
	local scan, why = LuauScan.Scan("local a = \"never ends")
	assert(scan == nil and why == "the string on line 1 never ends", tostring(why))
end

Spec["every script of the plugin reads to the end"] = function()
	local count = 0
	local function visit(folder: string)
		for _, name in fs.readDir(folder) do
			local path = `{folder}/{name}`
			if fs.isDir(path) then
				visit(path)
			elseif string.match(name, "%.luau$") then
				local problem = openBlocks(fs.readFile(path))
				assert(not problem, `{path}: {problem}`)
				count += 1
			end
		end
	end
	visit("src/plugin")
	assert(count > 50, `only {count} scripts were found`)
end

return Spec
