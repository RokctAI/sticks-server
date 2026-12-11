import { describe, expect, it } from "vitest";
import { afterEach } from "vitest";
import { calculate, CalcError, calculatorPluginDocument, clock, saPublicHolidays, setNowForTests } from "./calculator.js";

const ZA = { country: "ZA", timeZone: "Africa/Johannesburg" };
const r = (e: string, p?: number) => calculate(e, p, ZA).result;

describe("calculator", () => {
  afterEach(() => setNowForTests(undefined));
  it("is exact with decimals", () => {
    expect(r("0.1 + 0.2")).toBe("0.3");
    expect(r("1200.50 * 3")).toBe("3601.5");
  });
  it("does VAT the way invoices need it", () => {
    expect(r("10000 * 15%", 2)).toBe("1500.00");
    expect(r("18400 / 1.15 * 0.15", 2)).toBe("2400.00");
    expect(r("11500 / 1.15", 2)).toBe("10000.00");
  });
  it("respects precedence, brackets, powers and unary minus", () => {
    expect(r("2 + 3 * 4")).toBe("14");
    expect(r("(2 + 3) * 4")).toBe("20");
    expect(r("2 ^ 10")).toBe("1024");
    expect(r("-3 + 5")).toBe("2");
    expect(r("1000 * (1 + 10%) ^ 2", 2)).toBe("1210.00");
  });
  it("rounds half away from zero and says when rounding changed the value", () => {
    expect(r("round(2.345, 2)")).toBe("2.35");
    expect(r("round(-2.345, 2)")).toBe("-2.35");
    const out = calculate("10 / 3", 2);
    expect(out.result).toBe("3.33");
    expect(out.exact).toBe("3.33333333333333333333");
    expect(calculate("1 / 4", 2).exact).toBeUndefined();
  });
  it("has min, max, abs and underscores", () => {
    expect(r("min(17712, 25000) * 1%", 2)).toBe("177.12");
    expect(r("max(1, 7, 3)")).toBe("7");
    expect(r("abs(-4.5)")).toBe("4.5");
    expect(r("1_000_000 / 4")).toBe("250000");
  });
  it("does dates", () => {
    expect(r('days_between("2026-11-01", "2026-12-04")')).toBe("33");
    expect(r('add_days("2026-01-31", 30)')).toBe("2026-03-02");
    expect(r('days_between("2028-02-01", "2028-03-01")')).toBe("29");
    expect(() => calculate('add_days("2026-02-30", 1)')).toThrow(CalcError);
  });
  it("uses the company's country: no holiday list or time zone means a clear note", () => {
    setNowForTests(() => new Date("2026-12-04T23:30:00Z"));
    const us = calculate('working_days_between("2026-12-14", "2026-12-18")', undefined, { country: "US", timeZone: "America/New_York" });
    expect(us.result).toBe("4"); // 16 Dec is a South African holiday only
    expect(us.note).toMatch(/not known for US/);
    const none = calculate("today()");
    expect(none.result).toBe("2026-12-04");
    expect(none.note).toMatch(/time zone is not set/);
    expect(calculate('is_working_day("2026-12-16")', undefined, {}).result).toBe("yes");
    expect(calculate("today()", undefined, ZA).note).toBeUndefined();
  });
  it("knows today in the company's time zone, not the server's", () => {
    setNowForTests(() => new Date("2026-12-04T23:30:00Z"));
    expect(r("today()")).toBe("2026-12-05");
    expect(r('today("UTC")')).toBe("2026-12-04");
    expect(clock("Africa/Johannesburg", new Date("2026-12-04T23:30:00Z")).time).toBe("01:30");
    expect(() => calculate('today("Mars/Base")')).toThrow(CalcError);
  });
  it("counts working days around South African public holidays", () => {
    expect(r('working_days_between("2026-12-14", "2026-12-18")')).toBe("3"); // 16 Dec
    expect(r('add_working_days("2026-12-24", 1)')).toBe("2026-12-28");
    expect(r('is_working_day("2026-04-03")')).toBe("no: Good Friday");
    expect(r('is_working_day("2026-04-06")')).toBe("no: Family Day");
    expect(r('is_working_day("2027-03-22")')).toBe("no: Human Rights Day (observed)");
    expect(r('is_working_day("2026-12-07")')).toBe("yes");
    // The holidays a working-day answer skipped are named, so the reply can say which (small-model harness).
    const note = calculate('add_working_days("2026-12-14", 10)', undefined, { country: "ZA", timeZone: "Africa/Johannesburg" }).note ?? "";
    expect(note).toContain("2026-12-16 Day of Reconciliation");
    expect(note).toContain("2026-12-26 Day of Goodwill");
    expect(saPublicHolidays(2026).size).toBe(13); // 12 days plus Women's Day observed on Monday 10 August
  });
  it("sums, counts and measures text exactly", () => {
    expect(r("sum(10.5, 20, 30)")).toBe("60.5");
    expect(r("count(4, 5, 6)")).toBe("3");
    expect(r('length("FNB 6200")')).toBe("8");
  });
  it("refuses bad input clearly", () => {
    for (const bad of ["", "1 / 0", "2 ^ 0.5", "1 +", "process.exit()", "1,200 + 1", "alert(1)", "x".repeat(3000)]) {
      expect(() => calculate(bad)).toThrow(CalcError);
    }
    expect(() => calculate("1", 99)).toThrow(CalcError);
  });
  it("describes one calculate tool that tells the Stick to always use it", () => {
    const doc = calculatorPluginDocument("https://engine.example") as { paths: Record<string, { post: { operationId: string; summary: string } }> };
    expect(doc.paths["/internal/calc"]!.post.operationId).toBe("calculate");
    expect(doc.paths["/internal/calc"]!.post.summary).toMatch(/Always use this/);
  });
});
