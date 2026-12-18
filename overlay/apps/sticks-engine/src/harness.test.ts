import { describe, expect, it } from "vitest";
import { FixTries, fixItReply, MAX_FIX_TRIES, recordHarnessEvent, unverifiedReply, validationIn, verifiedIn } from "./harness.js";

describe("small-model harness", () => {
  it("reads Pulsar's validation error and leaves other errors alone", () => {
    expect(validationIn({ error: { type: "validation", field: "customer", fix: "pass a Customer" } })?.field).toBe("customer");
    expect(validationIn({ error: "boom" })).toBeUndefined();
    expect(validationIn(undefined)).toBeUndefined();
  });

  it("gives the fix with tries left, then tells the Stick to stop and ask", () => {
    const v = { type: "validation" as const, field: "customer", fix: "customer is required" };
    const first = fixItReply(v, 1);
    expect(first.body.error).toBe("customer is required");
    expect(first.body.tries_left).toBe(MAX_FIX_TRIES);
    const last = fixItReply(v, MAX_FIX_TRIES + 1);
    expect(last.body.tries_left).toBe(0);
    expect(String(last.body.error)).toContain("Stop trying");
  });

  it("a model profile with more fix-it tries stops later", () => {
    const v = { type: "validation" as const, field: "customer", fix: "customer is required" };
    expect(fixItReply(v, 1, 3).body.tries_left).toBe(3);
    expect(fixItReply(v, MAX_FIX_TRIES + 1, 3).body.tries_left).toBe(1);
    expect(fixItReply(v, 4, 3).body.tries_left).toBe(0);
  });

  it("counts tries per call inside a window and forgets after a success or the window", () => {
    let now = 0;
    const t = new FixTries(() => now);
    const k = t.key("s1", "c1", "selling/create");
    expect(t.fail(k)).toBe(1);
    expect(t.fail(k)).toBe(2);
    t.clear(k);
    expect(t.fail(k)).toBe(1);
    now += 31 * 60 * 1000;
    expect(t.fail(k)).toBe(1);
    expect(t.fail(t.key("s1", "c2", "selling/create"))).toBe(1);
  });

  it("answers a write Pulsar did not confirm as not done", () => {
    const v = verifiedIn({ verified: { ok: false, mismatches: [{ field: "qty", sent: 5, saved: 3 }] } });
    expect(v?.ok).toBe(false);
    const r = unverifiedReply({ data: { name: "SO-1" } }, v!);
    expect(r.status).toBe(409);
    expect(String(r.body.error)).toContain("NOT done");
    expect(String(r.body.error)).toContain("qty");
    expect(verifiedIn({ data: {} })).toBeUndefined();
  });

  it("writes an event row with its reason", async () => {
    const calls: unknown[][] = [];
    await recordHarnessEvent(async (_q, p) => {
      calls.push(p as unknown[]);
      return [];
    }, { kind: "would_escalate", stick: "s1", tool: "selling/create", reason: "retry cap", shadow: true });
    expect(calls[0]?.[0]).toBe("would_escalate");
    expect(calls[0]?.[7]).toBe("retry cap");
    expect(calls[0]?.[9]).toBe(true);
  });
});
