// Tenders plugin (Ray 11-29, tender plan step 2; agent#770). The owner picks what to look for on the Sticks app
// (step 1). The responsible Stick reads the matches on its routine and raises each one as an Approve/Decline ask.
// Pulsar keeps the picks and answers (api.sticks.tenders.*); this plugin only maps calls onto the one gateway.
//
// Who may answer: accepting is a POST, a write, so it never runs until the owner taps Approve on the ask card.
// A Stick therefore cannot accept a tender by itself. Turning one down only hides that match, so `skip` is a GET
// the Stick calls after the owner taps Decline (or says no in chat); the owner is never asked twice for one match.
// Preferences are the owner's own screen: prefs_set is not reachable from here.
// Ray 2026-12-07: a tender is never sent from our platform email or a relay that uses our email; only from the
// customer's own connected mailbox (email plugin), or on the portal after the owner's Approve.
// The Stick learns how to use these from the built-in skill "Check tenders" (patches/0020): a plugin draft keeps only
// operation names, so the description below is for people reading this file, not for the model.
import { draftFromOpenApi } from "./plugin-builder.js";
import type { DraftRepository } from "./plugin-draft-store.js";

export const TENDERS_PLUGIN_NAME = "tenders";
export const TENDERS_OPS = ["prefs", "matches", "accept", "skip", "submit", "submitted"] as const;

const KINDS = ["tender", "grant"] as const;

export function tendersPluginDocument(engineUrl: string): unknown {
  const kind = { name: "kind", in: "query", required: false, schema: { type: "string", enum: [...KINDS] }, description: "tender (default) or grant" };
  const slug = { name: "slug", in: "query", required: true, schema: { type: "string" }, description: "From tenders_matches" };
  return {
    openapi: "3.0.3",
    info: {
      title: "Tenders and grants (built-in plugin)",
      version: "1.0.0",
      description:
        "Public tenders and grants that fit what the owner picked in the app. Skill 'check tenders' (for a routine such as every weekday morning): call tenders_matches for tender and for grant; for each match, call tenders_accept with its slug, saying in one line what it is, who issued it and the closing date, so the owner gets an Approve/Decline ask. If the owner declines, call tenders_skip with that slug. Never pick for the owner. Submitting a bid: by email only from the person's own connected mailbox (email_send with the bid pack as attachments), never from your own address or any platform email; on a portal only after the owner taps Submit.",
    },
    servers: [{ url: engineUrl }],
    paths: {
      "/internal/tenders/prefs": {
        get: { operationId: "tenders_prefs", summary: "What the owner asked to look for (categories, provinces, keywords)", parameters: [kind], responses: { "200": { description: "The picks" } } },
      },
      "/internal/tenders/matches": {
        get: {
          operationId: "tenders_matches",
          summary: "Open tenders or grants that fit the owner's picks and are not answered yet, closing soonest first",
          parameters: [kind],
          responses: { "200": { description: "Matches, at most 20, and how many more" } },
        },
      },
      "/internal/tenders/accept": {
        post: {
          operationId: "tenders_accept",
          summary: "Ask the owner to take on one tender or grant (Approve/Decline). On Approve it is accepted and the reply has the project brief: deadline, briefing, documents to prepare.",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", required: ["slug"], properties: { slug: { type: "string" }, kind: { type: "string", enum: [...KINDS] } } } } },
          },
          responses: { "200": { description: "Accepted, with the project brief" } },
        },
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
      "/internal/tenders/skip": {
        get: { operationId: "tenders_skip", summary: "Record that the owner declined a match, so it is not raised again", parameters: [slug, kind], responses: { "200": { description: "Declined" } } },
      },
    },
  };
}

/** Seeds the plugin as a draft; an admin switches it on. A stored copy with fewer operations is refreshed and keeps its status. */
export async function seedTendersPlugin(repo: DraftRepository, engineUrl: string): Promise<boolean> {
  const fresh = draftFromOpenApi(TENDERS_PLUGIN_NAME, tendersPluginDocument(engineUrl));
  const stored = await repo.get(TENDERS_PLUGIN_NAME);
  if (stored && stored.operations.length >= fresh.operations.length) return false;
  await repo.put(stored ? { ...fresh, status: stored.status } : fresh);
  return true;
}

export class TendersProxyError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 405) {
    super(message);
  }
}

const METHOD: Record<Exclude<(typeof TENDERS_OPS)[number], "submit">, "GET" | "POST"> = { prefs: "GET", matches: "GET", accept: "POST", skip: "GET", submitted: "GET" };

/** Maps one plugin call to the single Pulsar gateway call. Only kind and slug pass; the answer is fixed by the op. */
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
  if (op === "matches") return { cmd: "api.sticks.tenders.matches", payload };
  const slug = get("slug");
  if (!slug) throw new TendersProxyError("slug is required", 400);
  if (op === "submitted") {
    const reference = get("reference");
    if (!reference) throw new TendersProxyError("reference is required", 400);
    return { cmd: "api.sticks.tenders.submitted", payload: { ...payload, slug, reference } };
  }
  return { cmd: "api.sticks.tenders.answer", payload: { ...payload, slug, answer: op === "accept" ? "accept" : "decline" } };
}
