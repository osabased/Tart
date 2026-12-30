--!strict

-- Publishes a picture as a Roblox Image asset, so a script can use rbxassetid://id at runtime
-- instead of an EditableImage that only exists in this session. The upload itself happens on
-- the Tart server over Open Cloud, because Studio's own CreateAssetAsync isn't enabled
-- everywhere yet; the plugin's job is to say what to upload and who should own it.

local Styled = require(script.Parent.Parent.Capture.Styled)
local Path = require(script.Parent.Parent.Path)
local Canvas = require(script.Parent.Parent.Lib.Canvas)
local Reply = require(script.Parent.Parent.Exec.Reply)

type Result = Reply.Result

local Tool = {}

Tool.Definition = {
	name = "upload_image",
	description = "Uploads an image as a Roblox Image asset and returns its rbxassetid, so the "
		.. "picture can be used at runtime without EditableImage. Give it either `file`, the "
		.. "name of a PNG tart.Render already wrote under ~/.tart/images, or `root`, a dotted "
		.. "path to an ImageLabel/ImageButton showing an EditableImage (or the EditableImage "
		.. "itself). `owner` is the Studio user by default; pass a group id to upload there. "
		.. "When it says there is no Open Cloud key, call tart.key(), which asks the user for one in "
		.. "a window. "
		.. "Moderation runs after upload, so the id is usable at once and the picture appears a "
		.. "little later. Images must be 4096px on the long side (Roblox downsamples; small "
		.. "uploads look blurry) unless allowSmall is set. Every id is remembered in "
		.. "~/.tart/images/assets.json so screenshot_ui can draw the real picture.",
	inputSchema = {
		type = "object",
		properties = {
			file = {
				type = "string",
				description = "Name of a PNG under ~/.tart/images, without the extension -- what you gave tart.Render.",
			},
			root = {
				type = "string",
				description = "Dotted path to an ImageLabel, ImageButton or EditableImage in the place.",
			},
			name = {
				type = "string",
				description = "Asset display name. Defaults to the file or instance name.",
			},
			description = { type = "string", description = "Asset description." },
			owner = {
				type = "string",
				description = '"user" (default: whoever is logged into Studio) or a group id like "12345678".',
			},
			apiKey = {
				type = "string",
				description = "An Open Cloud key to remember, only when the user has put it in the chat already. tart.key() is safer.",
			},
			allowSmall = {
				type = "boolean",
				description = "Upload even when the long side is under 4096px. Assets are meant to be exported at 4K and downsampled by Roblox, so this is refused by default.",
			},
		},
	},
	tags = { title = "Upload Image", external = true },
	timeoutMs = 90000,
}

local function studioUserId(): number?
	local ok, id = pcall(function()
		return game:GetService("StudioService"):GetUserId()
	end)
	return if ok then id else nil
end

function Tool.Run(arguments: {
	file: string?,
	root: string?,
	name: string?,
	description: string?,
	owner: string?,
	allowSmall: boolean?,
}): (Result, { [string]: any }?)
	local job: { [string]: any } = {
		description = arguments.description,
		allowSmall = arguments.allowSmall == true,
	}

	local owner = arguments.owner
	if owner == nil or owner == "" or owner == "user" then
		local userId = studioUserId()
		if not userId then
			return Reply.Fail("couldn't read the Studio user; pass owner as a group id instead")
		end
		job.userId = userId
	else
		local groupId = tonumber(owner)
		if not groupId then
			return Reply.Fail(`owner must be "user" or a group id, not "{owner}"`)
		end
		job.groupId = groupId
	end

	if type(arguments.file) == "string" and arguments.file ~= "" then
		local file: string = string.gsub(arguments.file, "%.png$", "")
		if #file > 64 or string.find(file, "[^%w_%-]") then
			return Reply.Fail(`file is a name under ~/.tart/images (letters, digits, _ and -), not "{arguments.file}"`)
		end
		job.file = file
		job.name = arguments.name or file
	elseif type(arguments.root) == "string" and arguments.root ~= "" then
		local found, problem = Path.Resolve(arguments.root)
		if not found then
			return Reply.Fail(problem :: string)
		end
		local image: EditableImage? = nil
		local stale: string? = nil
		if found:IsA("EditableImage") then
			image = found
		elseif found:IsA("ImageLabel") or found:IsA("ImageButton") then
			stale = Styled.Await()
			local content = (found :: any):GetStyled("ImageContent") :: Content
			local object = if content.SourceType == Enum.ContentSourceType.Object then content.Object else nil
			if object and object:IsA("EditableImage") then
				image = object
			end
		end
		if not image then
			return Reply.Fail(`{found:GetFullName()} isn't an EditableImage or an image label showing one{if stale then `. {stale}` else ""}`)
		end
		if not job.allowSmall then
			return Reply.Fail(`{found:GetFullName()} is {image.Size.X}x{image.Size.Y}, and assets should be 4096px on the long side: upload a file, or pass allowSmall = true`)
		end
		local pixels, why = Canvas.Base64Pixels(image)
		if not pixels then
			return Reply.Fail(`{found:GetFullName()} can't be uploaded: {why}`)
		end
		job.width = image.Size.X
		job.height = image.Size.Y
		job.pixels = pixels
		job.name = arguments.name or found.Name
	else
		return Reply.Fail("give `file` (a PNG tart.Render wrote) or `root` (an image in the place)")
	end

	local who = if job.groupId then `group {job.groupId}` else `user {job.userId}`
	return Reply.Text(`"{job.name}" for {who}`), job
end

return Tool
