import { describe, expect, it } from "vitest";
import { draftFromOpenApi } from "./plugin-builder.js";
import { callHub, HUB_METHOD_PATH, maySetOnboardingToken, OnboardingError, onboardingEnabled, onboardingPluginDocument, readOnboardingToken, saveOnboardingToken } from "./hub-onboarding.js";

const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

describe("hub onboarding (control#204 engine side)", () => {
  it("is off unless asked, and needs a hub URL when on", () => {
    expect(onboardingEnabled({})).toBeUndefined();
    expect(onboardingEnabled({ STICKS_HUB_ONBOARDING: "1", STICKS_HUB_URL: "https://hub.example/", STICKS_ENGINE_URL: "https://t.example" })).toEqual({ hubUrl: "https://hub.example", engineUrl: "https://t.example" });
    expect(() => onboardingEnabled({ STICKS_HUB_ONBOARDING: "1", STICKS_HUB_URL: "https://h", STICKS_ENGINE_URL: "http://t" })).toThrow();
    expect(() => onboardingEnabled({ STICKS_HUB_ONBOARDING: "1" })).toThrow();
  });

  it("stores one token and reads it back", async () => {
    let stored: string | undefined;
    const query = async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith("INSERT")) stored = values[0] as string;
      if (sql.startsWith("SELECT")) return stored ? [{ token: stored }] : [];
      return [];
    };
    expect(await readOnboardingToken(query)).toBeUndefined();
    await saveOnboardingToken(query, " tok ");
    expect(await readOnboardingToken(query)).toBe("tok");
    await expect(saveOnboardingToken(query, 5)).rejects.toThrow(OnboardingError);
  });

  it("sends the stored token, never the model's, and unwraps the reply", async () => {
    let sent: { url: string; body: any } | undefined;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(init.body as string) };
      return new Response(JSON.stringify({ message: { saved: true } }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await callHub("https://hub.example", "real", "save-answer", { key: "name", answer: "Acme", session_token: "fake" }, fetchImpl);
    expect(out).toEqual({ saved: true });
    expect(sent?.url).toBe(`https://hub.example${HUB_METHOD_PATH}`);
    expect(sent?.body).toEqual({ cmd: "control:onboarding_save_answer", payload: { key: "name", answer: "Acme", session_token: "real" } });
  });

  it("turns hub refusals into plain errors", async () => {
    await expect(callHub("https://h", "t", "state", {}, reply(403, {}) as unknown as typeof fetch)).rejects.toMatchObject({ status: 403 });
    await expect(callHub("https://h", "t", "finish", {}, reply(417, { exception: "bad key" }) as unknown as typeof fetch)).rejects.toMatchObject({ status: 422, message: "bad key" });
    await expect(callHub("https://h", "t", "state", {}, reply(500, {}) as unknown as typeof fetch)).rejects.toMatchObject({ status: 502 });
  });

  it("describes a plugin the builder accepts, with three operations", () => {
    const draft = draftFromOpenApi("hub-onboarding", onboardingPluginDocument("https://t.example"));
    expect(draft.operations.map((o) => o.operationId).sort()).toEqual(["onboarding_finish", "onboarding_save_answer", "onboarding_state"]);
  });
});

describe("the onboarding token is set by the hub only (shared engine)", () => {
  // tenants: null means a one-tenant engine (no registered tenants). Otherwise the hub's organization is "org-hub".
  const db = (tenants: null | Array<{ tenant: string; org_id: string; legacy: boolean; platform?: boolean }>) => async (sql: string) => {
    if (sql.includes("FROM sticks_tenants WHERE NOT legacy")) return (tenants ?? []).filter((t) => !t.legacy).slice(0, 1).map(() => ({}));
    if (sql.includes("FROM sticks_tenants WHERE platform")) return (tenants ?? []).filter((t) => t.platform === true).map((t) => ({ org_id: t.org_id }));
    return [];
  };
  const shared = [{ tenant: "hub", org_id: "org-hub", legacy: false, platform: true }, { tenant: "acme", org_id: "org-acme", legacy: false }];

  it("a one-tenant engine lets its signed-in people set it", async () => {
    expect(await maySetOnboardingToken(db(null), "org-only")).toBe(true);
  });

  it("on a shared engine only the hub's organization may set it", async () => {
    expect(await maySetOnboardingToken(db(shared), "org-hub")).toBe(true);
    expect(await maySetOnboardingToken(db(shared), "org-acme")).toBe(false);
    expect(await maySetOnboardingToken(db(shared), undefined)).toBe(false);
  });

  it("goes by the platform flag, so the hub keeps it after it is renamed to Sticks Platforms", async () => {
    const renamed = [{ tenant: "sticks-platforms", org_id: "org-hub", legacy: false, platform: true }, { tenant: "hub", org_id: "org-x", legacy: false }];
    expect(await maySetOnboardingToken(db(renamed), "org-hub")).toBe(true);
    expect(await maySetOnboardingToken(db(renamed), "org-x")).toBe(false);
  });
});
