// The engine's own words of "Instant support" (overlay/apps/sticks-engine/src/stick-help-words.ts), for the live check in
// test_instant_support_talks.py. Reads one JSON request from stdin: {"role", "lines", "line", "skills"} answers what our support
// is asked; {"said", "owner"} answers the advice in a model's answer and what the Stick would be told, or null.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({ resolve: (name, context, next) => next(name.startsWith("./") && context.parentURL?.endsWith(".ts") ? name.replace(/\.js$/, ".ts") : name, context) });
const { adviceIn, stickPrompt, supportPrompt } = await import("../overlay/apps/sticks-engine/src/stick-help-words.ts");

const r = JSON.parse(readFileSync(0, "utf8"));
if (!("said" in r)) console.log(JSON.stringify(supportPrompt({ ...r, mark: "chat-7f3a9c51" })));
else {
  const advice = adviceIn(r.said);
  console.log(JSON.stringify(advice ? { ...advice, told: stickPrompt(advice, r.owner) } : null));
}
