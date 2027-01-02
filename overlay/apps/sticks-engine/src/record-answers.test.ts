import { describe, expect, it } from "vitest";
import { findPage, pulsarRequest } from "./pulsar-plugins.js";
import { foundAnswer, gotAnswer, leanRecord, RECORDS_CHARS } from "./record-answers.js";

/** An invoice as Pulsar sends it, shortened to one field of each kind. */
const invoice = (n: number, over: Record<string, unknown> = {}) => ({
  doctype: "Sales Invoice", name: `SINV-${String(n).padStart(5, "0")}`, docstatus: 1, status: "Paid", customer: "Green Gate", customer_name: "Green Gate",
  posting_date: "2026-12-01", currency: "ZAR", grand_total: "65.50", base_grand_total: "65.50", total: "65.50", net_total: "65.50", outstanding_amount: "0.00",
  contact_email: null, advances: [], loyalty_points: 0, represents_company: "", modified_by: "lebo@sticks.local", _user_tags: "x",
  items: [{ name: `${n}-1`, idx: 1, parent: "x", item_code: "Rusks", item_name: "Rusks", qty: "1.0", rate: "45.50", base_rate: "45.50", net_rate: "45.50", amount: "45.50", discount_amount: "0" }],
  ...over,
});
const LEAN = {
  name: "SINV-00001", docstatus: 1, status: "Paid", customer: "Green Gate", posting_date: "2026-12-01", currency: "ZAR", grand_total: "65.50",
  items: [{ name: "1-1", item_code: "Rusks", qty: "1.0", rate: "45.50", amount: "45.50" }],
};
type Found = { data: Record<string, unknown>[]; records: number; maybe_more?: string; lines?: string };
const found = (n: number, start = 0, limit = 20, over: (i: number) => Record<string, unknown> = () => ({})) =>
  foundAnswer({ data: Array.from({ length: n }, (_, i) => invoice(i + 1, over(i))) }, start, limit) as Found;

describe("record answers", () => {
  it("leaves out what holds nothing or repeats another field, and changes nothing else", () => {
    expect(leanRecord(invoice(1))).toEqual(LEAN);
    // In another currency the company's own amount is another number, so it stays.
    expect(leanRecord(invoice(1, { currency: "USD", base_grand_total: "1200.00", customer_name: "Green Gate Farm" }))).toMatchObject({ base_grand_total: "1200.00", customer_name: "Green Gate Farm" });
    expect(leanRecord({ name: "x", enabled: 0, docstatus: 0, disabled: 0, qty: 0 })).toEqual({ name: "x", enabled: 0, docstatus: 0, disabled: 0 });
  });

  it("a short list comes whole, with its lines, and says nothing of more", () => {
    const a = found(2);
    expect(a.data[0]).toEqual(LEAN);
    expect(a).toMatchObject({ records: 2 });
    expect(a).not.toHaveProperty("maybe_more");
    expect(a).not.toHaveProperty("lines");
  });

  it("tells a 0 where another record of the list holds more", () => {
    const a = found(2, 0, 20, (i) => (i ? { outstanding_amount: "65.50" } : {}));
    expect(a.data.map((r) => r.outstanding_amount)).toEqual(["0.00", "65.50"]);
  });

  it("a long list holds whole records only, says how many, and how to read on", () => {
    const long = (i: number) => ({ remarks: `${i} ${"word ".repeat(150)}`, items: [{ item_code: `Rusks ${i}` }] });
    const a = found(20, 40, 20, long);
    expect(JSON.stringify(a.data).length).toBeLessThanOrEqual(RECORDS_CHARS + 2);
    expect(a.records).toBe(a.data.length);
    expect(a.records).toBeGreaterThan(5);
    expect(a.records).toBeLessThan(20);
    expect(a.data[0]!.items).toBe("1 line");
    expect(a.maybe_more).toContain(`start ${40 + a.records}`);
    expect(a.lines).toContain("pulsar_get");
    // One record that is too long by itself still comes.
    expect(found(2, 0, 20, () => ({ remarks: "x".repeat(20_000) })).records).toBe(1);
  });

  it("what is the same in all of them is told once, and who wrote it when isn't told", () => {
    const a = found(4, 0, 20, (i) => ({ owner: "lebo@sticks.local", modified: `2027-01-0${i + 1}`, customer: i ? "Green Gate" : "Thandi" })) as Found & { same_in_all: unknown };
    expect(a.same_in_all).toEqual({ docstatus: 1, status: "Paid", posting_date: "2026-12-01", currency: "ZAR", grand_total: "65.50" });
    expect(a.data[0]).toMatchObject({ name: "SINV-00001", customer: "Thandi", customer_name: "Green Gate" });
    expect(Object.keys(a.data[1]!)).toEqual(["name", "customer", "items"]);
    expect(found(2)).not.toHaveProperty("same_in_all");
  });

  it("a full page says that there may be more, and never to add it up", () => {
    expect(found(5, 0, 5).maybe_more).toMatch(/start 5\..*Never count or add up.*business_figures/);
  });

  it("one record also names its empty fields, for who wants to fill one in", () => {
    const a = gotAnswer({ data: invoice(1) }) as { data: unknown; empty_or_zero: string };
    expect(a.data).toEqual(LEAN);
    expect(a.empty_or_zero).toBe("outstanding_amount, contact_email, advances, loyalty_points, represents_company");
  });

  it("anything else goes through as it came", () => {
    for (const a of [undefined, null, "x", { message: "no" }, { data: "x" }, { data: [1] }]) expect(foundAnswer(a, 0, 20)).toBe(a);
    for (const a of [undefined, { data: [1] }]) expect(gotAnswer(a)).toBe(a);
    expect(foundAnswer({ data: [] }, 0, 20)).toEqual({ data: [], records: 0 });
  });

  it("a find reads on from a record and sorts by one field", () => {
    const q = (o: Record<string, string>) => new URLSearchParams({ doctype: "Sales Invoice", ...o });
    const path = pulsarRequest("accounts", "find", q({ start: "20", limit: "500", order_by: "posting_date desc" }), {}).path;
    expect(Object.fromEntries(new URL(path, "http://x").searchParams)).toMatchObject({ limit_start: "20", limit_page_length: "100", order_by: "posting_date desc" });
    expect(pulsarRequest("accounts", "find", q({}), {}).path).not.toMatch(/limit_start|order_by/);
    expect(() => pulsarRequest("accounts", "find", q({ order_by: "name; drop" }), {})).toThrow("order_by");
    expect([findPage(q({})), findPage(q({ limit: "x", start: "-3" })), findPage(q({ limit: "5", start: "5" }))]).toEqual([{ start: 0, limit: 20 }, { start: 0, limit: 20 }, { start: 5, limit: 5 }]);
  });
});
