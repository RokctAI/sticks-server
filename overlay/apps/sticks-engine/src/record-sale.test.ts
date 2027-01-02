import { describe, expect, it } from "vitest";
import { toolAsksInEveryMode, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { isDeferredTool } from "../../../packages/adapters/src/tools/builtin-tool-bridge.ts";
import { askWords, type Look } from "./ask-words.js";
import { NEW_WORK_TOOLS } from "./mailbox-check.js";
import type { GatewayCall } from "./plugin-tools.js";
import { problemOf } from "./pulsar-answer.js";
import { lookAtSale, type Money, PRODUCTS_IN_A_SALE, RECORD_SALE_CMD, RECORD_SALE_PATH, recordSale, type RecordSaleDeps, saleAsked, saleGuard, SALES_AT_ONCE } from "./record-sale.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";

const RAY = "ray@hub.test";
const WATER = "Spring water 1.5 L";
const TOLD = { what: "add", items: [{ product: WATER, qty: 3 }] };
const SALE = {
  sale: "ACC-SINV-2027-00001", customer: "", day: "2027-01-02", paid: "cash", total: 30, owed: 0, vat: 0, stock: [], new_customer: false, stock_left_alone: false,
  lines: [{ title: WATER, qty: 3, unit: "Nos", amount: 30 }],
};
const four = { ...SALE, sale: "ACC-SINV-2027-00000", total: 40, lines: [{ ...SALE.lines[0], qty: 4, amount: 40 }] };
const PAID: Money = {
  customer: "Sam", day: "2027-01-02", paid: "cash", amount: 70, payments: ["ACC-PAY-2027-00003"], left: 20,
  for: [{ sale: "ACC-SINV-2026-00091", day: "2026-12-30", what: "9 x Spring water 1.5 L", amount: 70, left: 20 }],
};
const WEEK = { what: "add", sales: [{ day: "2026-12-30", items: [{ product: WATER, qty: 4 }] }, { day: "2026-12-31", items: [{ product: WATER, qty: 3 }] }] };
const week = [{ ...four, day: "2026-12-30" }, { ...SALE, day: "2026-12-31" }];
const books = (more: Record<string, unknown>) => ({ business: "Helios Foundry", currency: "ZAR", today: "2027-01-02", ...more });

const asked: Array<{ stick: string; who: string | undefined; cmd: string; payload: Record<string, unknown> }> = [];
/** Pulsar, answering each call with the next of these, and with the last one from then on. */
const deps = (...answers: unknown[]): RecordSaleDeps => ({
  gateway: async (stick, who): Promise<GatewayCall> => async (cmd, payload) => {
    asked.push({ stick, who, cmd, payload });
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  },
  maySee: async () => ({ ok: true }),
  pause: async () => undefined,
});

describe("a Stick writes down a sale that it is told (agent queue item 1281)", () => {
  it("writes it for the person who told it, and says what it wrote in one short line", async () => {
    const r = await recordSale(deps(books({ sold: { ...SALE, stock: [{ title: WATER, left: 21 }] } })), "tanya", RAY, { ...TOLD, stick_id: "tanya" });
    expect(r).toMatchObject({ status: 200, body: { sale: SALE.sale, sold: [{ product: WATER, qty: 3, amount: 30 }], total: 30, currency: "ZAR", paid: "cash", left: [{ product: WATER, left: 21 }] } });
    expect(r.body.note).toContain("under 140 characters");
    expect(r.body.note).not.toContain("count");
    expect(asked.at(-1)).toMatchObject({ stick: "tanya", who: RAY, cmd: RECORD_SALE_CMD, payload: { what: "add", sale: { items: TOLD.items, paid: "cash" } } });
    expect(String(asked.at(-1)!.payload.once)).toMatch(/^[0-9a-f-]{36}$/);
    expect((await recordSale(deps(books({ sold: { ...SALE, stock_left_alone: true } })), "tanya", RAY, TOLD)).body.note).toContain("count it again");
  });

  it("corrects one and takes one back by its number", async () => {
    expect(await recordSale(deps(books({ sold: SALE, was: four })), "tanya", RAY, { ...TOLD, what: "correct", sale: four.sale })).toMatchObject({ status: 200, body: { sale: SALE.sale, total: 30 } });
    expect(asked.at(-1)!.payload).toMatchObject({ what: "correct", sale: { sale: four.sale, items: TOLD.items } });
    expect(await recordSale(deps(books({ was: four })), "tanya", RAY, { what: "take_back", sale: four.sale, items: [] })).toMatchObject({ status: 200, body: { taken_back: { sale: four.sale, total: 40 } } });
    expect(asked.at(-1)!.payload).toMatchObject({ what: "take_back", sale: { sale: four.sale } });
  });

  it("writes down money for what was owed, and takes that alone back", async () => {
    const r = await recordSale(deps(books({ payment: PAID })), "tanya", RAY, { what: "payment", customer: "Sam", amount: 70 });
    expect(r).toMatchObject({ status: 200, body: { payment: { customer: "Sam", amount: 70, currency: "ZAR", paid: "cash", payments: PAID.payments, still_owed_by_them: 20, for: [{ sale: "ACC-SINV-2026-00091", amount: 70, still_owed: 20 }] } } });
    expect(r.body.note).toContain("under 140 characters");
    expect(asked.at(-1)!.payload).toMatchObject({ what: "payment", sale: { customer: "Sam", amount: 70, paid: "cash" } });
    expect(await recordSale(deps(books({ payment_was: { ...PAID, left: 90 } })), "tanya", RAY, { what: "take_back", payment: "ACC-PAY-2027-00003" })).toMatchObject({ status: 200, body: { payment_taken_back: { amount: 70, still_owed_by_them: 90 } } });
    expect(asked.at(-1)!.payload).toMatchObject({ what: "take_back", sale: { payment: "ACC-PAY-2027-00003" } });
    // an answer about something else, or a half one, is no answer
    for (const said of [{ sold: SALE }, { payment: { ...PAID, for: [] } }, { payment: { ...PAID, amount: "much" } }]) expect((await recordSale(deps(books(said)), "tanya", RAY, { what: "payment", customer: "Sam" })).status).toBe(503);
    expect((await recordSale(deps(books({ sold: { ...SALE, total: 120, owed: 70 } })), "tanya", RAY, { ...TOLD, received: 50, customer: "Sam" })).body).toMatchObject({ total: 120, still_owed: 70, paid: "cash" });
    expect(asked.at(-1)!.payload).toMatchObject({ sale: { received: 50, customer: "Sam" } });
  });

  it("reads what the call says of a payment", () => {
    expect(saleAsked({ what: "payment", customer: "Sam", amount: "70", paid: "bank", day: "2027-01-01", items: [{}] })).toEqual({ what: "payment", sale: { customer: "Sam", amount: 70, paid: "bank", day: "2027-01-01" } });
    expect(saleAsked({ what: "payment", sale: "INV-1", everything: "true" })).toEqual({ what: "payment", sale: { sale: "INV-1", everything: true, paid: "cash" } });
    expect(saleAsked({ what: "take_back", payment: "PAY-1", sale: "INV-1" })).toEqual({ what: "take_back", sale: { payment: "PAY-1" } });
    for (const amount of ["1,200", -3, 0, 1.005]) expect(saleAsked({ what: "payment", customer: "Sam", amount })).toContain("plain number");
    expect(saleAsked({ what: "payment", customer: "Sam", paid: "later" })).toContain("how it was paid");
    expect(saleAsked({ ...TOLD, received: "half" })).toContain("plain number");
  });

  it("asks again under the same name when no answer came, so that it is written once", async () => {
    const from = asked.length;
    for (const gone of [new Error("fetch failed"), { status: "error", message: "HTTP 502" }, null]) {
      expect((await recordSale(deps(gone, books({ sold: SALE })), "tanya", RAY, TOLD)).status).toBe(200);
      const [first, second] = asked.slice(-2);
      expect(second!.payload).toEqual(first!.payload);
    }
    expect(asked.length - from).toBe(6);
    const unsure = await recordSale(deps(new Error("fetch failed")), "tanya", RAY, TOLD);
    expect(unsure).toMatchObject({ status: 503 });
    expect(unsure.body.error).toContain("isn't sure");
    expect(unsure.body.error).not.toContain("Nothing was written down");
  });

  it("says plainly when nothing was written down, in Pulsar's own words", async () => {
    const refused = { status: "error", message: "Whoever asked may not do this with sales. Ask the owner of the business." };
    const all = [
      await recordSale(deps({ problem: "There is no product called “bottles” here. There is: Spring water 1.5 L." }), "tanya", RAY, TOLD),
      await recordSale(deps(refused), "tanya", RAY, TOLD),
      await recordSale({ ...deps(null), gateway: async () => undefined }, "tanya", RAY, TOLD),
      await recordSale(deps(books({ sold: SALE })), "tanya", undefined, TOLD),
      await recordSale({ ...deps(books({ sold: SALE })), maySee: async () => ({ ok: false, message: "Your job does not include invoices and payments." }) }, "tanya", RAY, TOLD),
      await recordSale(deps(books({ sold: SALE })), "tanya", RAY, { what: "add" }),
    ];
    expect(all.map((r) => r.status)).toEqual([400, 400, 503, 403, 403, 400]);
    for (const r of all) expect(r.body.error).toContain("Nothing was written down.");
    expect(all[0]!.body.error).toContain("There is: Spring water");
    expect(all[1]!.body.error).toContain("Ask the owner");
    expect([problemOf(refused), problemOf({ status: "ok" }), problemOf(null), problemOf("words")]).toEqual([refused.message, "", "", ""]);
  });

  it("reads what the call says, and takes no amount that can be read two ways", () => {
    expect(saleAsked({ items: [{ product: " Ice ", qty: "2", price: "25", total: 50, cost: 3 }], paid: "later", customer: "Sam", new_customer: true, day: "2027-01-01" })).toEqual({
      what: "add",
      sale: { items: [{ product: "Ice", qty: 2, price: 25 }], paid: "later", customer: "Sam", new_customer: true, day: "2027-01-01" },
    });
    expect(saleAsked({ what: "add", items: [{ product: "Ice", total: 25, not_listed: true }] })).toEqual({ what: "add", sale: { items: [{ product: "Ice", qty: 1, total: 25, not_listed: true }], paid: "cash" } });
    for (const price of ["1,200", "R12", -3, 1.005]) expect(saleAsked({ items: [{ product: "Ice", qty: 1, price }] })).toContain("plain number");
    for (const qty of [0, -1, "two"]) expect(saleAsked({ items: [{ product: "Ice", qty }] })).toContain("plain number");
    expect(saleAsked({ items: [{ product: "Ice", qty: 3, price: 10, total: 25 }] })).toContain("don't fit");
    expect(saleAsked({ items: [{ product: "Ice", qty: 1 }], paid: "shells" })).toContain("how it was paid");
    expect(saleAsked({ items: [{ product: "Ice", qty: 1 }], day: "yesterday" })).toContain("2027-01-02");
    expect(saleAsked({ items: Array.from({ length: PRODUCTS_IN_A_SALE + 1 }, () => ({ product: "Ice", qty: 1 })) })).toContain("in parts");
    for (const body of [{ what: "delete" }, {}, { items: "Ice" }, { items: [{}] }]) expect(typeof saleAsked(body)).toBe("string");
  });

  it("writes several down in one go (agent queue item 1292)", async () => {
    const r = await recordSale(deps(books({ sales: week })), "tanya", RAY, WEEK);
    expect(r).toMatchObject({ status: 200, body: { count: 2, total: 70, currency: "ZAR", sales: [{ sale: four.sale, day: "2026-12-30", total: 40 }, { sale: SALE.sale, day: "2026-12-31", total: 30 }] } });
    expect(r.body.note).toContain("Don't list them");
    expect(asked.at(-1)!.payload).toMatchObject({ what: "add", sale: { sales: [{ day: "2026-12-30", items: [{ product: WATER, qty: 4 }], paid: "cash" }, { day: "2026-12-31", items: [{ product: WATER, qty: 3 }], paid: "cash" }] } });
    // an answer that misses one, or that is about one sale, is no answer
    for (const said of [{ sales: week.slice(1) }, { sold: SALE }, { sales: [week[0], { ...week[1], total: "much" }] }]) expect((await recordSale(deps(books(said)), "tanya", RAY, WEEK)).status).toBe(503);
  });

  it("reads several in one call, and says which one is wrong", () => {
    const one = { items: [{ product: "Ice", qty: 2 }] };
    expect(saleAsked({ sales: [{ ...one, day: "2027-01-01" }, { ...one, paid: "later", customer: "Sam", new_customer: true }], paid: "bank", items: [] })).toEqual({
      what: "add",
      sale: { sales: [{ items: [{ product: "Ice", qty: 2 }], paid: "bank", day: "2027-01-01" }, { items: [{ product: "Ice", qty: 2 }], paid: "later", customer: "Sam", new_customer: true }] },
    });
    expect(saleAsked({ what: "add", sales: [{ ...one, day: "2027-01-01" }] })).toEqual(saleAsked({ ...one, day: "2027-01-01" })); // one is one
    expect(saleAsked({ sales: [], ...one })).toEqual(saleAsked(one));
    expect(saleAsked({ sales: [one, { ...one, day: "yesterday" }] })).toContain("Sale 2 of 2 (yesterday): The day has to look like");
    expect(saleAsked({ sales: [{ items: [{ product: "Ice", qty: "two" }] }, one] })).toContain("Sale 1 of 2: How many");
    expect(saleAsked({ sales: [one, "Ice"] })).toContain("Sale 2 of 2: Say what was sold");
    expect(saleAsked({ sales: [one, one], ...one })).toContain("not both");
    expect(saleAsked({ what: "correct", sale: "INV-1", sales: [one, one] })).toContain("Sale 1 of 2: say which sale it corrects");
    expect(saleAsked({ sales: Array.from({ length: SALES_AT_ONCE + 1 }, () => one) })).toContain("in parts");
  });

  it("puts several right in one go (agent queue item 1294)", async () => {
    const right = [{ sale: "INV-1", day: "2026-12-30", items: [{ product: WATER, qty: 4 }] }, { sale: "INV-2", day: "2026-12-31", items: [{ product: WATER, qty: 3 }] }];
    const were = [SALE, four].map((s, n) => ({ ...s, sale: `INV-${n + 1}`, day: week[n]!.day }));
    const r = await recordSale(deps(books({ sales: week, were })), "tanya", RAY, { what: "correct", sales: right });
    expect(r).toMatchObject({ status: 200, body: { count: 2, total: 70, in_place_of: ["INV-1", "INV-2"] } });
    expect(r.body.note).toContain("put right");
    expect(asked.at(-1)!.payload).toMatchObject({ what: "correct", sale: { sales: [{ sale: "INV-1", day: "2026-12-30", paid: "cash" }, { sale: "INV-2" }] } });
    const back = await recordSale(deps(books({ were })), "tanya", RAY, { what: "take_back", sales: ["INV-1", { sale: "INV-2", items: [] }] });
    expect(back).toMatchObject({ status: 200, body: { count: 2, total: 70, taken_back: [{ sale: "INV-1" }, { sale: "INV-2" }] } });
    expect(asked.at(-1)!.payload).toMatchObject({ what: "take_back", sale: { sales: [{ sale: "INV-1" }, { sale: "INV-2" }] } });
    // half an answer, or one about something else, is no answer
    for (const said of [{ sales: week }, { were }, { sales: week, were: were.slice(1) }]) expect((await recordSale(deps(books(said)), "tanya", RAY, { what: "correct", sales: right })).status).toBe(503);
    expect((await recordSale(deps(books({ sales: week, were })), "tanya", RAY, { what: "take_back", sales: ["INV-1", "INV-2"] })).status).toBe(503);
    expect(saleAsked({ what: "take_back", sales: ["INV-1"] })).toEqual({ what: "take_back", sale: { sale: "INV-1" } }); // one is one
    expect(saleAsked({ what: "correct", sales: [right[0]] })).toEqual({ what: "correct", sale: { sale: "INV-1", day: "2026-12-30", items: [{ product: WATER, qty: 4 }], paid: "cash" } });
    expect(saleAsked({ what: "take_back", sales: ["INV-1", {}] })).toContain("needs its number");
    expect(saleAsked({ what: "take_back", sales: Array.from({ length: SALES_AT_ONCE + 1 }, (_, n) => `INV-${n}`) })).toContain("in parts");
  });

  it("sells at the wholesale price when the person calls it that, and says what has none", async () => {
    expect(saleAsked({ ...TOLD, wholesale: true })).toMatchObject({ sale: { wholesale: true } });
    expect(saleAsked({ ...TOLD, wholesale: false })).not.toHaveProperty("sale.wholesale");
    expect(saleAsked({ ...WEEK, wholesale: true })).toMatchObject({ sale: { sales: [{ wholesale: true }, { wholesale: true }] } });
    const sold = { ...SALE, total: 24, wholesale: true };
    const r = await recordSale(deps(books({ sold })), "tanya", RAY, { ...TOLD, wholesale: true });
    expect(asked.at(-1)!.payload).toMatchObject({ sale: { wholesale: true } });
    expect(r.body).toMatchObject({ total: 24, wholesale: true });
    expect(r.body.note).not.toContain("normal price");
    const some = await recordSale(deps(books({ sold: { ...sold, at_normal_price: ["Ice"] } })), "tanya", RAY, { ...TOLD, wholesale: true });
    expect(some.body.note).toContain("No wholesale price is set for Ice, so it sells at its normal price.");
    const several = await recordSale(deps(books({ sales: week.map((s) => ({ ...s, at_normal_price: ["Ice", WATER] })) })), "tanya", RAY, { ...WEEK, wholesale: true });
    expect(several.body.note).toContain(`No wholesale price is set for Ice, ${WATER}, so these sell at their normal price.`);
  });

  it("reaches every Stick and asks each time", () => {
    expect(hiddenStickTools(new Set())).not.toContain("record_sale");
    expect(stickToolRequest("record_sale", TOLD, { stickId: "s", threadId: "t" }, new Set())).toMatchObject({ method: "POST", path: RECORD_SALE_PATH, body: TOLD });
    expect([isDeferredTool("record_sale"), toolRequiresApproval("record_sale", false), toolAsksInEveryMode("record_sale"), toolResultTaintsRun("record_sale")]).toEqual([true, true, true, false]);
    expect(NEW_WORK_TOOLS).toContain("record_sale");
  });

  describe("its card", () => {
    const look = (answer: unknown): Look => async (tool, args) => (tool === "sale_look" ? lookAtSale(deps(answer), "tanya", RAY, args) : undefined);
    const card = (args: Record<string, unknown>, answer: unknown) => askWords({ tool: "record_sale", args, text: "Allow Record sale?", detail: "", reason: "", stick: "tanya", thread: "t", run: "r" }, look(answer));

    it("says what was sold, for how much and how it was paid, and writes nothing for it", async () => {
      const c = await card(TOLD, books({ sold: SALE }));
      expect(c.text).toBe("Write down 3 x Spring water 1.5 L, R30.00 cash?\n\nIn the books of Helios Foundry.");
      expect(c).toMatchObject({ yes: true, about: "Write down 3 x Spring water 1.5 L, R30.00 cash" });
      expect(asked.at(-1)!.payload).toMatchObject({ look: 1 });
      expect(asked.at(-1)!.payload).not.toHaveProperty("once");
    });

    it("names who owes it, another day, the VAT and a count that is behind", async () => {
      const owed = { ...SALE, customer: "Sam", new_customer: true, paid: "later", day: "2027-01-01", vat: 3.91, stock_left_alone: true };
      expect((await card({ ...TOLD, paid: "later", customer: "Sam" }, books({ sold: owed }))).text).toBe(
        "Write down 3 x Spring water 1.5 L to Sam, R30.00 still to be paid?\n\nSold on 1 January 2027.\nVAT of R3.91 is in it.\nSam is new among your customers.\nYour stock count holds fewer than that, so your stock stays as it is.\nIn the books of Helios Foundry.",
      );
    });

    it("lists several, each on a line of its own", async () => {
      const c = await card(TOLD, books({ sold: { ...SALE, paid: "bank", total: 80, lines: [...SALE.lines, { title: "Flour", qty: 2.5, unit: "Kg", amount: 50 }] } }));
      expect(c.text).toBe("Write down 2 products, R80.00 by card or EFT?\n\n- 3 x Spring water 1.5 L: R30.00\n- 2.5 kg Flour: R50.00\nIn the books of Helios Foundry.");
      expect(c.about).toBe("Write down 2 products, R80.00 by card or EFT: 3 x Spring water 1.5 L, 2.5 kg Flour");
    });

    it("shows what it was before, and what taking it back does", async () => {
      expect((await card({ ...TOLD, what: "correct", sale: four.sale }, books({ sold: SALE, was: four }))).text).toBe(
        "Correct the sale to 3 x Spring water 1.5 L, R30.00 cash?\n\nIt was 4 x Spring water 1.5 L, R40.00 cash.\nIn the books of Helios Foundry.",
      );
      expect((await card({ what: "take_back", sale: four.sale }, books({ was: four }))).text).toBe(
        "Take back the sale of 4 x Spring water 1.5 L, R40.00 cash?\n\nThe money comes off what you received. It stays in your books as cancelled.\nIn the books of Helios Foundry.",
      );
    });

    it("says when it is at the wholesale price, and what isn't", async () => {
      const sold = { ...SALE, total: 24, wholesale: true };
      expect((await card({ ...TOLD, wholesale: true }, books({ sold }))).text).toBe("Write down 3 x Spring water 1.5 L, R24.00 cash?\n\nAt your wholesale prices.\nIn the books of Helios Foundry.");
      expect((await card({ ...TOLD, wholesale: true }, books({ sold: { ...SALE, at_normal_price: [WATER] } }))).text).toContain("No wholesale price is set for Spring water 1.5 L, so it sells at its normal price.");
      expect((await card(WEEK, books({ sales: [{ ...week[0], wholesale: true }, week[1]] }))).text).toContain("R40.00 cash, wholesale\n");
    });

    it("says who paid, for what, and what they owe after it", async () => {
      const c = await card({ what: "payment", customer: "Sam", amount: 70 }, books({ payment: PAID }));
      expect(c.text).toBe("Write down that Sam paid R70.00 cash?\n\nFor 9 x Spring water 1.5 L, sold on 30 December 2026.\nSam still owes R20.00 after this.\nIn the books of Helios Foundry.");
      expect(c).toMatchObject({ yes: true, about: "Write down that Sam paid R70.00 cash" });
      const all = { ...PAID, paid: "bank", day: "2027-01-01", amount: 270, left: 0, for: [{ sale: "", day: "", what: "", amount: 200, left: 0 }, { ...PAID.for[0]!, left: 0 }] };
      expect((await card({ what: "payment", customer: "Sam", everything: true }, books({ payment: all }))).text).toBe(
        "Write down that Sam paid R270.00 by card or EFT?\n\n- R200.00 for what they owed before Sticks\n- R70.00 for 9 x Spring water 1.5 L, sold on 30 December 2026\nPaid on 1 January 2027.\nSam owes nothing after this.\nIn the books of Helios Foundry.",
      );
      expect((await card({ what: "take_back", payment: PAID.payments[0] }, books({ payment_was: PAID }))).text).toBe(
        "Take back the payment of R70.00 cash from Sam?\n\nFor 9 x Spring water 1.5 L, sold on 30 December 2026.\nIt is owed again. The payment stays in your books as cancelled.\nIn the books of Helios Foundry.",
      );
    });

    it("says what is paid now and what is still owed", async () => {
      const part = { ...SALE, customer: "Sam", total: 120, owed: 70, lines: [{ ...SALE.lines[0], qty: 12, amount: 120 }] };
      expect((await card({ ...TOLD, received: 50, customer: "Sam" }, books({ sold: part }))).text).toBe(
        "Write down 12 x Spring water 1.5 L to Sam, R120.00 with R50.00 of it paid cash?\n\nSam still owes R70.00.\nIn the books of Helios Foundry.",
      );
    });

    it("names every one of several with its day, and what they come to", async () => {
      const c = await card(WEEK, books({ sales: week }));
      expect(c.text).toBe("Write down 2 sales, R70.00 together?\n\n- 30 December 2026: 4 x Spring water 1.5 L, R40.00 cash\n- 31 December 2026: 3 x Spring water 1.5 L, R30.00 cash\nIn the books of Helios Foundry.");
      expect(c).toMatchObject({ yes: true, about: "Write down 2 sales, R70.00 together: 30 December 2026 to 31 December 2026" });
      const day = [
        { ...SALE, day: "2027-01-01", vat: 3.91, stock_left_alone: true },
        { ...SALE, day: "2027-01-01", vat: 3.91, customer: "Sam", new_customer: true, paid: "later", lines: [...SALE.lines, { title: "Flour", qty: 2.5, unit: "Kg", amount: 50 }], total: 80 },
      ];
      expect((await card(WEEK, books({ sales: day }))).text).toBe(
        "Write down 2 sales, R110.00 together?\n\n- 3 x Spring water 1.5 L, R30.00 cash\n- 3 x Spring water 1.5 L, 2.5 kg Flour to Sam, R80.00 still to be paid\nAll sold on 1 January 2027.\nVAT of R7.82 is in it.\nSam is new among your customers.\nYour stock count holds fewer than that, so your stock stays as it is for 1 of them.\nIn the books of Helios Foundry.",
      );
      expect((await card(WEEK, { problem: "Sale 2 of 2 (2026-12-31): There is no price for “Tea”." })).yes).toBe(false);
    });

    it("shows several as they will be beside what they were, and what taking them back does", async () => {
      const were = [{ ...SALE, day: "2026-12-30" }, { ...SALE, day: "2026-12-29", paid: "later", customer: "Sam" }];
      const ask = { what: "correct", sales: WEEK.sales.map((s, n) => ({ ...s, sale: `INV-${n}` })) };
      expect((await card(ask, books({ sales: week, were }))).text).toBe(
        "Correct 2 sales, R70.00 together?\n\n- 30 December 2026: 4 x Spring water 1.5 L, R40.00 cash. It was 3 x Spring water 1.5 L, R30.00 cash\n- 31 December 2026: 3 x Spring water 1.5 L, R30.00 cash. It was on 29 December 2026, 3 x Spring water 1.5 L to Sam, R30.00 still to be paid\nIn the books of Helios Foundry.",
      );
      const back = { what: "take_back", sales: ["INV-1", "INV-2"] };
      const c = await card(back, books({ were: week }));
      expect(c.text).toBe("Take back 2 sales, R70.00 together?\n\n- 30 December 2026: 4 x Spring water 1.5 L, R40.00 cash\n- 31 December 2026: 3 x Spring water 1.5 L, R30.00 cash\nThe money comes off what you received. They stay in your books as cancelled.\nIn the books of Helios Foundry.");
      expect(c).toMatchObject({ yes: true, about: "Take back 2 sales, R70.00 together: 30 December 2026 to 31 December 2026" });
      expect((await card(back, books({ were }))).text).toContain("The money comes off what you received, and what was still owed isn't owed any more.");
      expect((await card(back, books({ were: [were[1], were[1]] }))).text).toContain("Nobody owes it any more. They stay");
    });

    it("shows a whole month and still offers the yes", async () => {
      const days = Array.from({ length: SALES_AT_ONCE }, (_, n) => `2026-12-${String(n + 1).padStart(2, "0")}`);
      const c = await card({ what: "add", sales: days.map((day) => ({ day, items: TOLD.items })) }, books({ sales: days.map((day) => ({ ...SALE, day, customer: "Limpopo Valley Guest House", lines: [...SALE.lines, { title: "Spring water pack of 12", qty: 24, unit: "Nos", amount: 2040 }] })) }));
      expect(c.yes).toBe(true);
      expect(c.text).toContain("- 31 December 2026: ");
      const both = await card({ what: "correct", sales: days.map((day) => ({ sale: day, day, items: TOLD.items })) }, books({ sales: days.map((day) => ({ ...SALE, day })), were: days.map((day) => ({ ...four, day })) }));
      expect(both.yes).toBe(true);
    });

    it("offers no yes when it can't be worked out", async () => {
      for (const answer of [undefined, {}, new Error("down"), { problem: "There is no price for “Tea”." }, books({ sold: { ...SALE, total: "much" } }), books({ sold: SALE, was: four })]) expect((await card(TOLD, answer)).yes).toBe(false);
    });
  });

  it("turns back what can't be written down before anybody is asked", async () => {
    const at = (args: Record<string, unknown>, requestedBy: string | undefined = RAY) => ({ stick: "tanya", args, requestedBy });
    expect(await saleGuard(deps(books({ sold: SALE })), at(TOLD))).toBeUndefined();
    expect(await saleGuard(deps({ problem: "There is no price for “Tea”. Ask the person what it was sold for." }), at(TOLD))).toBe("There is no price for “Tea”. Ask the person what it was sold for. Nothing was written down. Nobody was asked either.");
    expect(await saleGuard(deps(books({ sold: SALE })), at(TOLD, ""))).toContain("only when a person of the business tells you");
  });
});
