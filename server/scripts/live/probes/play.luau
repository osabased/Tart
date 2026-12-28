-- On a client: builds a small stage in the sky, plays on it by tart.input, and returns what came of each step.
local answers: { [string]: string } = {}
local player: any = game:GetService("Players").LocalPlayer
local character: any = player.Character or player.CharacterAdded:Wait()
local root = character:WaitForChild("HumanoidRootPart")
local humanoid = character:WaitForChild("Humanoid")
local home, speed, mode = root.CFrame, humanoid.WalkSpeed, player.CameraMode
local ORIGIN = Vector3.new(0, 500, 0)

local function make(class: string, name: string, parent: any, more: { [string]: any }?): any
	local made: any = Instance.new(class)
	made.Name = name
	for key, value in more or {} :: any do
		made[key] = value
	end
	made.Parent = parent
	return made
end
local stage = make("Folder", "Stage", workspace)
local hud = make("ScreenGui", "LiveHud", player.PlayerGui)
tart.OnEnd(function()
	player.CameraMode, humanoid.WalkSpeed = mode, speed
	root.CFrame = home
	stage:Destroy()
	hud:Destroy()
end)
local function part(name: string, at: Vector3, size: Vector3, parent: any?): any
	return make("Part", name, parent or stage, { Anchored = true, Size = size, CFrame = CFrame.new(ORIGIN + at) })
end
local function sign(on: any, text: string)
	local gui = make("BillboardGui", "Sign", on, { Size = UDim2.fromScale(6, 2), StudsOffset = Vector3.new(0, 3, 0) })
	make("TextLabel", "Text", gui, { Size = UDim2.fromScale(1, 1), TextScaled = true, Text = text })
end
local triggered: { [any]: number } = {}
local function prompt(on: any, action: string, more: { [string]: any }?): any
	local made = make("ProximityPrompt", action, on, more)
	made.ActionText = action
	made.Triggered:Connect(function() triggered[made] = (triggered[made] or 0) + 1 end)
	return made
end

part("Floor", Vector3.new(0, -1, 0), Vector3.new(160, 2, 120))
part("Wall", Vector3.new(0, 6, -14), Vector3.new(20, 12, 1))
local chest = part("Chest", Vector3.new(0, 1.5, -24), Vector3.new(4, 3, 3))
local open = prompt(chest, "Open", { HoldDuration = 0.4, ObjectText = "Chest" })
sign(chest, "Old chest")
sign(part("Shed", Vector3.new(0, 1.5, 0), Vector3.new(1, 1, 1)), "Behind the wall")
local room = make("Folder", "Room", stage)
-- Over 10 studs a jump at speed 40 sometimes gets.
for index, at in { Vector3.new(0, 12, 6), Vector3.new(0, 12, -6), Vector3.new(6, 12, 0), Vector3.new(-6, 12, 0) } do
	part(if index == 1 then "Door" else "Side", Vector3.new(-40, 0, -20) + at, if at.X == 0 then Vector3.new(12, 24, 1) else Vector3.new(1, 24, 12), room)
end
prompt(room.Door, "Unlock", { Enabled = false })
part("Safe", Vector3.new(-40, 1, -20), Vector3.new(2, 2, 2))
local bell = part("Bell", Vector3.new(14, 3, -24), Vector3.new(2, 2, 2))
local rung = 0
make("ClickDetector", "Click", bell, { MaxActivationDistance = 10 }).MouseClick:Connect(function() rung += 1 end)
local lever = prompt(part("Lever", Vector3.new(30, 3, 10), Vector3.new(1, 1, 1)), "Pull", { MaxActivationDistance = 7, KeyboardKeyCode = Enum.KeyCode.F })

local function label(name: string, y: number, more: { [string]: any })
	more.Text, more.Size, more.Position = more.Text or name, UDim2.fromOffset(160, 24), UDim2.fromOffset(20, y)
	make(if more.Modal == nil then "TextLabel" else "TextButton", name, hud, more)
end
label("Coins", 60, { Text = "<b>120</b> coins", RichText = true })
label("Buy", 90, { Modal = false })
label("Hidden", 120, { Visible = false })
label("Faded", 120, { TextTransparency = 1 })
label("Away", -400, {})

root.CFrame = CFrame.new(ORIGIN + Vector3.new(0, 4, 4))
task.wait(0.5)

local function step(name: string, act: () -> any)
	local started = os.clock()
	local ok, said = pcall(act)
	answers[name] = `{if ok then "" else "failed: "}{said} in {math.round((os.clock() - started) * 10) / 10}s`
end
step("used", function(): any
	input.Use(open)
	return triggered[open]
end)
answers.screen = Screen()
hud.Buy.Text = "Sold"
step("rung", function(): any
	input.Use(bell)
	return rung
end)
answers.changed = Screen()
humanoid.WalkSpeed = 40
step("stuck", function(): any
	root.CFrame = CFrame.new(ORIGIN + Vector3.new(-40, 4, 6))
	return input.WalkTo(stage.Safe)
end)
player.CameraMode = Enum.CameraMode.LockFirstPerson
step("firstPerson", function(): any
	input.Use("pull")
	return triggered[lever]
end)
step("looked", function(): any
	input.LookAt(chest)
	local _, isOn = (workspace.CurrentCamera :: any):WorldToViewportPoint(chest.Position)
	return isOn
end)
-- What the camera saved while Tart held the mouse is what it gives back now.
player.CameraMode = Enum.CameraMode.Classic
player.CameraMinZoomDistance = 12
step("zoomedOut", function(): any
	task.wait(1)
	return game:GetService("UserInputService").MouseBehavior.Name
end)
return answers
