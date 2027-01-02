// Runs a platform skill's own tool outside the engine, for the skill evals (tests/test_role_evals.py). Reads one JSON
// request from stdin: {"skill": "bbbee", "definition": true} answers the tool as a Stick sees it;
// {"skill": "bbbee", "today": "2026-12-25", "args": {...}} answers what the engine would, without making a file.
// {"draft": "...", "asked": "...", "told": [...], "tools": [...]} answers what the engine's look at a reply finds before a
// person has it (plain-answer.ts): the kinds of fault, and the note that has it written again.
// {"chat_style": true} answers how a Stick is told to write in a chat (chat-style.ts).
// {"seat": "directors.finance"} answers what that board member knows (board-knowledge.ts) in a South African company.
import { register } from "node:module";
import { readFileSync } from "node:fs";

// The engine's TypeScript names its neighbours .js, as its bundler wants: read the .ts beside it.
register(
  "data:text/javascript," +
    encodeURIComponent(
      `export async function resolve(s, c, next) {
         if (s.startsWith(".") && s.endsWith(".js")) { try { return await next(s.slice(0, -3) + ".ts", c); } catch {} }
         return next(s, c);
       }`,
    ),
);
const src = "../overlay/apps/sticks-engine/src";
const request = JSON.parse(readFileSync(0, "utf8"));
if (request.draft !== undefined) {
  const { faultsOf, draftNote, shopTalk } = await import(`${src}/plain-answer.ts`);
  const { uncalculatedNumbers } = await import(`${src}/number-guard.ts`);
  const tools = new Set(request.tools);
  const bad = { figures: uncalculatedNumbers(request.draft, request.told), talk: shopTalk(request.draft, request.asked, tools) };
  const kinds = faultsOf(bad, tools);
  process.stdout.write(JSON.stringify({ kinds, bad: kinds.length ? [...bad.figures, ...bad.talk] : undefined, note: kinds.length ? draftNote(bad) : "" }));
  process.exit(0);
}
if (request.chat_style) {
  process.stdout.write(JSON.stringify((await import(`${src}/chat-style.ts`)).CHAT_STYLE));
  process.exit(0);
}
const { PLATFORM_SKILLS } = await import(`${src}/skills.generated.ts`);

const TOOLS = {
  bbbee: async () => {
    const { BBBEE_TOOL, BbbeeError, readFacts, workOut } = await import(`${src}/bbbee.ts`);
    return {
      definition: BBBEE_TOOL,
      run(args, today, rules) {
        try {
          const answer = workOut(readFacts(args, rules), rules, today);
          return answer.result === "form" && answer.own_form ? { ...answer, file: "B-BBEE affidavit not signed.pdf", next: "Attach the file with attach_file. It is not signed: the person swears it in front of a commissioner of oaths." } : answer;
        } catch (error) {
          if (error instanceof BbbeeError) return { error: `${error.message} Nothing was made.` };
          throw error;
        }
      },
    };
  },
  "labour-law": async () => {
    const { LABOUR_TOOL, LabourError, labourFileName, paperReply, readPaper, workOutPaper } = await import(`${src}/labour-paper.ts`);
    return {
      definition: LABOUR_TOOL,
      run(args, today, rules) {
        try {
          const facts = readPaper(args);
          const answer = workOutPaper(facts, rules, today);
          return answer.result === "paper" ? paperReply(answer, labourFileName(answer.title, facts.text.employee, today)) : answer;
        } catch (error) {
          if (error instanceof LabourError) return { error: `${error.message} Nothing was made.` };
          throw error;
        }
      },
    };
  },
};

if (request.seat) {
  const { BOARD_KNOWLEDGE, seatKnowledge } = await import(`${src}/board-knowledge.ts`);
  const own = PLATFORM_SKILLS.find((s) => s.key === BOARD_KNOWLEDGE);
  const [board, seat] = request.seat.split(".");
  const za = { country: "ZA", countryName: "South Africa", currency: "ZAR", timeZone: "Africa/Johannesburg" };
  process.stdout.write(JSON.stringify(seatKnowledge(own.versions.find((v) => v.version === own.current).rules, board, seat, za)));
  process.exit(0);
}
const tool = await TOOLS[request.skill]();
const skill = PLATFORM_SKILLS.find((s) => s.key === request.skill);
const rules = skill.versions.find((v) => v.version === skill.current).rules;
process.stdout.write(JSON.stringify(request.definition ? tool.definition : tool.run(request.args, request.today, rules)));
