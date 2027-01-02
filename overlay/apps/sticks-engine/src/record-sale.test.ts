import { describe, expect, it } from "vitest";
import { toolAsksInEveryMode, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { isDeferredTool } from "../../../packages/adapters/src/tools/builtin-tool-bridge.ts";
import { askWords, type Look } from "./ask-words.js";
import { NEW_WORK_TOOLS } from "./mailbox-check.js";
import type { GatewayCall } from "./plugin-tools.js";
import { problemOf } from "./pulsar-answer.js";
import { lookAtSale, PRODUCTS_IN_A_SALE, RECORD_SALE_CMD, RECORD_SALE_PATH, recordSale, type RecordSaleDeps, saleAsked, saleGuard } from "./record-sale.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";

const RAY = "ray@hub.test";
const WATER = "Spring water 1.5 L";
const TOLD = { what: "add", items: [{ product: WATER, qty: 3 }] };
const SALE = {
  sale: "ACC-SINV-2027-00001", customer: "", day: "2027-01-02", paid: "cash", total: 30, vat: 0, stock: [], new_customer: false, stock_left_alone: false,
  lines: [{ title: WATER, qty: 3, unit: "Nos", amount: 30 }],
};
const four = { ...SALE, sale: "ACC-SINV-2027-00000", total: 40, lines: [{ ...SALE.lines[0], qty: 4, amount: 40 }] };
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
