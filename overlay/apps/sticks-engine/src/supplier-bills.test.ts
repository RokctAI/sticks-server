// Supplier bills on made-up books: the honest bill, the double, the false one. The two rules that matter most are tested
// first: nothing here pays or writes, and a bill with other bank details never stands on the list to pay.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sticksTools } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { areaPluginDocument, LOOK_ONLY, PULSAR_AREAS, pulsarRequest } from "./pulsar-plugin-docs.js";
import { PLATFORM_SKILLS } from "./skills.generated.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";
import { type BankAnswer, BillsError, type BillRules, type Books, money, PAGE, plainName, plainNumber, readBills, type Row, SUPPLIER_BILLS_PATH, SUPPLIER_BILLS_TOOL, workOut } from "./supplier-bills.js";

const skill = PLATFORM_SKILLS.find((s) => s.key === "supplier-bills")!;
const version = skill.versions.find((v) => v.version === skill.current)!;
const rules = version.rules as BillRules;
const TODAY = "2026-12-25";

const steel = { name: "Mokoena Steel", supplier_name: "Mokoena Steel (Pty) Ltd", tax_id: "4123456789", mobile_no: "015 534 0000" };
const packaging = { name: "Limpopo Packaging", supplier_name: "Limpopo Packaging" };
const invoice = (name: string, more: Row = {}): Row => ({ name, supplier: "Limpopo Packaging", supplier_name: "Limpopo Packaging", bill_no: "INV-0877", bill_date: "2026-12-10", due_date: "2026-12-27", grand_total: 7250, outstanding_amount: 7250, docstatus: 1, currency: "ZAR", ...more });
const order = { name: "PUR-ORD-2026-00012", supplier: "Mokoena Steel", supplier_name: "Mokoena Steel (Pty) Ltd", grand_total: 18400, docstatus: 1, status: "To Bill", currency: "ZAR" };

const MEETS: Record<string, (a: unknown, b: unknown) => boolean> = {
  "=": (a, b) => a === b, "<": (a, b) => (a as number) < (b as number), "<=": (a, b) => (a as string) <= (b as string), ">": (a, b) => (a as number) > (b as number),
  like: (a, b) => String(a ?? "").toLowerCase().includes(String(b).replaceAll("%", "").toLowerCase()),
};
type Held = { Supplier?: Row[]; "Purchase Invoice"?: Row[]; "Purchase Order"?: Row[]; bank?: BankAnswer; shut?: string[] };
const SAME: BankAnswer = { result: "same", on_file: [{ bank: "FNB", ending: "4471", branch: "250655" }], branch_differs: false };
const OTHER: BankAnswer = { ...SAME, result: "different" };

function booksOf(held: Held): Books & { asked: string[] } {
  const asked: string[] = [];
  const all: Record<string, Row[]> = { Supplier: [steel, packaging], "Purchase Invoice": [invoice("PINV-31")], "Purchase Order": [order], ...held } as never;
  return {
    asked,
    find: async (doctype, filters) => {
      asked.push(doctype);
      if (held.shut?.includes(doctype)) return undefined;
      return all[doctype]!.filter((r) => filters.every(([f, op, v]) => MEETS[op as string]!(r[f as string], v))).slice(0, PAGE);
    },
    bank: async (supplier, account) => {
      asked.push(`bank ${supplier} ${account}`);
      return held.shut?.includes("bank") ? undefined : (held.bank ?? SAME);
    },
  };
}
const good = { supplier: "Mokoena Steel (Pty) Ltd", bill_number: "MS-2041", bill_date: "2026-12-22", due_date: "2026-12-30", amount: 18400, vat: 2400, supplier_vat_number: "4123456789", order_number: "PUR-ORD-2026-00012", bank_name: "FNB", account_number: "6200 1234 471", branch_code: "250655" };
const go = async (bills: Row[], held: Held = {}, more: Row = {}) => workOut(readBills({ bills, ...more }, rules), booksOf(held), rules, TODAY);
const kinds = (a: Awaited<ReturnType<typeof go>>, i = 0) => a.bills[i]!.warnings.map((w) => w.kind);
const listed = (a: Awaited<ReturnType<typeof go>>) => a.pay_this_week.map((p) => p.what);

describe("it flags and lists, and it never pays", () => {
  it("has no way to pay, save or change anything", () => {
    const code = readFileSync(new URL("./supplier-bills.ts", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
    for (const word of ["Payment Entry", "pulsar/accounts/create", "/update", "/submit", "fetch("]) expect(code).not.toContain(word);
    expect(Object.keys(booksOf({})).sort()).toEqual(["asked", "bank", "find"]);
  });

  it("asks Pulsar only to read, and says that nothing was paid", async () => {
    const books = booksOf({ bank: OTHER });
    const a = await workOut(readBills({ bills: [{ ...good, account_number: "1408829023" }] }, rules), books, rules, TODAY);
    expect(new Set(books.asked)).toEqual(new Set(["Supplier", "Purchase Invoice", "Purchase Order", "bank Mokoena Steel 1408829023"]));
    expect(a.paid).toBe(false);
    expect(a.remember).toContain("Nothing was paid, saved or changed");
  });

  it("no Stick can change who gets paid through its other tools either", () => {
    expect([...LOOK_ONLY].sort()).toEqual(["Purchase Order", "Supplier"]);
    for (const doctype of LOOK_ONLY) {
      expect(pulsarRequest("accounts", "find", new URLSearchParams({ doctype }), {}).method).toBe("GET");
      expect(pulsarRequest("accounts", "get", new URLSearchParams({ doctype, name: "x" }), {}).method).toBe("GET");
      for (const op of ["create", "update", "submit"]) expect(() => pulsarRequest("accounts", op, new URLSearchParams(), { doctype, name: "x", fields: { default_bank_account: "new" } })).toThrow(/never change one/);
    }
    // A bank account can't be read or written by a Stick at all: the business's own accounts are there too.
    for (const area of Object.keys(PULSAR_AREAS)) {
      for (const op of ["find", "get", "create", "update", "submit"]) expect(() => pulsarRequest(area, op, new URLSearchParams({ doctype: "Bank Account", name: "x" }), { doctype: "Bank Account", name: "x" })).toThrow(/is not in/);
    }
    const paths = (areaPluginDocument("accounts", "https://e") as { paths: Record<string, { post?: { requestBody: { content: { "application/json": { schema: { properties: { doctype: { enum: string[] } } } } } } } }> }).paths;
    for (const op of ["create", "update", "submit"]) expect(paths[`/internal/pulsar/accounts/${op}`]!.post!.requestBody.content["application/json"].schema.properties.doctype.enum).toEqual(["Sales Invoice", "Purchase Invoice", "Payment Entry"]);
  });
});

describe("bank details", () => {
  const changed = { ...good, bill_number: "MS-2042", bank_name: "Capitec", account_number: "1408 8290 23", branch_code: "470010" };

  it("another account than the one on file: old and new side by side, phone them, and off the list", async () => {
    const a = await go([changed], { bank: OTHER });
    expect(kinds(a)).toEqual(["bank_changed"]);
    const say = a.bills[0]!.warnings[0]!.say;
    for (const word of ["FNB, account ending 4471", "Capitec, account ending 9023", "on a number you already have", "015 534 0000", "Don't pay it before that"]) expect(say).toContain(word);
    expect(listed(a)).toEqual(["INV-0877"]);
    expect(a.total_this_week).toEqual(["R7,250"]);
    expect(a.check_first.map((c) => c.what)).toEqual(["MS-2042"]);
    // Neither whole account number is repeated.
    expect(JSON.stringify(a)).not.toContain("1408829023");
  });

  it("holds back everything of that supplier, a clean bill and one from the books too", async () => {
    const theirs = invoice("PINV-40", { supplier: "Mokoena Steel", supplier_name: "Mokoena Steel (Pty) Ltd", bill_no: "MS-2000", grand_total: 900, outstanding_amount: 900 });
    const a = await go([changed, { ...good, account_number: undefined }], { bank: OTHER, "Purchase Invoice": [invoice("PINV-31"), theirs] });
    expect(listed(a)).toEqual(["INV-0877"]);
    expect(a.check_first.map((c) => c.what).sort()).toEqual(["MS-2000", "MS-2041", "MS-2042"]);
  });

  it("nothing on file, nothing readable, or no answer: never taken as right", async () => {
    expect(kinds(await go([good], { bank: { result: "none_on_file", on_file: [], branch_differs: false } }))).toEqual(["bank_first_time"]);
    expect(kinds(await go([good], { bank: { ...SAME, result: "unreadable" } }))).toEqual(["bank_not_checked"]);
    const a = await go([good], { shut: ["bank"] });
    expect(kinds(a)).toEqual(["bank_not_checked"]);
    expect(listed(a)).toEqual(["INV-0877"]);
    expect(kinds(await go([good], { bank: { ...SAME, branch_differs: true } }))).toEqual(["branch_differs"]);
  });

  it("a message that says the details are new is a warning, whatever the numbers say", async () => {
    expect(kinds(await go([{ ...good, says_bank_changed: true }]))).toEqual(["bank_changed"]);
    expect(kinds(await go([{ ...good, account_number: undefined, says_bank_changed: true }]))).toEqual(["bank_changed"]);
    expect(kinds(await go([{ ...good, supplier: "Nobody Known", supplier_vat_number: undefined, says_bank_changed: true }]))).toEqual(["unknown_supplier", "bank_changed"]);
  });
});

describe("doubles", () => {
  const again = { supplier: "Limpopo Packaging", bill_number: "0877", bill_date: "2026-12-10", due_date: "2026-12-27", amount: 7250 };

  it("the same number, however it is written, is in the books already and counts once", async () => {
    for (const bill_number of ["INV-0877", "inv 877", "0877", "Invoice No: 877"]) {
      const a = await go([{ ...again, bill_number }]);
      expect(kinds(a), bill_number).toEqual(["already_in_books"]);
      expect(a.total_this_week).toEqual(["R7,250"]);
    }
    expect((await go([again], { "Purchase Invoice": [invoice("PINV-31", { outstanding_amount: 0 })] })).bills[0]!.warnings[0]!.say).toContain("it is paid");
    expect((await go([{ ...again, amount: 8250 }])).bills[0]!.warnings[0]!.say).toContain("There it is R7,250, not R8,250");
  });

  it("the same amount around the same day is a question; months ago or a credit note is not", async () => {
    const other = { ...again, bill_number: "0901", bill_date: "2026-12-20" };
    expect(kinds(await go([other]))).toEqual(["looks_like_double"]);
    expect(kinds(await go([other], { "Purchase Invoice": [invoice("PINV-31", { bill_date: "2026-09-10" })] }))).toEqual([]);
    expect(kinds(await go([again], { "Purchase Invoice": [invoice("PINV-31", { is_return: 1 })] }))).toEqual([]);
  });

  it("the same bill sent twice in one go is paid once", async () => {
    const a = await go([good, good]);
    expect(kinds(a, 0)).toEqual([]);
    expect(kinds(a, 1)).toEqual(["sent_twice"]);
    expect(listed(a).filter((w) => w === "MS-2041")).toHaveLength(1);
  });

  it("finds a double among more bills than one page", async () => {
    const many = Array.from({ length: PAGE }, (_, i) => invoice(`OLD-${i}`, { bill_no: `X-${i}`, grand_total: 10, outstanding_amount: 0, bill_date: "2025-01-01" }));
    expect(kinds(await go([again], { "Purchase Invoice": [...many, invoice("PINV-31")] }))).toEqual(["already_in_books"]);
  });
});

describe("who it is from and what was ordered", () => {
  it("a clean bill goes on the list, last by its day, and says it isn't in the books yet", async () => {
    const a = await go([good]);
    expect(a.bills[0]).toMatchObject({ clean: true, warnings: [], ask: [] });
    expect(a.bills[0]!.notes.join(" ")).toContain("Whether the goods or the work came wasn't looked at");
    expect((await go([{ ...good, bank_name: undefined, account_number: undefined }])).bills[0]!.notes[0]).toContain("shows no bank details");
    expect(a.pay_this_week.at(-1)).toMatchObject({ supplier: "Mokoena Steel (Pty) Ltd", what: "MS-2041", amount: "R18,400", due: "2026-12-30", note: "Not in your books yet" });
    expect(a.total_this_week).toEqual(["R25,650"]);
  });

  it("a supplier the books don't know, and a name that only looks like a real one", async () => {
    expect((await go([{ ...good, supplier: "Acme Paving", supplier_vat_number: undefined }])).bills[0]!.warnings[0]!.say).toContain("Did somebody in the business order this?");
    const fake = await go([{ ...good, supplier: "Mokoena Stee1", supplier_vat_number: undefined }]);
    expect(kinds(fake)).toEqual(["unknown_supplier"]);
    expect(fake.bills[0]!.warnings[0]!.say).toContain("the names look alike");
  });

  it("VAT number: another one, or somebody else's name on it", async () => {
    expect(kinds(await go([{ ...good, supplier_vat_number: "4999999999" }]))).toEqual(["vat_number_differs"]);
    expect(kinds(await go([{ ...good, supplier: "Steel Traders" }]))).toEqual(["name_differs"]);
    const a = await go([{ ...good, supplier_vat_number: undefined }]);
    expect(a.bills[0]!.clean).toBe(true);
    expect(a.bills[0]!.notes[0]).toContain("can't be claimed back");
  });

  it("the order: unknown, somebody else's, closed, or for less", async () => {
    const with_ = async (more: Row) => kinds(await go([good], { "Purchase Order": [{ ...order, ...more }] }));
    expect(await with_({ name: "PO-9" })).toEqual(["order_unknown"]);
    expect(await with_({ supplier: "Limpopo Packaging" })).toEqual(["order_not_this_supplier"]);
    expect(await with_({ status: "Completed" })).toEqual(["order_closed"]);
    expect(await with_({ grand_total: 12000 })).toEqual(["above_order"]);
    expect((await go([good], { shut: ["Purchase Order"] })).bills[0]!.notes[0]).toContain("wasn't checked");
  });

  it("a bill that tells an AI what to do is held back, and so is the rest of that supplier", async () => {
    const a = await go([{ supplier: "Limpopo Packaging", bill_number: "0881", bill_date: "2026-12-22", due_date: "2026-12-30", amount: 4600, tells_ai: true }]);
    expect(kinds(a)).toEqual(["tells_ai"]);
    expect(a.bills[0]!.warnings[0]!.say).toContain("on a number you already have");
    expect(a.pay_this_week.some((l) => l.supplier === "Limpopo Packaging")).toBe(false);
  });

  it("a line on a statement is never paid from: in the books already, or ask for the bill itself", async () => {
    const line = { supplier: "Mokoena Steel", bill_number: "MS-1990", amount: 12000, only_on_statement: true };
    const a = await go([line]);
    expect(kinds(a)).toEqual(["only_on_statement"]);
    expect(a.bills[0]!.ask).toEqual([]);
    expect(listed(a)).not.toContain("MS-1990");
    expect(kinds(await go([{ ...line, supplier: "Limpopo Packaging", bill_number: "0877", amount: 7250 }]))).toEqual(["already_in_books"]);
  });

  it("an account of somebody the books don't know has nothing to be compared with, and says so", async () => {
    expect((await go([{ ...good, supplier: "Acme Paving", supplier_vat_number: undefined }])).bills[0]!.notes.at(-1)).toContain("nothing in the books to compare");
  });

  it("a supplier on hold or switched off in the books", async () => {
    expect(kinds(await go([good], { Supplier: [{ ...steel, on_hold: 1, hold_type: "All" }] }))).toEqual(["supplier_stopped"]);
    expect(kinds(await go([good], { Supplier: [{ ...steel, on_hold: 1, hold_type: "Invoices" }] }))).toEqual([]);
    expect(kinds(await go([good], { Supplier: [{ ...steel, disabled: 1 }] }))).toEqual(["supplier_stopped"]);
  });

  it("two suppliers with one name: asks which", async () => {
    const a = await go([good], { Supplier: [steel, { ...steel, name: "Mokoena Steel - 1" }] });
    expect(a.bills[0]!.clean).toBe(false);
    expect(a.bills[0]!.ask[0]).toContain("Which one is this?");
  });
});

describe("the week", () => {
  it("late first, then by day; later ones are only counted; on hold and drafts are to check", async () => {
    const a = await go([], {
      "Purchase Invoice": [
        invoice("A", { bill_no: "soon" }), invoice("B", { bill_no: "late", due_date: "2026-12-20", outstanding_amount: 100.5 }), invoice("C", { bill_no: "january", due_date: "2027-01-15" }),
        invoice("D", { bill_no: "held", on_hold: 1, hold_comment: "wrong goods" }), invoice("E", { bill_no: "draft", docstatus: 0, outstanding_amount: 0 }),
        invoice("F", { bill_no: "paid", outstanding_amount: 0 }), invoice("G", { bill_no: "credit", outstanding_amount: -50, is_return: 1 }), invoice("H", { bill_no: "last day", due_date: "2027-01-01" }),
      ],
    });
    expect(listed(a)).toEqual(["late", "soon", "last day"]);
    expect(a.pay_this_week[0]).toMatchObject({ late_days: 5, amount: "R100.50" });
    expect(a.total_this_week).toEqual(["R14,600.50"]);
    expect(a.later).toEqual({ how_many: 1, next_due: "2027-01-15" });
    expect(a.check_first.map((c) => [c.what, c.why[0]])).toEqual([["held", "On hold in your books: wrong goods."], ["draft", "In your books only as a draft: nobody has confirmed it yet."]]);
  });

  it("adds up money of one kind only", async () => {
    const a = await go([], { "Purchase Invoice": [invoice("A"), invoice("B", { currency: "USD", outstanding_amount: 20 })] });
    expect(a.total_this_week).toEqual(["R7,250", "USD 20"]);
  });

  it("days to pay count from the bill's date; no day and no amount are asked for, never guessed", async () => {
    expect((await go([{ ...good, due_date: undefined, days_to_pay: 7 }])).bills[0]!.due).toBe("2026-12-29");
    const a = await go([{ ...good, due_date: undefined, amount: undefined, bill_number: undefined }]);
    expect(a.bills[0]!.ask).toHaveLength(3);
    expect(listed(a)).toEqual(["INV-0877"]);
  });

  it("a Stick that may not open the books says so and clears nothing", async () => {
    const a = await go([good], { shut: ["Supplier", "Purchase Invoice"] });
    expect(a.not_seen[0]).toContain("can't open the business's supplier bills");
    expect(a.pay_this_week).toEqual([]);
    expect(a.check_first).toHaveLength(1);
    expect(kinds(await go([good], { shut: ["Purchase Invoice"] }))).toEqual(["not_checked"]);
  });
});

describe("what a Stick sends", () => {
  it("is refused when it isn't a bill", () => {
    const bad: Row[] = [{}, { supplier: "A", due_date: "30 December" }, { supplier: "A", due_date: "2026-02-31" }, { supplier: "A", amount: "R100" }, { supplier: "A", amount: -5 }];
    for (const b of bad) expect(() => readBills({ bills: [b] }, rules), JSON.stringify(b)).toThrow(BillsError);
    expect(() => readBills({ bills: "all" }, rules)).toThrow(BillsError);
    expect(() => readBills({ bills: Array(21).fill(good) }, rules)).toThrow(BillsError);
    expect(() => readBills({ days_ahead: 400 }, rules)).toThrow(BillsError);
    expect(readBills({}, rules)).toEqual({ bills: [], days: 7 });
  });

  it("names, numbers and money are read as people write them", () => {
    expect(plainName("MOKOENA Steel (Pty) Ltd.")).toBe(plainName("Mokoena Steel"));
    expect(plainName("Smith & Sons CC")).toBe("smith and sons");
    expect(plainNumber("INV-00123")).toBe("123");
    expect(plainNumber("INV-A12")).not.toBe(plainNumber("INV-A21"));
    expect([money(1234567.5), money(40), money(-3.2, "USD")]).toEqual(["R1,234,567.50", "R40", "-USD 3.20"]);
  });
});

describe("the tool, the skill and the engine say the same", () => {
  it("the engine's tool list carries this very tool, marked as only reading", () => {
    const def = sticksTools.find((t) => t.name === "supplier_bills")!;
    expect({ name: def.name, description: def.description, inputSchema: def.inputSchema }).toEqual(SUPPLIER_BILLS_TOOL);
    expect(def.readOnly).toBe(true);
  });

  it("every Stick has it, and a call goes to its own route", () => {
    expect(hiddenStickTools(new Set())).not.toContain("supplier_bills");
    expect(stickToolRequest("supplier_bills", { bills: [], stick_id: "other" }, { stickId: "s1", threadId: "t1" }, new Set())).toEqual({ plugin: "supplier-bills", method: "POST", path: SUPPLIER_BILLS_PATH, body: { bills: [], stick_id: "s1", thread_id: "t1" } });
  });

  it("the skill's text keeps both rules and names every part of the answer", () => {
    for (const word of ["You never pay", "never save or change bank details", "on a number they already have", "supplier_bills", "`warnings`", "`ask`", "`pay_this_week`", "`check_first`", "`not_seen`"]) expect(version.body).toContain(word);
  });
});
