// A yes counts for a record as the card showed it (as-shown.ts, agent queue item 760).
import { describe, expect, it } from "vitest";
import { type AsShownDeps, changedSinceAsked, type Step } from "./as-shown.js";
import { type Args, askWords, finalStep, type Look } from "./ask-words.js";

type Block = Record<string, unknown>;

const INVOICE = {
  name: "INV-0142", doctype: "Sales Invoice", docstatus: 0, owner: "x", customer: "CUST-1", customer_name: "Sipho Nkosi", currency: "ZAR", grand_total: 2450, due_date: "2026-12-20",
  items: [{ item_name: "Service, December", qty: 1, amount: 2450 }],
};
const INVOICE_ARGS = { area: "accounts", doctype: "Sales Invoice", name: "INV-0142" };

/** Pulsar gives the record back for `pulsar_get`; nothing for anything else, or when there is no record. */
const reading = (record: Args | undefined): Look => async (tool) => (tool === "pulsar_get" && record ? { data: record } : undefined);

/** The card the run wrote when it asked, built the real way from the record as it was then. */
async function card(tool: string, args: Args, record: Args, answer = "allow"): Promise<Block> {
  const w = await askWords({ tool, args, text: "Allow Something?", detail: "", reason: "", stick: "s", thread: "t", run: "r1" }, reading(record));
  return { kind: "ask", approvalEffectId: "e1", about: w.about, answer, status: "answered" };
}

const at = (tool: string, args: Args, run = "r1"): Step => ({ stick: "s", thread: "t", run, tool, args });

/** The run's deps: its chat, and the record as Pulsar has it now (undefined: it can't be read). */
function deps(record: Args | undefined, chat: unknown[] = []) {
  const looked: string[] = [];
  let chatReads = 0;
  const d: AsShownDeps = {
    chat: async () => {
      chatReads += 1;
      return chat;
    },
    look: async (tool, args) => {
      looked.push(tool);
      return reading(record)(tool, args);
    },
  };
  return { d, looked, chatReads: () => chatReads };
}

describe("changedSinceAsked: a yes counts for the record as the card showed it", () => {
  it("lets an unchanged sales invoice go on", async () => {
    const { d } = deps(INVOICE, [[await card("pulsar_submit", INVOICE_ARGS, INVOICE)]]);
    expect(await changedSinceAsked(d, at("pulsar_submit", INVOICE_ARGS))).toBeUndefined();
  });

  it("refuses a changed customer, amount or currency, and the reply holds the card's line and the new one", async () => {
    const changes: [Args, string][] = [
      [{ customer_name: "Thandi Dlamini" }, "for Thandi Dlamini, R2,450.00"],
      [{ grand_total: 2600 }, "for Sipho Nkosi, R2,600.00"],
      [{ currency: "USD" }, "for Sipho Nkosi, USD 2,450.00"],
    ];
    for (const [changed, now] of changes) {
      const { d } = deps({ ...INVOICE, ...changed }, [[await card("pulsar_submit", INVOICE_ARGS, INVOICE)]]);
      const reply = await changedSinceAsked(d, at("pulsar_submit", INVOICE_ARGS));
      expect(reply).toContain('They said yes to: "Make sales invoice INV-0142 final: for Sipho Nkosi, R2,450.00".');
      expect(reply).toContain(`Now it is: "Make sales invoice INV-0142 final: ${now}".`);
    }
  });

  it("checks pulsar_update that makes a record final or cancels it the same way, and lets it go on when unchanged", async () => {
    const steps: [Args, string, string][] = [
      [{ ...INVOICE_ARGS, fields: { docstatus: 1 } }, "Make sales invoice INV-0142 final (for Sipho Nkosi, R2,450.00)", "Make sales invoice INV-0142 final (for Thandi Dlamini, R2,450.00)"],
      [{ ...INVOICE_ARGS, fields: { docstatus: 2 } }, "Cancel sales invoice INV-0142 (for Sipho Nkosi, R2,450.00)", "Cancel sales invoice INV-0142 (for Thandi Dlamini, R2,450.00)"],
    ];
    for (const [args, said, now] of steps) {
      const card1 = [[await card("pulsar_update", args, INVOICE)]];
      const same = deps(INVOICE, card1);
      expect(await changedSinceAsked(same.d, at("pulsar_update", args))).toBeUndefined();
      const changed = deps({ ...INVOICE, customer_name: "Thandi Dlamini" }, card1);
      const reply = await changedSinceAsked(changed.d, at("pulsar_update", args));
      expect(reply).toContain(`They said yes to: "${said}".`);
      expect(reply).toContain(`Now it is: "${now}".`);
    }
  });

  it("does nothing, and reads nothing, for an ordinary change, a create or an email", async () => {
    const steps: [string, Args][] = [
      ["pulsar_update", { ...INVOICE_ARGS, fields: { due_date: "2026-12-31" } }],
      ["pulsar_create", { doctype: "Sales Invoice", fields: { customer_name: "Thandi Dlamini", docstatus: 1 } }],
      ["email_send", { to: "zanele@example.com", subject: "Hi", body: "Hi" }],
    ];
    for (const [tool, args] of steps) {
      const { d, looked, chatReads } = deps({ ...INVOICE, customer_name: "Thandi Dlamini" }, [[await card("pulsar_submit", INVOICE_ARGS, INVOICE)]]);
      expect(await changedSinceAsked(d, at(tool, args))).toBeUndefined();
      expect(looked).toEqual([]);
      expect(chatReads()).toBe(0);
    }
  });

  it("refuses, saying it couldn't read the record, when Pulsar gives nothing back or fails", async () => {
    const chat = [[await card("pulsar_submit", INVOICE_ARGS, INVOICE)]];
    const gone = deps(undefined, chat);
    const failing: AsShownDeps = { chat: async () => chat, look: async () => { throw new Error("down"); } };
    for (const d of [gone.d, failing]) {
      expect(await changedSinceAsked(d, at("pulsar_submit", INVOICE_ARGS))).toContain("I couldn't read this record again just before the step, so it was not run");
    }
  });

  it("finds no card, or only a card of another record that starts the same, or one with no approval id: undefined, and no reading", async () => {
    const short = { ...INVOICE_ARGS, name: "INV-014" };
    const shortRecord = { ...INVOICE, name: "INV-014" };
    const noId = await card("pulsar_submit", INVOICE_ARGS, INVOICE);
    delete noId.approvalEffectId;
    const runs: [unknown[], Args][] = [
      [[], INVOICE_ARGS],
      [[[await card("pulsar_submit", INVOICE_ARGS, INVOICE)]], short],
      [[[await card("pulsar_submit", short, shortRecord)]], INVOICE_ARGS],
      [[[noId]], INVOICE_ARGS],
    ];
    for (const [chat, args] of runs) {
      const { d, looked } = deps({ ...INVOICE, customer_name: "Thandi Dlamini" }, chat as unknown[]);
      expect(await changedSinceAsked(d, at("pulsar_submit", args))).toBeUndefined();
      expect(looked).toEqual([]);
    }
  });

  it("gives no yes-check and no reading when the person said always", async () => {
    const { d, looked } = deps({ ...INVOICE, customer_name: "Thandi Dlamini" }, [[await card("pulsar_submit", INVOICE_ARGS, INVOICE, "always")]]);
    expect(await changedSinceAsked(d, at("pulsar_submit", INVOICE_ARGS))).toBeUndefined();
    expect(looked).toEqual([]);
  });

  it("counts only the newest card: the newest message first, and the last block within it", async () => {
    const was = await card("pulsar_submit", INVOICE_ARGS, INVOICE);
    const asked = await card("pulsar_submit", INVOICE_ARGS, { ...INVOICE, grand_total: 2600 });
    const now = { ...INVOICE, grand_total: 2600 };
    const newer = deps(now, [[asked], [was]]);
    expect(await changedSinceAsked(newer.d, at("pulsar_submit", INVOICE_ARGS))).toBeUndefined();
    const lastBlock = deps(now, [[was, asked]]);
    expect(await changedSinceAsked(lastBlock.d, at("pulsar_submit", INVOICE_ARGS))).toBeUndefined();
    const olderLast = deps(now, [[asked, was]]);
    expect(await changedSinceAsked(olderLast.d, at("pulsar_submit", INVOICE_ARGS))).toContain('They said yes to: "Make sales invoice INV-0142 final: for Sipho Nkosi, R2,450.00".');
  });

  it("does nothing, and reads nothing, without a run id", async () => {
    const { d, looked, chatReads } = deps({ ...INVOICE, customer_name: "Thandi Dlamini" }, [[await card("pulsar_submit", INVOICE_ARGS, INVOICE)]]);
    expect(await changedSinceAsked(d, at("pulsar_submit", INVOICE_ARGS, ""))).toBeUndefined();
    expect(looked).toEqual([]);
    expect(chatReads()).toBe(0);
  });
});

describe("finalStep", () => {
  it("names only the steps that make a record final or cancel it", () => {
    expect(finalStep("pulsar_submit", INVOICE_ARGS)).toBe("Make sales invoice INV-0142 final");
    expect(finalStep("pulsar_update", { ...INVOICE_ARGS, fields: { docstatus: 1 } })).toBe("Make sales invoice INV-0142 final");
    expect(finalStep("pulsar_update", { ...INVOICE_ARGS, fields: { docstatus: 2 } })).toBe("Cancel sales invoice INV-0142");
    expect(finalStep("pulsar_update", { ...INVOICE_ARGS, fields: { due_date: "2026-12-31" } })).toBeUndefined();
    expect(finalStep("pulsar_submit", { doctype: "Sales Invoice" })).toBeUndefined();
  });
});
