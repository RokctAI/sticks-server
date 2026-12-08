import { describe, expect, it } from "vitest";
import { autoModelChooser, choosePrompt, familyIn, gatewayAsk, parseAutoTiers } from "./model-chooser.js";

const RAW = "acme/acme-lite-1-2, acme/acme-mid-1-2, acme/acme-max-1-2";

describe("auto model tiers", () => {
  it("derives version-free family names from the configured models", () => {
    expect(parseAutoTiers(RAW).map((t) => t.family)).toEqual(["lite", "mid", "max"]);
    expect(parseAutoTiers("")).toEqual([]);
    expect(() => parseAutoTiers("no-slash")).toThrow();
  });

  it("finds exactly one family in an answer", () => {
    const tiers = parseAutoTiers(RAW);
    expect(familyIn(tiers, "Mid.")?.id).toBe("acme-mid-1-2");
    expect(familyIn(tiers, "max")?.family).toBe("max");
    expect(familyIn(tiers, "mid or max")).toBeUndefined();
    expect(familyIn(tiers, "medium")).toBeUndefined();
  });

  it("asks with families only, never labels", () => {
    const p = choosePrompt(parseAutoTiers(RAW), "lite", "Draft the tender response");
    expect(p).toContain("lite, mid, max");
    expect(p).toContain("on lite now");
    expect(p).toContain("Draft the tender response");
  });
});

describe("auto model chooser", () => {
  const tiers = parseAutoTiers(RAW);
  const run = { runId: "r1", threadId: "t1", provider: "acme", id: "acme-lite-1-2" };

  it("moves an Auto Stick to the family the cheap model names, once per task", async () => {
    let asked = 0;
    const choose = autoModelChooser({ tiers, task: async () => "Write the bid", ask: async () => (asked++, "max") });
    expect(await choose(run)).toEqual({ provider: "acme", id: "acme-max-1-2" });
    expect(await choose({ ...run, runId: "r2" })).toEqual({ provider: "acme", id: "acme-max-1-2" });
    expect(asked).toBe(1);
  });

  it("asks again for a new task in the same chat", async () => {
    let text = "Hi";
    let asked = 0;
    const choose = autoModelChooser({ tiers, task: async () => text, ask: async () => (asked++, asked === 1 ? "lite" : "mid") });
    expect(await choose(run)).toBeUndefined();
    text = "Plan the whole quarter";
    expect(await choose(run)).toEqual({ provider: "acme", id: "acme-mid-1-2" });
  });

  it("leaves a Stick on a chosen model alone, and stays cheap on any failure", async () => {
    const ask = async () => "max";
    expect(await autoModelChooser({ tiers, task: async () => "x", ask })({ ...run, id: "acme-mid-1-2" })).toBeUndefined();
    expect(await autoModelChooser({ tiers, task: async () => "x", ask: async () => { throw new Error("down"); } })(run)).toBeUndefined();
    expect(await autoModelChooser({ tiers, task: async () => "x", ask: async () => "no idea" })(run)).toBeUndefined();
    expect(await autoModelChooser({ tiers, task: async () => undefined, ask })(run)).toBeUndefined();
  });
});

describe("gateway ask", () => {
  it("sends a tiny request to the provider path and reads the text", async () => {
    const seen: Array<{ url: string; body: { model: string; max_tokens: number } }> = [];
    const fetchFn = (async (url: string, init: { body: string }) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ content: [{ type: "text", text: "mid" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const ask = gatewayAsk({ baseFor: (p) => `https://gw/${p}`, headersFor: () => ({ "x-api-key": "k" }), fetchFn });
    expect(await ask({ provider: "anthropic", id: "acme-lite-1-2", family: "lite" }, "q")).toBe("mid");
    expect(seen[0]?.url).toBe("https://gw/anthropic/v1/messages");
    expect(seen[0]?.body.max_tokens).toBe(8);
  });
});

describe("asking without a gateway", () => {
  it("uses the ask that comes with the run (upstream's own model call)", async () => {
    const tiers = parseAutoTiers("acme/acme-lite-1-2,acme/acme-mid-1-2");
    const choose = autoModelChooser({ tiers, task: async () => "write a long tender response" });
    const asked: string[] = [];
    const got = await choose({ runId: "r", threadId: "t", provider: "acme", id: "acme-lite-1-2", ask: async (tier) => (asked.push(tier.id), "mid") });
    expect(asked).toEqual(["acme-lite-1-2"]);
    expect(got).toEqual({ provider: "acme", id: "acme-mid-1-2" });
  });
  it("stays on the cheapest when there is no way to ask", async () => {
    const tiers = parseAutoTiers("acme/acme-lite-1-2,acme/acme-mid-1-2");
    const choose = autoModelChooser({ tiers, task: async () => "hi" });
    expect(await choose({ runId: "r", threadId: "t", provider: "acme", id: "acme-lite-1-2" })).toBeUndefined();
  });
});
