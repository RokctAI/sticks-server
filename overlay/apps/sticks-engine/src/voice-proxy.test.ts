import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { forwardVoice, VOICE_TOKEN_MINUTES, voiceProxyToken, voiceTokenWho } from "./voice-proxy.js";

const secret = "s3cret";
const now = new Date("2026-12-11T10:00:00Z");
const auth = { authorization: `Bearer ${voiceProxyToken(secret, { org: "org-a", user: "acme/Thandi" }).token}` };

function deps(
  reserve: { ok: boolean; block_micros?: number; reason?: string } = { ok: true, block_micros: 100_000 },
  extend: { ok: boolean; block_micros?: number } = { ok: true, block_micros: 50_000 },
) {
  const calls: string[] = [];
  const sent: Array<[string, RequestInit]> = [];
  const settles: number[] = [];
  return {
    calls,
    sent,
    settles,
    d: {
      gatewayUrl: "https://gw.example",
      gatewayKey: "gk",
      engineSecret: secret,
      credits: {
        call: async (p: string, b?: Record<string, unknown>) => {
          calls.push(p);
          if (p === "/credits/reserve") return reserve;
          if (p === "/credits/extend") return extend;
          if (p === "/credits/settle") settles.push(Number(b?.used_micros));
          return { ok: true };
        },
      },
      fetch: (async (u: string, i: RequestInit) => (sent.push([u, i]), new Response("audio"))) as unknown as typeof fetch,
    },
  };
}

describe("voice proxy", () => {
  it("refuses the token of somebody who left the organization", async () => {
    const t = deps();
    const ask = (belongs: boolean) =>
      forwardVoice({ ...t.d, belongs: async (who) => belongs && who.user === "acme/Thandi" && who.org === "org-a" }, "models", new Request("http://e/x", { headers: auth }));
    expect((await ask(false)).status).toBe(401);
    expect(t.sent).toHaveLength(0);
    expect((await ask(true)).status).toBe(200);
  });

  it("forwards speech with the gateway key and charges credits", async () => {
    const t = deps();
    const r = await forwardVoice(t.d, "audio/speech", new Request("http://e/x", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" }));
    expect(await r.text()).toBe("audio");
    expect(t.sent[0]![0]).toBe("https://gw.example/openai/v1/audio/speech");
    expect(new Headers(t.sent[0]![1].headers).get("authorization")).toBe("Bearer gk");
    expect(t.calls).toEqual(["/credits/reserve", "/credits/settle"]);
  });

  it("refuses a wrong token, an unknown path, and no credits with friendly words", async () => {
    const t = deps({ ok: false, reason: "platform balance 0" });
    expect((await forwardVoice(t.d, "audio/speech", new Request("http://e/x", { method: "POST" }))).status).toBe(401);
    expect((await forwardVoice(t.d, "chat/completions", new Request("http://e/x", { headers: auth }))).status).toBe(404);
    const r = await forwardVoice(t.d, "audio/speech", new Request("http://e/x", { method: "POST", headers: auth, body: "{}" }));
    expect(r.status).toBe(402);
    expect(JSON.stringify(await r.json())).not.toContain("balance");
  });

  it("lists models without charging", async () => {
    const t = deps();
    await forwardVoice(t.d, "models", new Request("http://e/x", { headers: auth }));
    expect(t.calls).toEqual([]);
  });
});

describe("voice proxy tokens (per tenant, per person, short-lived)", () => {
  const issued = voiceProxyToken(secret, { org: "org-a", user: "acme/Thandi" }, now);

  it("names the organization and person it was issued for, until it expires", () => {
    expect(voiceTokenWho(`Bearer ${issued.token}`, secret, now)).toEqual({ org: "org-a", user: "acme/Thandi" });
    expect(issued.expiresAt).toBe(new Date(now.getTime() + VOICE_TOKEN_MINUTES * 60_000).toISOString());
    const late = new Date(now.getTime() + VOICE_TOKEN_MINUTES * 60_000);
    expect(voiceTokenWho(`Bearer ${issued.token}`, secret, late)).toBeUndefined();
  });

  it("refuses a token signed with another secret, a changed claim, and the old fixed token", () => {
    expect(voiceTokenWho(`Bearer ${issued.token}`, "other-secret", now)).toBeUndefined();
    const sig = issued.token.split(".")[1];
    const forged = Buffer.from(JSON.stringify({ o: "org-b", u: "acme/Thandi", e: 9_999_999_999 })).toString("base64url");
    expect(voiceTokenWho(`Bearer ${forged}.${sig}`, secret, now)).toBeUndefined();
    const oldStyle = createHmac("sha256", secret).update("sticks-voice-proxy").digest("hex");
    expect(voiceTokenWho(`Bearer ${oldStyle}`, secret, now)).toBeUndefined();
  });

  it("a proxy request with another person's token is refused before any credits are charged", async () => {
    const t = deps();
    const r = await forwardVoice(t.d, "audio/speech", new Request("http://e/x", { method: "POST", headers: { authorization: "Bearer nope" }, body: "{}" }));
    expect(r.status).toBe(401);
    expect(t.calls).toEqual([]);
  });
});

describe("voice proxy charges by length (Ray, 2026-12-25)", () => {
  const speech = (input: string) =>
    new Request("http://e/x", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ input }) });

  it("a longer spoken input costs more than a short one, never below one credit", async () => {
    const short = deps();
    await forwardVoice(short.d, "audio/speech", speech("hi"));
    expect(short.settles).toEqual([10_000]); // 2 chars would be 30 micros, floored to one credit

    const long = deps();
    await forwardVoice(long.d, "audio/speech", speech("x".repeat(1000)));
    expect(long.settles).toEqual([15_000]); // 1000 chars * 15 micros
  });

  it("charges transcription by the audio's size, and holds more than one block when needed", async () => {
    const t = deps({ ok: true, block_micros: 50_000 }, { ok: true, block_micros: 50_000 });
    const audio = new Uint8Array(20 * 1024 * 1024); // 20 MB
    await forwardVoice(t.d, "audio/transcriptions", new Request("http://e/x", { method: "POST", headers: { ...auth, "content-type": "audio/mpeg" }, body: audio }));
    expect(t.settles).toEqual([81_920]); // 20480 KB * 4 micros
    expect(t.calls.filter((c) => c === "/credits/extend").length).toBeGreaterThan(0); // one block (50k) could not cover it
  });

  it("a flat tiny charge for long speech is gone: 5000 characters cost far more than one credit", async () => {
    const t = deps();
    await forwardVoice(t.d, "audio/speech", speech("x".repeat(5000)));
    expect(t.settles).toEqual([75_000]); // 5000 * 15 micros = 7.5 credits, not 1
  });
});
