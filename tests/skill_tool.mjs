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
};

// A made-up business's books, for the supplier bills cases. "today" there is 25 December 2026.
const BOOKS = {
  Supplier: [
    { name: "Mokoena Steel", supplier_name: "Mokoena Steel (Pty) Ltd", tax_id: "4123456789", mobile_no: "015 534 0000" },
    { name: "Limpopo Packaging", supplier_name: "Limpopo Packaging" },
    { name: "Musina Fuel", supplier_name: "Musina Fuel CC" },
  ],
  "Purchase Invoice": [
    { name: "ACC-PINV-2026-00031", supplier: "Limpopo Packaging", supplier_name: "Limpopo Packaging", bill_no: "INV-0877", bill_date: "2026-12-10", due_date: "2026-12-27", grand_total: 7250, outstanding_amount: 7250, docstatus: 1, currency: "ZAR" },
    { name: "ACC-PINV-2026-00029", supplier: "Musina Fuel", supplier_name: "Musina Fuel CC", bill_no: "F-551", bill_date: "2026-12-01", due_date: "2026-12-20", grand_total: 3980.5, outstanding_amount: 3980.5, docstatus: 1, currency: "ZAR" },
    { name: "ACC-PINV-2026-00012", supplier: "Mokoena Steel", supplier_name: "Mokoena Steel (Pty) Ltd", bill_no: "MS-1987", bill_date: "2026-10-22", due_date: "2026-11-21", grand_total: 21000, outstanding_amount: 0, docstatus: 1, currency: "ZAR" },
  ],
  "Purchase Order": [{ name: "PUR-ORD-2026-00012", supplier: "Mokoena Steel", supplier_name: "Mokoena Steel (Pty) Ltd", grand_total: 18400, docstatus: 1, status: "To Receive and Bill", currency: "ZAR" }],
};
const MEETS = { "=": (a, b) => a == b, "<": (a, b) => a < b, "<=": (a, b) => a <= b, ">": (a, b) => a > b, like: (a, b) => String(a ?? "").toLowerCase().includes(b.replaceAll("%", "").toLowerCase()) };
TOOLS["supplier-bills"] = async () => {
  const { SUPPLIER_BILLS_TOOL, BillsError, readBills, workOut } = await import(`${src}/supplier-bills.ts`);
  const books = {
    find: async (doctype, filters) => BOOKS[doctype].filter((r) => filters.every(([f, op, v]) => MEETS[op](r[f], v))),
    bank: async (supplier, account) =>
      supplier === "Mokoena Steel"
        ? { result: account.replace(/\D/g, "") === "62001234471" ? "same" : "different", on_file: [{ bank: "FNB", ending: "4471", branch: "250655" }], branch_differs: false }
        : { result: "none_on_file", on_file: [], branch_differs: false },
  };
  return {
    definition: SUPPLIER_BILLS_TOOL,
    async run(args, today, rules) {
      try {
        return await workOut(readBills(args, rules), books, rules, today);
      } catch (error) {
        if (error instanceof BillsError) return { error: `${error.message} Nothing was checked.` };
        throw error;
      }
    },
  };
};

const request = JSON.parse(readFileSync(0, "utf8"));
const tool = await TOOLS[request.skill]();
const skill = PLATFORM_SKILLS.find((s) => s.key === request.skill);
const rules = skill.versions.find((v) => v.version === skill.current).rules;
process.stdout.write(JSON.stringify(request.definition ? tool.definition : await tool.run(request.args, request.today, rules)));
