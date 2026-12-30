--!strict
--!optimize 2

-- Compiles a chunk of Luau in whichever VM this module was required from.
--
-- `loadstring` isn't involved and doesn't need to be: a plugin can write a ModuleScript's Source in
-- whatever DataModel it's loaded into, and require does the rest. That works in the edit DataModel
-- and in a playtest alike, with LoadStringEnabled off.
--
-- Fresh every call is the whole trick: `require` caches by instance, so reusing one would hand
-- back the first run's result forever no matter what the source says now.

local Host = require(script.Parent.Host)
local Scope = require(script.Parent.Scope)

local Inject = {
	-- What code sees as `tart`. Env sets it, because Env requires what requires this module.
	Names = {} :: { [string]: any },
}

local counter = 0

-- The server marks code it read from a file, so errors name that file. Line 1 is still line 1.
local FILE_MARK = "^%-%-%[%[@([^%]\n]+)%]%]"

local INJECTION_DENIED = "Studio won't let Tart create scripts, so run_luau can't work. Open the "
	.. "Plugins ribbon, click Plugin Management, and allow script injection for Tart."

-- Those of tart's names that the code has as if they were globals, which is how Tart lists them to agents. Not one that it
-- sets itself: `Count = (Count or 0) + 1` counts on finding nothing there.
local function bareNames(source: string): { string }
	local bare: { string } = {}
	for name in Inject.Names do
		-- Most aren't in it at all, and the patterns below are slow to find that out.
		if not string.find(source, name, 1, true) then continue end
		local word = `%f[%w_]{name}%f[^%w_]`
		if string.find(source, word) and not string.find(source, `{word}%s*=[^=]`) then table.insert(bare, name) end
	end
	return bare
end

-- Compiles without running past the top level, and hands back the callable. Separating this from
-- running is what lets a timeline check its whole payload before the playtest starts, and compile
-- each event once instead of once per firing.
--
-- Wrapping in a function is what lets a snippet with no `return` work at all -- a ModuleScript
-- body that returns nothing is a hard require error. The wrapper stays on line 1 so a syntax
-- error still reports the snippet's own line numbers. Its `task` and `coroutine` are the ones that know
-- which run a thread belongs to.
function Inject.Compile(source: string, withContext: boolean?): (((...any) -> ...any)?, string?)
	counter += 1
	local bare = bareNames(source)
	local made: boolean, created: any = pcall(
		Host.NewScript,
		"ModuleScript",
		`return function(task, coroutine, {table.concat({ if withContext then "ctx, tart" else "tart", table.unpack(bare) }, ", ")}) {source}\nend`
	)
	if not made then
		-- Only when Studio refuses even an empty script is the permission what's missing.
		local allowed: boolean = pcall(Host.NewScript, "ModuleScript", "")
		return nil, if allowed then `this code didn't run: {created}` else `{INJECTION_DENIED} ({created})`
	end

	local module: ModuleScript = created
	module.Name = string.match(source, FILE_MARK) or `chunk{counter}`
	module.Parent = Host.Scratch()
	local ok, chunk = pcall(require :: any, module)
	pcall(function()
		module:Destroy()
	end)
	if not ok then
		return nil, tostring(chunk)
	end
	local values: { any } = {}
	for index, name in bare do
		values[index] = Inject.Names[name]
	end
	return function(first: any, second: any): ...any
		if withContext then return (chunk :: any)(Scope.Task, Scope.Coroutine, first, second, table.unpack(values)) end
		return (chunk :: any)(Scope.Task, Scope.Coroutine, first, table.unpack(values))
	end, nil
end

-- An expression says as clearly as a body what must be true, and without `return` it never was.
function Inject.CompileCondition(source: string, withContext: boolean?): (((...any) -> ...any)?, string?)
	if not string.find(source, "%f[%w_]return%f[^%w_]") or string.find(source, "^%s*%(") then
		-- The file's mark stays first, or an error in it names no file.
		local mark, body = string.match(source, FILE_MARK .. "(.*)$")
		local condition = Inject.Compile(if mark then `--[[@{mark}]]return {body}` else `return {source}`, withContext)
		if condition then return condition, nil end
	end
	return Inject.Compile(source, withContext)
end

return Inject
