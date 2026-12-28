--!strict

-- Whether anyone but Tart has changed the place since it opened, for whoever asks to close it. Studio tells no plugin
-- whether there is something to save, and once a plugin was in a place it asks its own user about every one.
--
-- The undo history shows only its last step. But Tart adds none without a look at the one it covers, so nobody else's
-- goes by unseen. What is typed in a script isn't in the history, so the editor is heard for that.
-- Measured in Studio 0.751: changes that no step names say nothing, as Studio and idle plugins make some too.

local Hands = {}

-- Studio adds this step by itself, once, some seconds after a place has opened. Measured in Studio 0.752.
local STUDIOS = "AvatarSettings Initialization"
-- One that comes later than this is taken for a person's like any other.
local WATCH_SECONDS = 60

local seen: string? = nil
-- By name, as made in this session. A pattern would also take a person's "Move Tart 3: Door" for one of these.
local ours: { [string]: boolean } = { [STUDIOS] = true }

local function saw(what: string)
	seen = seen or what
end

-- Before a step of Tart's gets this name.
function Hands.Own(step: string)
	ours[step] = true
end

-- `step` is the one on top of the undo history.
function Hands.Look(step: string?)
	if step and not ours[step] then saw(`the step "{step}" in its undo history`) end
end

-- Looks each frame until Studio has added its own, which would hide what the person did just before it. Only what they
-- did in that very frame goes by unseen.
function Hands.Watch(top: () -> string?)
	task.spawn(function()
		local untilThen = os.clock() + WATCH_SECONDS
		while not seen do
			local step = top()
			Hands.Look(step)
			if step == STUDIOS then break end
			if os.clock() > untilThen then
				ours[STUDIOS] = nil
				break
			end
			task.wait()
		end
	end)
end

-- `mayBeOurs` says whether code that Tart runs may have changed a script's text just now.
function Hands.Listen(mayBeOurs: () -> boolean)
	if game:GetService("ChangeHistoryService"):GetCanUndo() then saw("steps in its undo history from before Tart's plugin was loaded") end
	local editor: any = game:GetService("ScriptEditorService")
	editor.TextDocumentDidChange:Connect(function(document: any)
		if seen or document:IsCommandBar() or mayBeOurs() then return end
		local target: Instance? = document:GetScript()
		saw(`text typed in {if target then target:GetFullName() else "a script"}`)
	end)
end

-- What was seen first, or nil while the place is as Tart left it.
function Hands.Seen(): string?
	return seen
end

return Hands
