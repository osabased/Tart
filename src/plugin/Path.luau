--!strict
--!optimize 2

-- Turns a dotted DataModel path like "Workspace.Rig.Torso" into the Instance it names, and says
-- which segment went missing when it can't. Every tool that takes a `root` argument goes through
-- this, so they all fail the same readable way.

local Players = game:GetService("Players")

-- Where a client runs its own copy of what these hold.
local CLIENT_COPIES: { [string]: string } = {
	["StarterPlayer.StarterPlayerScripts"] = "PlayerScripts",
	["StarterPlayer.StarterCharacterScripts"] = "Character",
	StarterGui = "PlayerGui",
	StarterPack = "Backpack",
}

local Path = {}

-- An empty segment stays, since a name can end in a dot ("Loading...").
local function split(path: string): { string }
	return if path == "" then {} else string.split(path, ".")
end

-- The path as it is written, then without its empty segments, which a stray dot leaves too ("Workspace.").
local function readings(path: string): { { string } }
	local exact = split(path)
	local tidy: { string } = {}
	for _, segment in exact do
		if segment ~= "" then table.insert(tidy, segment) end
	end
	return if #tidy == #exact then { exact } else { exact, tidy }
end

-- The names from the service down. What to send where a path is read by something other than Resolve, since a dotted
-- one can't tell a dot in a name from a step.
function Path.Names(instance: Instance): { string }
	local names: { string } = {}
	local at: Instance? = instance
	while at and at ~= game do
		table.insert(names, 1, at.Name)
		at = at.Parent
	end
	return names
end

-- A name can hold dots of its own ("Card.story"), so a segment is also tried joined to the ones after it.
-- Returns what the segments name, or else how far they led: the last instance found and the segment missing there.
local function descend(from: Instance, segments: { string }, at: number): (Instance?, Instance, number)
	if at > #segments then return from, from, at end
	local deepest: Instance, missing: number = from, at
	for last = at, #segments do
		local child = from:FindFirstChild(table.concat(segments, ".", at, last))
		if not child then continue end
		local found, reached, stuck = descend(child, segments, last + 1)
		if found then return found, found, stuck end
		if stuck > missing then deepest, missing = reached, stuck end
	end
	return nil, deepest, missing
end

local function resolve(path: string, segments: { string }): (Instance?, string?)
	local first: number = if segments[1] == "game" then 2 else 1
	local start: Instance = game
	-- Luau's own name for it.
	if segments[first] == "workspace" then segments[first] = "Workspace" end
	if segments[first] then
		-- A service that has never been touched isn't a child of game yet, so FindFirstChild
		-- alone would miss half the DataModel.
		local ok, service = pcall(game.GetService, game, segments[first])
		if ok and service then
			start = service
			first += 1
		end
	end
	local found, reached, missing = descend(start, segments, first)
	if found then return found, nil end
	-- People leave Workspace out.
	local inside, further, stuck = descend(game:GetService("Workspace"), segments, if segments[1] == "game" then 2 else 1)
	if inside then return inside, nil end
	if stuck > missing then reached, missing = further, stuck end
	return nil, `no instance at "{path}" -- "{segments[missing]}" isn't under {reached:GetFullName()}`
end

function Path.Resolve(path: string): (Instance?, string?)
	local why: string? = nil
	for _, segments in readings(path) do
		local found: Instance?, problem: string? = resolve(path, segments)
		if found then return found, nil end
		why = problem
	end
	return nil, why
end

-- Like Resolve, with the whole place for no path.
function Path.ResolveRoot(path: string?): (Instance?, string?)
	if type(path) ~= "string" or path == "" then return game, nil end
	return Path.Resolve(path)
end

function Path.Describe(root: Instance): string
	return if root == game then "the place" else root:GetFullName()
end

local function scriptsAt(from: Instance, segments: { string }, at: number, found: { Instance })
	if at > #segments then
		if from:IsA("LuaSourceContainer") then table.insert(found, from) end
		return
	end
	local children = from:GetChildren()
	for last = at, #segments do
		local name = table.concat(segments, ".", at, last)
		for _, child in children do
			if child.Name == name then scriptsAt(child, segments, last + 1, found) end
		end
	end
end

-- Like Resolve, for a script that will be changed, so not where several have the path: that would change the first and
-- say nothing of the others.
function Path.ResolveScript(path: string): (Instance?, string?)
	local found, why = Path.Resolve(path)
	if not found then return nil, why end
	local service: Instance = found
	while service.Parent and service.Parent.Parent do
		service = service.Parent :: Instance
	end
	local full = found:GetFullName()
	local scripts: { Instance } = {}
	scriptsAt(service, split(string.sub(full, #service.Name + 2)), 1, scripts)
	if #scripts > 1 then return nil, `{#scripts} scripts have the path {full}, so nothing was changed. Rename one, or give tart.Edit the Instance` end
	return scripts[1] or found, nil
end

-- Like Resolve, but on a client it gives the player's own copy, which is the one that runs.
function Path.ResolveRunning(path: string): (Instance?, string?)
	local player: any = Players.LocalPlayer
	local plain = string.gsub(path, "^game%.", "")
	for original, copy in CLIENT_COPIES do
		if not player or string.sub(plain, 1, #original + 1) ~= original .. "." then continue end
		local container: Instance? = if copy == "Character" then player.Character else player:FindFirstChild(copy)
		for _, segments in readings(string.sub(plain, #original + 2)) do
			local found = if container then descend(container, segments, 1) else nil
			if found then return found, nil end
		end
		return nil, `this player has no copy of {path} in {copy}, and the original doesn't run`
	end
	return Path.Resolve(path)
end

return Path
