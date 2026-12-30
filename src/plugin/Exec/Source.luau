--!strict

-- How much code one script holds. Writing Source raises past 199,999 characters. ScriptEditorService:UpdateSourceAsync
-- takes far more (developers report 10 MB), so longer code goes that way; Roblox documents neither limit.

local Source = {}

Source.MAX = 199999

function Source.Sized(length: number): string
	return `{length} characters, and Studio takes {Source.MAX} in one script's Source`
end

-- The text that runs, without what is only in the editor. Nil unless the plugin may read it, which takes script injection.
function Source.Read(script: any): string?
	local isReadable: boolean, text: any = pcall(function() return script.Source end)
	return if isReadable and type(text) == "string" then text else nil
end

-- Yields when `text` is long. Raises when Studio didn't take all of it.
function Source.Write(target: any, text: string)
	if #text <= Source.MAX then
		target.Source = text
		return
	end
	local ok: boolean, problem: any = pcall(function()
		(game:GetService("ScriptEditorService") :: any):UpdateSourceAsync(target, function(): string return text end)
		-- Studio may write line ends its own way.
		if string.gsub(target.Source, "\r", "") ~= string.gsub(text, "\r", "") then error("it kept something else", 0) end
	end)
	if not ok then
		error(`it is {Source.Sized(#text)}. UpdateSourceAsync, which takes more, failed: {problem}. Send less code, and large data in pieces`, 0)
	end
end

return Source
