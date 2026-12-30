--!strict

local Report = require("./loadPlugin")("Timeline/Report")

local Spec = {}

local SNAPSHOT = {
	values = { b = 2, a = 1 } :: { [string]: any },
	writes = {
		{ at = 100, from = "server", key = "a" },
		{ at = 100.1, from = "server", key = "a" },
		{ at = 100.5, from = "client 1", key = "b" },
	},
	notes = { "[server] tick", "[server] tick", "done" },
}

Spec["a passing run gives its values and output, and neither its write log nor the age of the playtest"] = function()
	local text = Report.Render({ passed = true, verdict = "assertion passed", returned = {}, snapshot = SNAPSHOT, reused = "90s old, 1 client" }, tostring)
	assert(
		text == "PASS -- assertion passed\nctx:\n  a = 1\n  b = 2\nnotes and output:\n  [server] tick x2\n  done",
		text
	)
end

Spec["a failing run adds what was written when, and that the playtest was open already"] = function()
	local text = Report.Render({ passed = false, verdict = "server failed", returned = {}, snapshot = SNAPSHOT, reused = "90s old, 1 client" }, tostring)
	assert(string.find(text, "\nwrites: +0.00s server a x2, +0.50s client 1 b\n", 1, true), text)
	assert(string.find(text, "\nran in the playtest that was open already (90s old, 1 client)", 1, true), text)
end

Spec["a run nothing judged is done, and what its events returned comes first"] = function()
	local returned = { { name = "tap", value = 3 }, { name = "client 1 at 0.5s", value = 4 } }
	local text = Report.Render({ returned = returned, snapshot = SNAPSHOT }, tostring)
	assert(string.find(text, "DONE\nreturned:\n  tap = 3\n  client 1 at 0.5s = 4\nctx:", 1, true) == 1 and not string.find(text, "writes:", 1, true), text)
end

return Spec
