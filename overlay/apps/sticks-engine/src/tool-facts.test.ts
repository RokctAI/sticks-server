import { describe, expect, it } from "vitest";
import { askedQuantity, estimate, factsFor, JOB_CALLS, jobApproval } from "./tool-facts.js";

describe("tool facts", () => {
  it("finds the count the person asks for, not years, money or percentages", () => {
    expect(askedQuantity("get me 2000 businesses around my area")).toBe(2000);
    expect(askedQuantity("find 5k leads in Cape Town")).toBe(5000);
    expect(askedQuantity("list 2,500 suppliers")).toBe(2500);
    expect(askedQuantity("sales in 2026 above R5000, up 20%")).toBeUndefined();
    expect(askedQuantity("add a note: call supplier Monday")).toBeUndefined();
  });

  it("does the maths from the tool's yield: 2000 at 20 per call is a big job", () => {
    const e = estimate("get me 2000 businesses around me", "pulsar_find", {});
    expect(e?.calls).toBe(100);
    expect(e?.big).toBe(true);
    expect(estimate("get me 2000 businesses", "pulsar_find", { limit: 100 })?.calls).toBe(20);
    expect(estimate("show me 40 customers", "pulsar_find", {})?.big).toBe(false);
    expect(estimate("send 2000 emails", "email_send", {})).toBeUndefined(); // irreversible: confirm rules, not this
    expect(factsFor("pulsar_submit").irreversible).toBe(true);
    expect(JOB_CALLS).toBe(60);
  });

  it("asks the owner in an owner-run company, and the running Stick inside its buy limit in Operator mode", () => {
    const e = estimate("get me 2000 businesses", "pulsar_find", {}, 1)!;
    const owner = jobApproval(e, { operator: false, allowedCard: false });
    expect(owner.ok).toBe(false);
    expect(owner.ok ? "" : owner.ask).toBe("owner");
    expect(jobApproval(e, { operator: false, allowedCard: true }).ok).toBe(true);
    const inside = jobApproval(e, { operator: true, buyLimit: 500, allowedCard: false });
    expect(inside.ok && inside.by).toBe("operator");
    const above = jobApproval(e, { operator: true, buyLimit: 50, allowedCard: false });
    expect(above.ok ? "" : above.ask).toBe("shareholders");
  });
});
