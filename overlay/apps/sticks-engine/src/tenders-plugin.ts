// Tenders plugin (Ray 11-29, tender plan step 2; agent#770). The owner picks what to look for on the Sticks app
// (step 1). Finding matches and asking the owner is code, not the Stick (tender-asks.ts, Ray 2026-12-11): the Stick
// starts on a tender only after the owner taps Accept on its card. These are the Stick's tools for the bid itself.
// Pulsar keeps the picks and answers (api.sticks.tenders.*); this plugin only maps calls onto the one gateway.
// Preferences are the owner's own screen: prefs_set is not reachable from here.
// Ray 2026-12-07: a tender is never sent from our platform email or a relay that uses our email; only from the
// customer's own connected mailbox (email plugin), or on the portal after the owner's Approve.
import { draftFromOpenApi } from "./plugin-builder.js";
import type { DraftRepository } from "./plugin-draft-store.js";

export const TENDERS_PLUGIN_NAME = "tenders";
export const TENDERS_OPS = ["prefs", "submit", "submitted"] as const;

const KINDS = ["tender", "grant"] as const;

export function tendersPluginDocument(engineUrl: string): unknown {
  const kind = { name: "kind", in: "query", required: false, schema: { type: "string", enum: [...KINDS] }, description: "tender (default) or grant" };
  const slug = { name: "slug", in: "query", required: true, schema: { type: "string" }, description: "The source in the accepted tender's brief" };
  return {
    openapi: "3.0.3",
    info: {
      title: "Tenders and grants (built-in plugin)",
      version: "1.0.0",
      description:
        "Tenders and grants the owner accepted. Never search for tenders, grants or opportunities yourself: the platform finds them automatically and shows the best ones in this chat as Accept or Decline asks. If asked to find some, call tenders_prefs once (no search): if nothing is picked yet, ask the owner to set what to look for in Tenders and grants in the profile; if picks are set, say in one short line that you already find opportunities for them and show them from time to time when available. Submitting a bid: by email only from the person's own connected mailbox (email_send with the bid pack as attachments), never from your own address or any platform email; on a portal only after the owner taps Submit.",
    },
    servers: [{ url: engineUrl }],
    paths: {
      "/internal/tenders/prefs": {
        get: { operationId: "tenders_prefs", summary: "What the owner asked to look for (categories, provinces, keywords)", parameters: [kind], responses: { "200": { description: "The picks" } } },
      },
      "/internal/tenders/submit": {
        post: {
          operationId: "tenders_submit",
          summary:
            "Ask the owner to let you click the final Submit on a tender portal (Approve/Decline). Call it only when the bid is filled in, every file is uploaded and you are on the final page. On Approve you may click Submit once, within 15 minutes.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["portal_url", "tender", "closes", "files"],
                  properties: {
                    portal_url: { type: "string", description: "The final page's address" },
                    tender: { type: "string", description: "Tender number and name, as the portal shows them" },
                    closes: { type: "string", description: "Closing date and time" },
                    summary: { type: "string", description: "One line: CSD number, price incl. VAT, briefing attended" },
                    files: { type: "array", items: { type: "string" }, description: "The files you uploaded, as named on the portal" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "The owner approved; Submit is open for 15 minutes" } },
        },
      },
      "/internal/tenders/submitted": {
        get: {
          operationId: "tenders_submitted",
          summary: "After the portal took the bid, record its reference number on the accepted tender",
          parameters: [slug, { name: "reference", in: "query", required: true, schema: { type: "string" }, description: "The portal's reference number" }, kind],
          responses: { "200": { description: "Recorded" } },
        },
      },
    },
  };
}

/** Seeds the plugin as a draft; an admin switches it on. A stored copy with other operations is refreshed and keeps its status. */
export async function seedTendersPlugin(repo: DraftRepository, engineUrl: string): Promise<boolean> {
  const fresh = draftFromOpenApi(TENDERS_PLUGIN_NAME, tendersPluginDocument(engineUrl));
  const stored = await repo.get(TENDERS_PLUGIN_NAME);
  const ids = (ops: Array<{ operationId?: string }>) => ops.map((o) => o.operationId ?? "").sort().join(",");
  if (stored && ids(stored.operations as never) === ids(fresh.operations)) return false;
  await repo.put(stored ? { ...fresh, status: stored.status } : fresh);
  return true;
}

export class TendersProxyError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 405) {
    super(message);
  }
}

const METHOD: Record<Exclude<(typeof TENDERS_OPS)[number], "submit">, "GET" | "POST"> = { prefs: "GET", submitted: "GET" };

/** Maps one plugin call to the single Pulsar gateway call. Only kind, slug and reference pass. */
export function tendersGatewayRequest(op: string, method: string, q: URLSearchParams, body: Record<string, unknown>): { cmd: string; payload: Record<string, unknown> } {
  const want = (METHOD as Record<string, "GET" | "POST">)[op];
  if (!want) throw new TendersProxyError("unknown operation", 404);
  if (method !== want) throw new TendersProxyError(`${op} takes ${want}`, 405);
  const get = (f: string) => {
    const v = want === "GET" ? q.get(f) : body[f];
    return v === null || v === undefined || v === "" ? undefined : String(v);
  };
  const payload: Record<string, unknown> = {};
  const kind = get("kind");
  if (kind !== undefined) {
    if (!(KINDS as readonly string[]).includes(kind)) throw new TendersProxyError("kind is tender or grant", 400);
    payload.kind = kind;
  }
  if (op === "prefs") return { cmd: "api.sticks.tenders.prefs_get", payload };
  const slug = get("slug");
  if (!slug) throw new TendersProxyError("slug is required", 400);
  if (op === "submitted") {
    const reference = get("reference");
    if (!reference) throw new TendersProxyError("reference is required", 400);
    return { cmd: "api.sticks.tenders.submitted", payload: { ...payload, slug, reference } };
  }
  throw new TendersProxyError("unknown operation", 404);
}
