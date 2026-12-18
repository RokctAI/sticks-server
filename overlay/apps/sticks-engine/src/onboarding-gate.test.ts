import { describe, expect, it } from "vitest";
import { ONBOARDING_WAIT_NOTE, noteOnboardingWait, onboardingStateFrom } from "./onboarding-gate.js";

const lead = { id: "cos", spaceId: "s1", userId: "u1" };

describe("meetings wait for onboarding (Ray 2026-12-18)", () => {
  it("reads Pulsar's answer; anything unclear is unknown", () => {
    expect(onboardingStateFrom(true, { message: { done: true } })).toBe("done");
    expect(onboardingStateFrom(true, { message: { done: false } })).toBe("waiting");
    expect(onboardingStateFrom(true, { message: {} })).toBe("unknown");
    expect(onboardingStateFrom(true, undefined)).toBe("unknown");
    expect(onboardingStateFrom(false, { message: { done: false } })).toBe("unknown");
  });

  it("notes once while waiting, again only after it was done and is undone", async () => {
    const noted = new Set<string>();
    const query = async (text: string, v: unknown[] = []) => {
      if (text.startsWith("SELECT space_id FROM sticks_onboarding_wait")) return noted.has(String(v[0])) ? [{ space_id: v[0] }] : [];
      if (text.startsWith("INSERT INTO sticks_onboarding_wait")) { noted.add(String(v[0])); return []; }
      if (text.startsWith("DELETE FROM sticks_onboarding_wait")) { noted.delete(String(v[0])); return []; }
      return [];
    };
    const posted: string[] = [];
    const post = async (_l: unknown, t: string) => { posted.push(t); };
    expect(await noteOnboardingWait(query, lead, "waiting", post)).toBe(true);
    expect(await noteOnboardingWait(query, lead, "waiting", post)).toBe(false);
    expect(await noteOnboardingWait(query, lead, "unknown", post)).toBe(false);
    expect(await noteOnboardingWait(query, lead, "done", post)).toBe(false);
    expect(await noteOnboardingWait(query, lead, "waiting", post)).toBe(true);
    expect(posted).toEqual([ONBOARDING_WAIT_NOTE, ONBOARDING_WAIT_NOTE]);
  });

  it("a failed post is tried again next time", async () => {
    const noted = new Set<string>();
    const query = async (text: string, v: unknown[] = []) => {
      if (text.startsWith("SELECT space_id")) return noted.has(String(v[0])) ? [{}] : [];
      if (text.startsWith("INSERT INTO sticks_onboarding_wait")) { noted.add(String(v[0])); return []; }
      return [];
    };
    await expect(noteOnboardingWait(query, lead, "waiting", async () => { throw new Error("down"); })).rejects.toThrow("down");
    expect(await noteOnboardingWait(query, lead, "waiting", async () => undefined)).toBe(true);
  });
});
