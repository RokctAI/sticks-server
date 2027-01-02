// The website chat's own code (overlay/apps/sticks-engine/src/website-chat.ts) for the live talks in
// test_website_chat_talks.py. Reads one JSON request from stdin: {"ask": {...}, "name"} answers what the model gets,
// {"said": "..."} answers what the visitor would see.
import { readFileSync } from "node:fs";
const { instructions, readAnswer, readAsk, turns } = await import("../overlay/apps/sticks-engine/src/website-chat.ts");

const r = JSON.parse(readFileSync(0, "utf8"));
if (r.ask) {
  const a = readAsk(r.ask);
  console.log(JSON.stringify({ system: instructions({ ...a, name: r.name }), turns: turns(a.lines) }));
} else console.log(JSON.stringify(readAnswer(r.said) ?? null));
