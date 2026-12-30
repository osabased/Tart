// Stands in for `rojo`, so that no test publishes anything. ROJO_SAYS makes it fail with that.
import { appendFileSync } from "node:fs";

if (process.argv[2] === "--version") console.log(`Rojo ${process.env.ROJO_IS}`);
else {
	appendFileSync(process.env.ROJO_ASKED, `${JSON.stringify(process.argv.slice(2))}\n`);
	if (process.env.ROJO_SAYS) {
		console.error(`${process.env.ROJO_SAYS} ${process.argv.join(" ")}`);
		process.exitCode = 1;
	}
}
