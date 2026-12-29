--!strict

-- One-line instance reads for snippets: find, tabulate, count and grep without hand-written loops.
-- A property an instance doesn't have reads as nil, which Serialize prints as an empty cell.

export type Filter = string | (Instance) -> boolean
export type FieldReader = (Instance) -> any
export type Row = { [string]: any }

type Field = {
	name: string,
	read: FieldReader,
}

-- Studio and the engine keep these for themselves: big, mostly unreadable, and never the answer.
-- Only keeps these from being reported as unknown, so a name missing here costs a line and hides nothing.
local STUDIO_OWN: { [string]: boolean } = {
	ControllerService = true;
	CoreGui = true;
	CoreGuiConfiguration = true;
	CorePackages = true;
	CSGDictionaryService = true;
	DebuggerManager = true;
	GuiService = true;
	MemStorageService = true;
	MetaBreakpointManager = true;
	NetworkClient = true;
	NetworkServer = true;
	NonReplicatedCSGDictionaryService = true;
	PlatformLibraries = true;
	PluginDebugService = true;
	PluginGuiService = true;
	PluginManagementService = true;
	RobloxPluginGuiService = true;
	RobloxReplicatedStorage = true;
	RobloxServerStorage = true;
	ScriptEditorService = true;
	Stats = true;
	StudioData = true;
	StudioService = true;
	StylingService = true;
	VisualizationModeService = true;
}

-- Where a person can put things. The engine adds a couple of hundred other services.
local PLACE: { [string]: boolean } = {
	Chat = true;
	Lighting = true;
	LocalizationService = true;
	MaterialService = true;
	Players = true;
	ReplicatedFirst = true;
	ReplicatedStorage = true;
	ServerScriptService = true;
	ServerStorage = true;
	SoundService = true;
	StarterGui = true;
	StarterPack = true;
	StarterPlayer = true;
	Teams = true;
	TestService = true;
	TextChatService = true;
	Workspace = true;
}

local Query = {}

local function readEditorSource(script: LuaSourceContainer): string
	return game:GetService("ScriptEditorService"):GetEditorSource(script)
end

local function readSavedSource(script: any): string
	return script.Source
end

local function readProperty(instance: any, propertyName: string): any
	return instance[propertyName]
end

-- The editor's text includes edits not yet committed to Source; outside Studio only Source exists.
function Query.ReadSource(script: LuaSourceContainer): string
	local editorRead: boolean, editorSource: any = pcall(readEditorSource, script)
	if editorRead and type(editorSource) == "string" then return editorSource end
	local savedRead: boolean, savedSource: any = pcall(readSavedSource, script)
	if savedRead and type(savedSource) == "string" then return savedSource end
	error(`{script:GetFullName()} has no readable source`)
end

function Query.CountLines(source: string): number
	if source == "" then return 0 end
	local _, newlineCount: number = string.gsub(source, "\n", "")
	local endsWithNewline: boolean = string.sub(source, -1) == "\n"
	return if endsWithNewline then newlineCount else newlineCount + 1
end

function Query.LinesOf(script: LuaSourceContainer): number
	return Query.CountLines(Query.ReadSource(script))
end

local COMPUTED_FIELDS: { [string]: FieldReader } = {
	path = function(instance: Instance): any
		return instance:GetFullName()
	end;
	lines = function(instance: Instance): any
		if not instance:IsA("LuaSourceContainer") then return nil end
		return Query.LinesOf(instance :: LuaSourceContainer)
	end;
	attributes = function(instance: Instance): any
		local attributes: { [string]: any } = instance:GetAttributes()
		return if next(attributes) ~= nil then attributes else nil
	end;
	tags = function(instance: Instance): any
		local tags: { string } = instance:GetTags()
		return if #tags > 0 then tags else nil
	end;
}

local function selectServices(isWanted: (className: string, service: Instance) -> boolean): { Instance }
	local services: { Instance } = {}
	for _, service: Instance in game:GetChildren() do
		-- A service this context may not read can't be the place's.
		local readable: boolean, wanted: any = pcall(function()
			return isWanted(service.ClassName, service)
		end)
		if readable and wanted then table.insert(services, service) end
	end
	return services
end

-- The whole place, for every tool.
function Query.Services(): { Instance }
	return selectServices(function(className: string): boolean
		return PLACE[className] == true
	end)
end

-- Services that hold something, and that nobody has said whose they are.
function Query.UnknownServices(): { Instance }
	return selectServices(function(className: string, service: Instance): boolean
		return not PLACE[className] and not STUDIO_OWN[className] and #service:GetChildren() > 0
	end)
end

local function matchesFilter(instance: Instance, filter: Filter?): boolean
	if filter == nil then return true end
	if type(filter) == "string" then return instance:IsA(filter) end
	return filter(instance)
end

local function propertyReader(propertyName: string): FieldReader
	local written: string = if propertyName == "class" then "ClassName" else (string.gsub(propertyName, "^%l", string.upper))
	return function(instance: Instance): any
		local readable: boolean, value: any = pcall(readProperty, instance, propertyName)
		if not readable and written ~= propertyName then
			readable, value = pcall(readProperty, instance, written)
		end
		return if readable then value else nil
	end
end

local DEFAULT_FIELDS: { [any]: any } = { "Name", "ClassName" }

local function buildFields(fields: { [any]: any }?): { Field }
	local built: { Field } = {}
	for key: any, field: any in fields or DEFAULT_FIELDS do
		if type(key) == "number" then
			if type(field) ~= "string" then error(`Rows field {key} must be a property name, got {typeof(field)}`) end
			local read: FieldReader = COMPUTED_FIELDS[field] or propertyReader(field)
			table.insert(built, { name = field, read = read })
			continue
		end
		if type(key) ~= "string" or type(field) ~= "function" then
			error(`Rows field {tostring(key)} must be name = function(instance)`)
		end
		table.insert(built, { name = key, read = field })
	end
	return built
end

-- Descendants of each root, filtered by IsA or a predicate. Without roots, or for game, the place's services and all
-- they hold. A lone string is the class.
function Query.Find(roots: (Instance | { Instance } | string)?, filter: Filter?): { Instance }
	if type(roots) == "string" then
		if filter ~= nil or string.find(roots, ".", 1, true) then error(`tart.Find takes a class, or Instances and a class, not the path "{roots}"`, 2) end
		roots, filter = nil, roots
	end
	local matches: { Instance } = {}
	local isPlace: boolean = roots == nil or roots == game
	local within: any = if isPlace then Query.Services() elseif typeof(roots) == "Instance" then { roots } else roots
	for _, root: Instance in within do
		if isPlace and matchesFilter(root, filter) then table.insert(matches, root) end
		for _, descendant: Instance in root:GetDescendants() do
			if not matchesFilter(descendant, filter) then continue end
			table.insert(matches, descendant)
		end
	end
	return matches
end

-- Every script at or under `root`, less what `skipTag` marks (a script, or anything above it up to the root), and how many that was.
function Query.Scripts(root: Instance, skipTag: string?): ({ Instance }, number)
	local scripts: { Instance } = {}
	local skippedCount: number = 0
	local skipped: { [Instance]: boolean } = {}
	local function isSkipped(instance: Instance): boolean
		if instance == game then return false end
		local known: boolean? = skipped[instance]
		if known ~= nil then return known end
		local parent: Instance? = instance.Parent
		local result: boolean = instance:HasTag(skipTag :: string)
			or (instance ~= root and parent ~= nil and isSkipped(parent))
		skipped[instance] = result
		return result
	end
	if root ~= game then
		-- Asked for by name, so its own tag doesn't hide it.
		skipped[root] = false
		if root:IsA("LuaSourceContainer") then table.insert(scripts, root) end
	end
	local scopes: { Instance } = if root == game then Query.Services() else { root }
	for _, scope: Instance in scopes do
		for _, script: Instance in scope:QueryDescendants("LuaSourceContainer") do
			if skipTag and isSkipped(script) then
				skippedCount += 1
				continue
			end
			table.insert(scripts, script)
		end
	end
	return scripts, skippedCount
end

-- Property names (plus computed path, lines, attributes and tags) in the array part, name = function(instance) in the hash part.
function Query.Rows(instances: { Instance }, fields: { [any]: any }): { Row }
	local builtFields: { Field } = buildFields(fields)
	local rows: { Row } = table.create(#instances)
	for _, instance: Instance in instances do
		local row: Row = {}
		for _, field: Field in builtFields do
			row[field.name] = field.read(instance)
		end
		table.insert(rows, row)
	end
	return rows
end

function Query.Count(instances: { Instance }): { [string]: number }
	local countByClass: { [string]: number } = {}
	for _, instance: Instance in instances do
		local className: string = instance.ClassName
		countByClass[className] = (countByClass[className] or 0) + 1
	end
	return countByClass
end

-- Lines matching a Lua pattern, as "lineNumber: text".
function Query.Grep(target: LuaSourceContainer | string, pattern: string): { string }
	local source: string = if type(target) == "string" then target else Query.ReadSource(target)
	local matches: { string } = {}
	for lineNumber: number, line: string in string.split(source, "\n") do
		if not string.find(line, pattern) then continue end
		table.insert(matches, `{lineNumber}: {line}`)
	end
	return matches
end

return Query
