--!strict

local Path = require(script.Parent.Parent.Path)
local Query = require(script.Parent.Parent.Lib.Query)
local Reply = require(script.Parent.Parent.Exec.Reply)
local Scope = require(script.Parent.Parent.Exec.Scope)

local DEFAULT_DEPTH = 3
local DEFAULT_MAX_NODES = 300
local HARD_MAX_NODES = 2000

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "get_tree",
	description = "Lists what's under an instance, as an indented tree of name and class. Takes "
		.. "a root so you can look at one model instead of the whole place, or roots to read "
		.. "several in one call; the default depth is shallow on purpose. Use the className filter "
		.. "to answer 'where are the Motor6Ds' without reading everything in between. A name without a class "
		.. "is its class, +N counts everything under it that isn't listed, and similar siblings share a line.",
	inputSchema = {
		type = "object",
		properties = {
			root = {
				type = "string",
				description = 'Dotted path to start from, like "Workspace.Rig". Defaults to the place\'s own services.',
			},
			roots = {
				type = "array",
				items = { type = "string" },
				description = "Several dotted paths, each listed as its own tree, in place of root. maxNodes is shared.",
			},
			depth = {
				type = "integer",
				description = "How many levels below the root to show. Defaults to 3, or to all of them with className.",
				minimum = 1,
				maximum = 20,
			},
			className = {
				type = "string",
				description = "Only list instances that IsA this class. Their ancestors are still "
					.. "shown so the paths make sense.",
			},
			maxNodes = {
				type = "integer",
				description = "Stop after this many instances. Defaults to 300.",
				minimum = 1,
				maximum = HARD_MAX_NODES,
			},
			context = {
				type = "string",
				description = "Which DataModel: plugin (default) is the edit session, server and client a running playtest.",
				enum = { "plugin", "server", "client" },
			},
			player = {
				type = "integer",
				description = "Which test client, 1-based, with context client.",
				minimum = 1,
				maximum = 8,
			},
		},
	},
	tags = { title = "Get Tree", readOnly = true, idempotent = true },
}

type Walk = {
	lines: { string },
	maxNodes: number,
	depth: number,
	visited: number,
	-- How many instances of this root the lines and their +N stand for.
	told: number,
	skipped: number,
}

-- a long run of same-class siblings (95 StyleRules, 200 parts in a folder) prints as one line
local COLLAPSE = { minRun = 10, shownNames = 5 }

local function labelOf(instance: Instance): string
	return if instance.Name == instance.ClassName then instance.Name else `{instance.Name} ({instance.ClassName})`
end

local function childrenOf(instance: Instance): { Instance }
	return if instance == game then Query.Services() else instance:GetChildren()
end

local function countBelow(instance: Instance): number
	return if instance == game then #Query.Find() else #instance:GetDescendants()
end

local function unlisted(count: number): string
	return if count > 0 then ` +{count}` else ""
end

local function addCollapsedLine(state: Walk, sameClass: { Instance }, depth: number, isFlat: boolean)
	local belowByName: { [string]: number } = {}
	local names: { string } = {}
	local below: number = 0
	for _, instance in sameClass do
		Scope.Breathe()
		local count: number = if isFlat then 0 else countBelow(instance)
		below += count
		if not belowByName[instance.Name] then
			belowByName[instance.Name] = 0
			table.insert(names, instance.Name)
		end
		belowByName[instance.Name] += count
	end
	state.visited += 1
	state.told += #sameClass + below

	-- The few names shown are the ones worth opening.
	local order: { [string]: number } = {}
	for index, name in names do
		order[name] = index
	end
	table.sort(names, function(a: string, b: string): boolean
		if belowByName[a] ~= belowByName[b] then return belowByName[a] > belowByName[b] end
		return order[a] < order[b]
	end)
	local shown: { string } = {}
	for index = 1, math.min(COLLAPSE.shownNames, #names) do
		shown[index] = names[index] .. unlisted(belowByName[names[index]])
	end
	if #names > #shown then
		table.insert(shown, `+{#names - #shown} more names`)
	end
	table.insert(
		state.lines,
		`{string.rep("  ", depth)}{#sameClass} x {sameClass[1].ClassName}{unlisted(below)}: {table.concat(shown, ", ")}`
	)
end

local function walk(state: Walk, instance: Instance, depth: number)
	if state.visited >= state.maxNodes then return end
	Scope.Breathe()
	state.visited += 1
	state.told += 1

	local indent: string = string.rep("  ", depth)
	if depth >= state.depth then
		local below: number = countBelow(instance)
		state.told += below
		table.insert(state.lines, `{indent}{labelOf(instance)}{unlisted(below)}`)
		return
	end
	table.insert(state.lines, `{indent}{labelOf(instance)}`)

	local children: { Instance } = childrenOf(instance)
	local childrenByClass: { [string]: { Instance } } = {}
	local leavesByLabel: { [string]: { count: number, line: number } } = {}
	for _, child in children do
		local sameClass: { Instance }? = childrenByClass[child.ClassName]
		if not sameClass then
			childrenByClass[child.ClassName] = { child }
			continue
		end
		table.insert(sameClass, child)
	end

	-- One count for all of them, since asking 50,000 parts in turn what they hold is slow.
	local isFlat: boolean? = nil
	for _, child in children do
		local sameClass: { Instance } = childrenByClass[child.ClassName]
		if #sameClass >= COLLAPSE.minRun then
			if sameClass[1] == child and state.visited < state.maxNodes then
				if isFlat == nil then isFlat = countBelow(instance) == #children end
				addCollapsedLine(state, sameClass, depth + 1, isFlat :: boolean)
			end
			continue
		end
		local isLeaf: boolean = #child:GetChildren() == 0
		local label: string = labelOf(child)
		local twin = if isLeaf then leavesByLabel[label] else nil
		if twin then
			twin.count += 1
			state.told += 1
			state.lines[twin.line] = `{string.rep("  ", depth + 1)}{label} x{twin.count}`
			continue
		end
		local lineCount: number = #state.lines
		walk(state, child, depth + 1)
		if isLeaf and #state.lines > lineCount then
			leavesByLabel[label] = { count = 1, line = #state.lines }
		end
	end
end

-- Every instance ends up on a line, in a line's +N, or in state.skipped.
local function walkRoot(state: Walk, root: Instance)
	state.told = 0
	walk(state, root, 0)
	-- One count of all of it, since asking each of the many that found no room is slow.
	if state.visited >= state.maxNodes then
		state.skipped += math.max(1 + countBelow(root) - state.told, 0)
	end
end

local function levelsBelow(instance: Instance, root: Instance): number
	local levels: number = 0
	local current: Instance? = instance
	while current and current ~= root do
		levels += 1
		current = current.Parent
	end
	return levels
end

-- Lists each match under the ancestors that lead to it, and says how many it left out.
local function listMatches(state: Walk, root: Instance, className: string, maxDepth: number?): string?
	local matches: { Instance } = Query.Find(root, className)
	if root:IsA(className) then
		table.insert(matches, 1, root)
	end
	if #matches == 0 then return nil end

	local kept: { [Instance]: boolean } = {}
	local tooDeep: number, overBudget: number = 0, 0
	for _, match in matches do
		Scope.Breathe()
		if maxDepth and levelsBelow(match, root) > maxDepth then
			tooDeep += 1
			continue
		end
		if state.visited >= state.maxNodes then
			overBudget += 1
			continue
		end
		state.visited += 1
		local current: Instance? = match
		while current and not kept[current] do
			kept[current] = true
			if current == root then break end
			current = current.Parent
		end
	end

	local lines: { string } = {}
	local function list(instance: Instance, depth: number)
		table.insert(lines, `{string.rep("  ", depth)}{labelOf(instance)}`)
		for _, child in childrenOf(instance) do
			if kept[child] then list(child, depth + 1) end
		end
	end
	if kept[root] then
		list(root, 0)
	end
	if tooDeep > 0 then
		table.insert(lines, `-- {tooDeep} more {className} below depth {maxDepth}`)
	end
	if overBudget > 0 then
		table.insert(lines, `-- {overBudget} more {className} past maxNodes {state.maxNodes}; raise it or narrow the root`)
	end
	return table.concat(lines, "\n")
end

type Arguments = { root: string?, roots: { string }?, depth: number?, className: string?, maxNodes: number? }

-- IsA returns false for a misspelled class rather than erroring, so an empty result and a
-- typo are the same thing from here. Saying both beats guessing which one it was.
local function noneFound(root: Instance, className: string): string
	local where: string = if root == game then "in the place" else `at or under {root:GetFullName()}`
	return `no {className} {where} -- check the spelling if you expected hits`
end

local function listRootPaths(arguments: Arguments): { string }
	local roots = arguments.roots
	if type(roots) == "table" and #roots > 0 then
		return roots
	end
	local rootPath = arguments.root
	if type(rootPath) == "string" and rootPath ~= "" then
		return { rootPath }
	end
	return { "" }
end

function Tool.Run(arguments: Arguments): Result
	local className = arguments.className
	if className ~= nil and type(className) ~= "string" then
		return Reply.Fail("className must be a string")
	end

	local state: Walk = {
		lines = {},
		maxNodes = math.clamp(arguments.maxNodes or DEFAULT_MAX_NODES, 1, HARD_MAX_NODES),
		depth = math.clamp(arguments.depth or DEFAULT_DEPTH, 1, 20),
		visited = 0,
		told = 0,
		skipped = 0,
	}

	local blocks: { string } = {}
	local resolvedCount = 0
	local resolvedGame = false
	for _, rootPath in listRootPaths(arguments) do
		if type(rootPath) ~= "string" then
			return Reply.Fail("roots must be a list of dotted paths")
		end

		local root: Instance = game
		if rootPath ~= "" then
			local found, problem = Path.Resolve(rootPath)
			if not found then
				table.insert(blocks, `-- {problem}`)
				continue
			end
			root = found
		end
		resolvedCount += 1
		resolvedGame = resolvedGame or root == game

		if className then
			local maxDepth: number? = if arguments.depth then state.depth else nil
			table.insert(blocks, listMatches(state, root, className, maxDepth) or noneFound(root, className))
			continue
		end
		local firstLine = #state.lines + 1
		walkRoot(state, root)
		if #state.lines >= firstLine then
			table.insert(blocks, table.concat(state.lines, "\n", firstLine))
		else
			table.insert(blocks, `-- {rootPath} not listed`)
		end
	end

	if resolvedCount == 0 then
		return Reply.Fail(table.concat(blocks, "\n"))
	end

	if resolvedGame then
		local unknown: { string } = {}
		for _, service in Query.UnknownServices() do
			table.insert(unknown, `{service.ClassName}{unlisted(#service:GetDescendants())}`)
		end
		if #unknown > 0 then table.insert(blocks, `-- not read as part of the place: {table.concat(unknown, ", ")}`) end
	end
	if state.skipped > 0 then
		table.insert(blocks, `-- {state.skipped} more instances past maxNodes {state.maxNodes}; raise it or narrow the root`)
	end

	return Reply.Text(table.concat(blocks, "\n\n"))
end

return Tool
