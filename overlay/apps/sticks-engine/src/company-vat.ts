// The business's VAT number after onboarding (queue item 248; Ray 2026-12-20: "businesses are only allowed to charge
// VAT if they are registered for vat", "It should be like lending where you can't use lending without license. Vat we
// need vat number"). VAT unlocks only with the VAT number on the business's Company in Pulsar (pay vat_registration).
// Onboarding saves the number the owner gives; when the owner gives it later, or the business registers or
// deregisters for VAT, the chief of staff sets or clears it with set_vat_number (patch 0086). Lending's licence is
// added later by the hub's super admin; the VAT number is the business's own, so its chief of staff keeps it.
//   - Only the chief of staff may call it (hiring.ts rules, so a "chief of staff" made by another Stick does not count).
//   - It always asks the owner before it runs (action-approval, patch 0086), and it needs the person who asked.
//   - The business's site accepts it only when that person is the business's owner (agent api.sticks.set_vat_number,
//     with the engine's signed requester), and saves it through the Company controller, which checks the number.
import { effectiveKind } from "./hiring.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import type { GatewayCall } from "./plugin-tools.js";

export const COMPANY_VAT_PLUGIN = "company-vat";
export const VAT_NUMBER_PATH = "/internal/company/vat-number";
export const VAT_NUMBER_CMD = "api.sticks.set_vat_number";
const MAX_VAT_NUMBER = 40;

export const NOT_CHIEF_OF_STAFF =
  "Only the chief of staff Stick sets the business's VAT number. If the owner gave you one, tell the chief of staff. Nothing was changed.";
export const NO_OWNER_WORD =
  "The business's VAT number changes only on the owner's word. Ask the owner, and save it once they say so. Nothing was changed.";

export function companyVatPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Company VAT number", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [VAT_NUMBER_PATH]: {
        post: {
          operationId: "set_vat_number",
          summary:
            "Chief of staff only, on the owner's word: set the business's VAT number, or clear it (empty) when the business is not registered for VAT. A valid number unlocks VAT; with none the business charges no VAT.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["vat_number"],
                  properties: {
                    vat_number: { type: "string", description: "The VAT number as the owner gave it; empty to clear it" },
                    vat_from: { type: "string", description: "The day from which it counts, as the owner gave it, like 2027-01-31. Left out it stays as it was" },
                    vat_until: { type: "string", description: "With an empty vat_number: the last day on which the business was registered, as the owner gave it. Left out it is yesterday" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "vat (registered or not_registered), vat_number, vat_from and vat_until as saved, changed" } },
        },
      },
    },
  };
}

/** Whether [stickId] is its business's chief of staff. */
export async function isChiefOfStaff(query: SqlQuery, stickId: string): Promise<boolean> {
  const rows = (await query(
    `SELECT b."spawnKey", b.description, b."parentBotId", p."spawnKey" AS "parentSpawnKey", p.description AS "parentDescription"
       FROM bots b LEFT JOIN bots p ON p.id = b."parentBotId"
      WHERE b.id = $1 AND b."archivedAt" IS NULL`,
    [stickId],
  )) as Array<{ spawnKey: string | null; description: string | null; parentBotId: string | null; parentSpawnKey: string | null; parentDescription: string | null }>;
  const r = rows[0];
  if (!r) return false;
  const parent = r.parentBotId ? { spawnKey: r.parentSpawnKey, description: r.parentDescription } : undefined;
  return effectiveKind(r, parent) === "chief";
}

export type VatDeps = {
  isChief: (stick: string) => Promise<boolean>;
  gateway: (stick: string, requestedBy: string) => Promise<GatewayCall | undefined>;
};

export type VatReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

/** One set_vat_number call from a Stick's run. Pure apart from deps; tested. */
export async function setVatNumber(deps: VatDeps, stick: string, requestedBy: string | undefined, body: Record<string, unknown>): Promise<VatReply> {
  const raw = body.vat_number;
  if (raw !== null && raw !== undefined && typeof raw !== "string") return { status: 400, body: { error: "vat_number must be text" } };
  const number = (raw ?? "").trim();
  if (number.length > MAX_VAT_NUMBER) return { status: 400, body: { error: "That is too long to be a VAT number. Nothing was changed." } };
  const from = body.vat_from === undefined || body.vat_from === null ? "" : String(body.vat_from).trim();
  if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) return { status: 400, body: { error: "The day from which the VAT number counts (vat_from) has to look like 2027-01-31. Nothing was changed." } };
  const until = body.vat_until === undefined || body.vat_until === null ? "" : String(body.vat_until).trim();
  if (until && (number || !/^\d{4}-\d{2}-\d{2}$/.test(until))) return { status: 400, body: { error: "The last day of the VAT number (vat_until) goes with an empty vat_number, and has to look like 2027-01-31. Nothing was changed." } };
  if (!(await deps.isChief(stick))) return { status: 403, body: { error: NOT_CHIEF_OF_STAFF } };
  const who = (requestedBy ?? "").trim();
  if (!who) return { status: 403, body: { error: NO_OWNER_WORD } };
  const call = await deps.gateway(stick, who);
  if (!call) return { status: 503, body: { error: "This Stick has no Pulsar account yet. Nothing was changed." } };
  const answer = (await call(VAT_NUMBER_CMD, { vat_number: number, ...(from ? { vat_from: from } : {}), ...(until ? { vat_until: until } : {}) })) as Record<string, unknown> | string | undefined;
  const a = answer && typeof answer === "object" ? answer : {};
  if (a.status === "success") {
    const { status: _status, ...rest } = a;
    return { status: 200, body: rest };
  }
  const message = typeof a.message === "string" && a.message ? a.message : typeof answer === "string" && answer ? answer : "Pulsar did not save it.";
  return { status: a.status === "refused" ? 400 : 403, body: { error: /Nothing was changed\.$/.test(message) ? message : `${message} Nothing was changed.` } };
}
