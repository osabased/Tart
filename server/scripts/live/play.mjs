// Whether an agent can play by input.WalkTo, LookAt, Use and tart.Screen, on the player's own keys and mouse.

import { client } from "./studio.mjs";

const MOST_SCREEN = 1_000;
const WANTED = {
	used: /^1 in/,
	rung: /^1 in/,
	stuck: /^failed: .*input\.WalkTo: stopped at .* from Stage\.Safe: Stage\.Room\.Door is in the way, with the prompt "Unlock" \(off\)/,
	firstPerson: /^1 in/,
	looked: /^true in/,
	zoomedOut: /^Default in/,
	screen: /^you \(.*\nprompts: hold E 0\.4s "Open, Chest" \(.*\n.*120 coins \| \[Buy\].*\n.*Old chest \(/,
	changed: /\+\[Sold\]/,
};
const HIDDEN = /Hidden|Faded|Away|Behind the wall/;

export const play = {
	name: "play-as-a-player",
	seconds: 20,
	proves: "input.Use walks round a wall, turns the view and holds a prompt's key, also in first person, and clicks a ClickDetector; WalkTo names the door that stops it; tart.Screen has what the player can read and nothing else",
	async run({ studio }) {
		const answers = await studio.probe("play", { ...client(1), timeoutSeconds: 60 });
		const wrong = Object.entries(WANTED)
			.filter(([name, want]) => !want.test(answers[name] ?? ""))
			.map(([name, want]) => `${name} should match ${want.source}, was "${answers[name] ?? "never reached"}"`);
		const hidden = HIDDEN.exec(answers.screen ?? "");
		if (hidden) wrong.push(`the screen has "${hidden[0]}", which nobody can see`);
		if ((answers.screen ?? "").length > MOST_SCREEN) wrong.push(`the screen takes ${answers.screen.length} characters`);
		return { ok: wrong.length === 0, value: [...wrong, `screen: ${answers.screen?.length} characters`, ...["used", "rung", "firstPerson"].map((name) => `${name}: ${answers[name]}`)].join("; ") };
	},
};
