// Runs a platform skill's own tool outside the engine, for the skill evals (tests/test_role_evals.py). Reads one JSON
// request from stdin: {"skill": "bbbee", "definition": true} answers the tool as a Stick sees it;
// {"skill": "bbbee", "today": "2026-12-25", "args": {...}} answers what the engine would, without making a file.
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

const request = JSON.parse(readFileSync(0, "utf8"));
const tool = await TOOLS[request.skill]();
const skill = PLATFORM_SKILLS.find((s) => s.key === request.skill);
const rules = skill.versions.find((v) => v.version === skill.current).rules;
process.stdout.write(JSON.stringify(request.definition ? tool.definition : tool.run(request.args, request.today, rules)));
