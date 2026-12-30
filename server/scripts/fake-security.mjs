// Stands in for a Mac's `security`, with its Keychain in the file KEYCHAIN names.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { text } from "node:stream/consumers";

const items = existsSync(process.env.KEYCHAIN) ? JSON.parse(readFileSync(process.env.KEYCHAIN, "utf8")) : {};
const isTold = process.argv[2] === "-i";
const words = isTold ? (await text(process.stdin)).trim().split(" ") : process.argv.slice(2);
const option = (name) => words[words.indexOf(name) + 1];
const name = `${option("-s")} ${option("-a")}`;
if (words[0] === "add-generic-password") writeFileSync(process.env.KEYCHAIN, JSON.stringify({ ...items, [name]: option("-w") }));
else if (name in items) console.log(items[name]);
else process.exitCode = 44;
