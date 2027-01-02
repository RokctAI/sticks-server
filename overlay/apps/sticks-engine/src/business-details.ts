// What every Stick knows of the business it works in (agent queue item 1343). Ray 2027-01-02: Cortex Agency's designer asked him
// for the address of the agency's own website. "It doesn't know site of company it is in." Nothing ever asked for it, and no
// Stick was told.
//
//   - Pulsar keeps the website, the app's name and the phone number on the business's Company, with its address (pay
//     own_contact.py over core pulsar/business_contact.py). Each turn starts with one note that says them, with the hours the
//     owner gave.
//   - What isn't known yet is asked once, by the Stick that needs it, and saved with save_business_details (patch 0173): "A stick
//     can ask and it save it". An address, a name or a number counts only when the person typed it in that chat, so nothing
//     out of a file, a page or an email gets there. That they have none is an answer too. Pulsar checks that this person runs
//     the business, and that what stands there already changes only when they say so.
//   - The site of the website chat says nothing about the business ("The chat doesn't determine business"): only the Stick that
//     answers there hears it.
//   - Of an app only the name is asked ("We don't need to see the app"): no link, and nobody opens it.
//   - The host of a lesson, the onboarding chat and a private chat hear nothing of this: they don't work for the business.
import { DAYS, type Hours } from "./duty.js";
import { typedIn } from "./first-number.js";
import { LESSON_HOST_SPAWN_PREFIX } from "./lesson-host.js";
import { ONBOARDING_SPAWN_KEY } from "./onboarding-stick.js";
import type { GatewayCall } from "./plugin-tools.js";
import { PRIVATE_SPAWN_PREFIX } from "./private-stick-key.js";

export const BUSINESS_DETAILS_PLUGIN = "business-details";
export const BUSINESS_DETAILS_PATH = "/internal/business-details";
export const BUSINESS_DETAILS_TOOL = "save_business_details";
export const TOLD_CMD = "api.erp.own_contact.told";
export const SAVE_CMD = "api.erp.own_contact.save_for";
const KEPT_MS = 5 * 60_000;
/** A server without the call, or a business without a company: asked again after this. */
const NONE_MS = 60 * 60_000;
const OUTSIDE = [LESSON_HOST_SPAWN_PREFIX, ONBOARDING_SPAWN_KEY, PRIVATE_SPAWN_PREFIX];

export type Details = {
  business: string;
  website: string;
  noWebsite: boolean;
  app: string;
  noApp: boolean;
  phone: string;
  address: string;
  /** The site of its website chat, and the Stick that answers there. */
  chat?: { site: string; stick: string };
  /** Whoever asked may have it saved. */
  maySave: boolean;
};

export function businessDetailsPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Business details", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [BUSINESS_DETAILS_PATH]: {
        post: {
          operationId: BUSINESS_DETAILS_TOOL,
          summary: "Saves the business's own website, the name of its app or its phone number, as the person who runs it typed it in this chat.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    website: { type: "string", description: "The address as they typed it, or none when they said that there is no website" },
                    app: { type: "string", description: "The name of its app as they typed it, yes when they gave no name, or none when there is no app" },
                    phone: { type: "string", description: "The phone number as they typed it" },
                    changed: { type: "boolean", description: "Only when they said that it is another one than before" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "website, app and phone as saved" } },
        },
      },
    },
  };
}

const line = (v: unknown, most: number): string => (typeof v === "string" ? v.replace(/[\s[\]]+/g, " ").trim().slice(0, most) : "");

/** Pulsar's answer; undefined when it knows nothing of this yet. Pure; tested. */
export function readDetails(said: unknown): Details | undefined {
  const a = said as Record<string, unknown> | null | undefined;
  if (!a || typeof a !== "object" || typeof a.business !== "string") return undefined;
  const chat = a.chat as { site?: unknown; stick?: unknown } | undefined;
  const site = line(chat?.site, 200);
  return {
    business: line(a.business, 100),
    website: line(a.website, 200),
    noWebsite: a.no_website === true,
    app: line(a.app, 60),
    noApp: a.no_app === true,
    phone: line(a.phone, 40),
    address: typeof a.address === "string" ? a.address.split("\n").map((l) => line(l, 140)).filter(Boolean).join(", ") : "",
    ...(site && typeof chat?.stick === "string" ? { chat: { site, stick: chat.stick } } : {}),
    maySave: a.may_save === true,
  };
}

/** "mon to fri 08:00-17:00, sat 08:00-12:00". Pure; tested. */
export function hoursInWords(hours: Hours): string {
  const week = [...DAYS.slice(1), DAYS[0]!].map((day) => [day, (hours.days[day] ?? []).map(([from, to]) => `${from}-${to}`).join(" and ")] as const);
  const runs: Array<{ from: string; to: string; at: string }> = [];
  for (const [day, at] of week) {
    const last = runs[runs.length - 1];
    if (last && last.at === at) last.to = day;
    else runs.push({ from: day, to: day, at });
  }
  return runs.filter((r) => r.at).map((r) => `${r.from === r.to ? r.from : `${r.from} to ${r.to}`} ${r.at}`).join(", ");
}

/** The note at the start of a turn. `asking`: a person waits on this turn and may be asked. Pure; tested. */
export function detailsNote(d: Details, stick: { id: string; spawnKey: string | null }, hours: Hours | undefined, asking: boolean): string | undefined {
  if (OUTSIDE.some((p) => (stick.spawnKey ?? "").startsWith(p))) return undefined;
  const open = hours ? hoursInWords(hours) : "";
  const known = [
    d.website ? `Website: https://${d.website} ("my website", "our site" or "the site", with no other name, is this one; open it yourself when you are asked about it).` : d.noWebsite ? "It has no website." : "",
    d.app ? (d.app === "yes" ? "It has an app." : `App: ${d.app}.`) : d.noApp ? "It has no app." : "",
    d.phone ? `Phone: ${d.phone}.` : "",
    d.address ? `Address: ${d.address}.` : "",
    open ? `Open: ${open} (${hours!.tz}).` : "",
    d.chat?.stick === stick.id ? `You answer the visitors of ${d.chat.site}; that is where its website chat stands.` : "",
  ].filter(Boolean);
  const missing = [!d.website && !d.noWebsite ? "website" : "", !d.app && !d.noApp ? "app" : "", d.phone ? "" : "phone number"].filter(Boolean);
  const ask =
    missing.length === 0
      ? ""
      : `Not known yet: its ${missing.join(", its ")}. ` +
        (asking && d.maySave
          ? `When what you are asked needs one of these, ask for that one in your answer, in one short question, and save what they type with ${BUSINESS_DETAILS_TOOL}, also that they have none. Then it is never asked again. Don't bring it up when nobody needs it` +
            (missing.includes("app") ? ", and never ask for a link to an app." : ".")
          : "Never guess one.");
  return [`[Note from Sticks] The business you work in: ${d.business}.`, ...known, ask].filter(Boolean).join(" ");
}

export type NoteDeps = {
  stick: (id: string) => Promise<{ id: string; spawnKey: string | null } | undefined>;
  /** Who this turn is for, by name, when a person waits on it; undefined in a routine or with nobody there. */
  asker: (stick: string, runId: string) => Promise<string | undefined>;
  gateway: (stick: string, requestedBy?: string) => Promise<GatewayCall | undefined>;
  /** The hours the owner gave; undefined while they are only the ready-made ones. */
  hours: (stick: string) => Promise<Hours | undefined>;
  now?: () => number;
};

export class BusinessDetails {
  private readonly kept = new Map<string, { until: number; details: Details | undefined }>();
  constructor(private readonly d: NoteDeps) {}

  private async read(stick: string, who: string | undefined): Promise<Details | undefined> {
    const now = this.d.now?.() ?? Date.now();
    const key = `${stick} ${(who ?? "").toLowerCase()}`;
    const had = this.kept.get(key);
    if (had && had.until > now) return had.details;
    const call = await this.d.gateway(stick, who);
    const details = call ? readDetails(await call(TOLD_CMD, {}).catch(() => undefined)) : undefined;
    if (this.kept.size > 5000) this.kept.clear();
    this.kept.set(key, { until: now + (details ? KEPT_MS : NONE_MS), details });
    return details;
  }

  /** What one Stick saved, every Stick hears at its next turn. */
  readonly changed = (): void => this.kept.clear();

  /** For sticksRunNotes (patch 0075). */
  readonly note = async (r: { runId: string; botId: string; trigger: string }): Promise<string | undefined> => {
    if (r.trigger === "messaging") return undefined; // somebody in a chat app, who may be anybody
    const stick = await this.d.stick(r.botId);
    if (!stick || OUTSIDE.some((p) => (stick.spawnKey ?? "").startsWith(p))) return undefined;
    const who = await this.d.asker(r.botId, r.runId).catch(() => undefined);
    const details = await this.read(r.botId, who);
    return details ? detailsNote(details, stick, await this.d.hours(r.botId).catch(() => undefined), who !== undefined) : undefined;
  };
}

export type SaveDeps = {
  /** What people typed in this chat of this Stick lately. */
  typed: (threadId: string, stick: string) => Promise<string[]>;
  gateway: (stick: string, requestedBy: string) => Promise<GatewayCall | undefined>;
  changed: () => void;
};
export type SaveReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

const NONE = ["none", "no"];
const bare = (s: string): string => s.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
const digits = (s: string): string => s.replace(/\D/g, "");

/** One save_business_details call from a Stick's run. Pure apart from deps; tested. */
export async function saveBusinessDetails(deps: SaveDeps, stick: string, threadId: string, requestedBy: string | undefined, body: Record<string, unknown>): Promise<SaveReply> {
  const no = (status: 400 | 403 | 503, error: string): SaveReply => ({ status, body: { error: `${error} Nothing was changed.` } });
  const given: Record<string, string> = {};
  for (const key of ["website", "app", "phone"] as const) {
    const v = body[key];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string") return no(400, `${key} must be text, as they typed it.`);
    if (v.trim()) given[key] = v.trim();
  }
  if (!Object.keys(given).length) return no(400, "Give the website, the app or the phone number, as they typed it.");
  const who = (requestedBy ?? "").trim();
  if (!who) return no(403, "Only the person who runs the business says this. Ask in the chat, and save it once they answer.");
  const texts = await deps.typed(threadId, stick);
  const isNone = (v: string) => NONE.includes(v.toLowerCase());
  const unsaid = (what: string) => no(400, `They did not type that ${what} in this chat. Ask them to type it, and save it exactly like that.`);
  if (given.website && !isNone(given.website) && !typedIn(texts, bare(given.website))) return unsaid("website");
  if (given.app && !isNone(given.app) && given.app.toLowerCase() !== "yes" && !typedIn(texts, given.app)) return unsaid("name of an app");
  if (given.phone && (digits(given.phone).length < 7 || !texts.some((t) => digits(t).includes(digits(given.phone!))))) return unsaid("phone number");
  const call = await deps.gateway(stick, who);
  if (!call) return no(503, "This Stick has no Pulsar account yet.");
  const said = (await call(SAVE_CMD, { ...given, ...(body.changed === true ? { changed: 1 } : {}) })) as Record<string, unknown> | null | undefined;
  if (typeof said?.website !== "string") {
    const why = [said?.problem, said?.message, said?.error].find((w): w is string => typeof w === "string" && w !== "");
    return no(400, why ?? "Pulsar did not save it.");
  }
  deps.changed();
  return {
    status: 200,
    body: {
      website: said.website || (said.no_website ? "none" : ""),
      app: said.app || (said.no_app ? "none" : ""),
      phone: said.phone ?? "",
      note: "Saved for every Stick of this business. Say so in a few words, and go on with what they asked.",
    },
  };
}
