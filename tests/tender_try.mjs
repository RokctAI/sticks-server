// The tender tools' own code for the live try in test_tender_pack_talks.py, on the made-up tender of
// tender-pack.fixture.ts. First prints what the Stick gets: the engine's own prompt after Accept, and the tools as the
// patch names them. Then answers one JSON line {"tool","args"} at a time; {"heard": text} is what the owner wrote,
// {"files": dir} writes the packs there.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";

// The overlay's imports end in .js for its build. The upstream parts it names aren't in this repo: an empty stand-in takes
// their place, since nothing here fetches or starts a computer.
registerHooks({
  resolve(name, context, next) {
    if (name.includes("/packages/")) {
      const from = readFileSync(new URL(context.parentURL), "utf8");
      const names = [...from.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g)].filter((m) => m[2] === name).flatMap((m) => m[1].split(","));
      const code = names.map((n) => n.trim().split(" as ")[0]).filter((n) => n && !n.startsWith("type ")).map((n) => `export class ${n} {}`);
      return { url: `data:text/javascript,${encodeURIComponent(code.join(";"))}#${encodeURIComponent(name)}`, shortCircuit: true };
    }
    if (name.startsWith(".") && name.endsWith(".js") && !existsSync(new URL(name, context.parentURL))) name = name.replace(/\.js$/, ".ts");
    return next(name, context);
  },
});
const SRC = "../overlay/apps/sticks-engine/src/";
const { acceptedPrompt } = await import(`${SRC}tender-asks.ts`);
const { acme, bidDocument, RULES, SLUG, URL_BID, world } = await import(`${SRC}tender-pack.fixture.ts`);

const lines = ["0119-a-stick-plans-its-tender", "0150-a-stick-reads-its-tender-and-makes-the-pack"].flatMap((name) => {
  const patch = readFileSync(new URL(`../patches/${name}.patch`, import.meta.url), "utf8");
  const added = patch.split("+++ b/packages/adapters/src/tools/builtin-sticks.tool-definition.ts")[1].split("\ndiff --git")[0];
  return added.split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1));
});
const str = (description) => ({ type: "string", description });
const obj = (properties, required = []) => ({ type: "object", properties, required });
const kind = { type: "string", enum: ["tender", "grant"] };
const tools = new Function("str", "obj", "kind", `return [${lines.join("\n")}]`)(str, obj, kind);

const rules = [...RULES, ...JSON.parse(process.argv[2] ?? "[]")];
const w = world({ [URL_BID]: bidDocument(rules) });
w.heard.length = 0;
const brief = { name: "PROJ-0007", title: "Fibre link", source: SLUG, buyer: "Limpopo Works", number: "LDPW 12/2026", closes: "2027-01-18 11:00", briefing: "2027-01-06 10:00", documents: [{ title: "bid.pdf" }] };
console.log(JSON.stringify({ prompt: acceptedPrompt("tender", brief), tools }));

for await (const line of createInterface({ input: process.stdin })) {
  const { tool, args, files, heard } = JSON.parse(line);
  if (heard) {
    w.heard.push(heard);
    console.log("{}");
  } else if (files) {
    mkdirSync(files, { recursive: true });
    for (const [name, bytes] of Object.entries(w.put)) writeFileSync(join(files, name.split("/").pop()), bytes);
    console.log(JSON.stringify({ made: Object.keys(w.put).map((n) => n.split("/").pop()) }));
  } else console.log(JSON.stringify(await w.tools[tool.replace("tenders_", "")](acme, args)));
}
