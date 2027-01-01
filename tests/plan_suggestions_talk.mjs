// The engine's own words for suggested answers (overlay/apps/sticks-engine/src/plan-suggestion-words.ts), for the live check in
// test_plan_suggestions_talks.py. Reads one JSON request from stdin: {"open", "known", "words"} answers the prompt, and with
// "said" what of the model's answer the owner would see.
import { readFileSync } from "node:fs";
const { readAsk, readSuggestions, suggestionPrompt } = await import("../overlay/apps/sticks-engine/src/plan-suggestion-words.ts");

const r = JSON.parse(readFileSync(0, "utf8"));
const { open, known } = readAsk(r);
console.log(JSON.stringify("said" in r ? readSuggestions(r.said, open, known, r.words) : suggestionPrompt(open, known, r.words)));
