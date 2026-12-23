// Speech for voice chat in the app (voice calls plan, piece 1). Upstream's voice settings accept an
// OpenAI-compatible speech server (base URL plus key). We point that at the engine itself: this proxy adds the
// gateway key (which never leaves the engine), forwards to the gateway's openai path, and charges credits.
// The key upstream stores is a proxy token for one tenant and one signed-in person, valid for VOICE_TOKEN_MINUTES. It is
// signed with the engine secret and names its organization and user, so it is useful only against this proxy, for them.
// The app asks GET /internal/voice/setup again when the token has run out. Guests never get one.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { gatewayHeaders, gatewayUrlFor } from "./gateway.js";
import { CreditsRefused, type CreditsTransport } from "./pulsar-credits.js";

/** The only upstream paths we forward: speech, transcription, and the model list upstream checks on save. */
export const VOICE_PATHS = new Set(["audio/speech", "audio/transcriptions", "models"]);
export const VOICE_TOKEN_MINUTES = 60;

const TOKEN_TAG = "sticks-voice-proxy-v2";
const sign = (engineSecret: string, body: string) => createHmac("sha256", engineSecret).update(`${TOKEN_TAG}:${body}`).digest("base64url");

/** A proxy token for one organization and one user, good until `now` plus VOICE_TOKEN_MINUTES. */
export function voiceProxyToken(engineSecret: string, who: { org: string; user: string }, now: Date = new Date()): { token: string; expiresAt: string } {
  const exp = Math.floor(now.getTime() / 1000) + VOICE_TOKEN_MINUTES * 60;
  const body = Buffer.from(JSON.stringify({ o: who.org, u: who.user, e: exp })).toString("base64url");
  return { token: `${body}.${sign(engineSecret, body)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/** The organization and user a proxy token stands for, when its signature holds and it has not expired. */
export function voiceTokenWho(header: string | undefined, engineSecret: string, now: Date = new Date()): { org: string; user: string } | undefined {
  const raw = (header ?? "").replace(/^Bearer\s+/i, "");
  const dot = raw.indexOf(".");
  if (dot <= 0) return undefined;
  const body = raw.slice(0, dot);
  const got = Buffer.from(raw.slice(dot + 1));
  const want = Buffer.from(sign(engineSecret, body));
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  let claims: { o?: unknown; u?: unknown; e?: unknown };
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as typeof claims;
  } catch {
    return undefined;
  }
  if (typeof claims.o !== "string" || typeof claims.u !== "string" || typeof claims.e !== "number") return undefined;
  if (claims.e * 1000 <= now.getTime()) return undefined;
  return { org: claims.o, user: claims.u };
}

export type VoiceProxyDeps = {
  gatewayUrl: string;
  gatewayKey: string;
  engineSecret: string;
  credits?: CreditsTransport | undefined;
  /** Whether the person still has a place in that organization: a token outlives the sign-in it was made with. */
  belongs?: (who: { org: string; user: string }) => Promise<boolean>;
  fetch?: typeof fetch;
};

/**
 * Forwards one request. `path` is the part after /internal/voice/v1/. Speech and transcription reserve and
 * settle one block each (run id voice:<uuid>); a refusal answers 402 with the friendly message.
 */
export async function forwardVoice(deps: VoiceProxyDeps, path: string, req: Request): Promise<Response> {
  if (!VOICE_PATHS.has(path)) return Response.json({ error: "not found" }, { status: 404 });
  const who = voiceTokenWho(req.headers.get("authorization") ?? undefined, deps.engineSecret);
  if (!who || (deps.belongs && !(await deps.belongs(who)))) return Response.json({ error: "unauthorized" }, { status: 401 });
  const charged = path !== "models" && deps.credits;
  const run = `voice:${randomUUID()}`;
  let block = 0;
  if (charged) {
    const r = await deps.credits!.call("/credits/reserve", { run, stick: "voice", user: "voice" });
    if (!r.ok || !r.block_micros) {
      const e = new CreditsRefused(r.reason ?? "credits refused");
      return Response.json({ error: { message: e.friendly } }, { status: 402 });
    }
    block = r.block_micros;
  }
  const headers = new Headers(gatewayHeaders("openai", deps.gatewayKey));
  const type = req.headers.get("content-type");
  if (type) headers.set("content-type", type);
  const init: RequestInit & { duplex?: string } = { method: req.method, headers };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = await req.arrayBuffer();
  }
  try {
    return await (deps.fetch ?? fetch)(`${gatewayUrlFor(deps.gatewayUrl, "openai")}/v1/${path}`, init);
  } finally {
    // The gateway reports no cost on speech yet: one credit per call, at most the block.
    if (charged) await deps.credits!.call("/credits/settle", { run, used_micros: Math.min(block, 10_000), usage: { voice: path } }).catch(() => undefined);
  }
}
