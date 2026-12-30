--!strict

-- The camera, borrowed. `View.With` runs one job at a time against the 3D view and puts the camera
-- and selection back however the job ends, in edit and in a running game alike.

local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local Selection = game:GetService("Selection")

local CameraHold = require(script.Parent.CameraHold)
local Deadline = require(script.Parent.Parent.Exec.Deadline)
local Drawn = require(script.Parent.Parent.Exec.Drawn)
local Names = require(script.Parent.Parent.Exec.Names)
local Scope = require(script.Parent.Parent.Exec.Scope)
local Session = require(script.Parent.Parent.Playtest.Session)

export type Aim = (position: Vector3, lookAt: Vector3, fov: number?) -> ()

local LEND = "TartViewLend"
local TAKE = "TartViewTake"
local MOST_NAMED = 5

local View = {}

local busy = false
local isPosed = false

-- Whether the view shows a pose rather than what the player sees.
function View.IsPosed(): boolean
	return isPosed
end

-- Why no frame was drawn. Asks the server, so it yields.
function View.WhyFrozen(): string
	if RunService:IsRunning() or not Session.IsRunning() then return Drawn.FROZEN end
	return "a playtest is running, so Studio isn't drawing the edit view; use context client"
end

-- The player's ScreenGuis that are off, which no picture can tell from ones that aren't there.
function View.SwitchedOff(): { [string]: true }
	local names: { [string]: true } = {}
	local player = Players.LocalPlayer
	local guis: any = player and player:FindFirstChildOfClass("PlayerGui")
	for _, gui: any in if guis then guis:QueryDescendants("ScreenGui") else {} do
		if not gui.Enabled then names[gui.Name] = true end
	end
	return names
end

function View.SaySwitchedOff(off: { [string]: true }): string?
	return if next(off) then `not shown, as Enabled is false: {Names.Some(Names.Sorted(off), MOST_NAMED)}` else nil
end

-- In Edit the engine keeps Focus 20 studs ahead of a Scriptable camera, and turns a Fixed one towards its Focus.
local function isFocusOfEngine(property: string, value: any, pose: CameraHold.Pose): boolean
	return property == "Focus" and (value.Position - (pose.CFrame * CFrame.new(0, 0, -20)).Position).Magnitude < 0.1
end

-- Errors from `job` come back as the second value once everything is restored.
function View.With(camera: Camera, job: (aim: Aim) -> ()): (boolean, any)
	local deadline = Scope.Deadline()
	while busy do
		if Deadline.Passed(deadline) then return false, `another capture held the view {Deadline.Spent(deadline)}` end
		RunService.Heartbeat:Wait()
	end
	busy = true

	-- Edit has only Studio's own controls to keep off the camera. In a game CameraType stays as it is:
	-- changing it makes the default camera script tear itself down.
	local still = if RunService:IsRunning() then nil else Enum.CameraType.Scriptable
	local properties = { "CameraType", "FieldOfView", "Focus", "CFrame" }
	local hold = CameraHold.new(camera, properties, if still then isFocusOfEngine else nil)
	local selection = Selection:Get()
	local connections: { RBXScriptConnection } = {}
	local giveBack = Scope.Owe(function()
		for _, connection in connections do
			connection:Disconnect()
		end
		pcall(RunService.UnbindFromRenderStep, RunService, LEND)
		pcall(RunService.UnbindFromRenderStep, RunService, TAKE)
		pcall(hold.Release)
		isPosed = false
		pcall(Selection.Set, Selection, selection)
		busy = false
	end)

	local ok, problem = pcall(function()
		Selection:Set({})
		RunService:BindToRenderStep(LEND, Enum.RenderPriority.First.Value - 1, hold.Lend)
		RunService:BindToRenderStep(TAKE, Enum.RenderPriority.Last.Value + 1000, hold.Take)
		-- Nothing documents whether RenderStepped handlers run before or after bound steps.
		for _, property in properties do
			table.insert(connections, camera:GetPropertyChangedSignal(property):Connect(function()
				hold.Changed(property)
			end))
		end
		job(function(position, lookAt, fov)
			isPosed = true
			hold.Aim({
				CameraType = still,
				FieldOfView = fov,
				Focus = CFrame.new(lookAt),
				CFrame = CFrame.lookAt(position, lookAt),
			})
		end)
	end)

	giveBack()
	return ok, problem
end

return View
