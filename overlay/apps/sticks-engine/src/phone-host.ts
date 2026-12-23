// Our own phone server (agent queue item 482; Ray 2026-12-22: "We hiding it not forgeting it", "move data to backend we
// might migrate the host later so if we change it should change all users using that host").
// The hub's Telephony Settings say where it is, and nothing here keeps a copy: ourPhoneHost asks Pulsar (core
// /phone/host) each time a line is signed in, so a changed setting moves every number of ours at its next call.
// A phone login in a person's Vault is one of two kinds:
//   - a number of ours: its site is OUR_PHONE_LINE, a mark that names no server. The person, the app and a Stick's
//     list of logins see only the mark, never the host.
//   - a number from another provider: its site is that provider's host, which the person typed and can see.
// Apps before agent_sdk 1.159.2 wrote our host into each new line. adoptOurPhoneLines puts the mark on those, for every
// host that is or was ours by the hub's list, and on nothing else.
import type { SqlQuery } from "./plugin-draft-store.js";
import { pulsarCall, targetForOrg, type PulsarTarget } from "./pulsar-link.js";
import { ensureTenantsTable } from "./tenants.js";

/** The site of a phone login on our own server. ".invalid" never resolves, so nothing can be sent to it by mistake. */
export const OUR_PHONE_LINE = "https://our-phone-line.sticks.invalid";
export const PHONE_HOST_PATH = "/phone/host";
export const ADOPT_EVERY_MS = 15 * 60_000;

/** A bare host name in small letters (no scheme, port or path). */
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

export type OurPhoneHost = { host: string; known: string[] };
export type PhoneHostCall = (target: PulsarTarget) => Promise<Record<string, unknown>>;
export type PhoneHostDeps = { query: SqlQuery; secret: string; socketPath?: string; call?: PhoneHostCall };

/** The hub's answer, or undefined when it has no host set or the answer is not usable. Pure; tested. */
export function parsePhoneHost(answer: Record<string, unknown>): OurPhoneHost | undefined {
  const host = answer.ok === true && typeof answer.host === "string" && HOST.test(answer.host) ? answer.host : undefined;
  if (!host) return undefined;
  const known = Array.isArray(answer.known) ? answer.known.filter((h): h is string => typeof h === "string" && HOST.test(h)) : [];
  return { host, known: [...new Set([host, ...known])] };
}

/** Our phone server now, asked through [org]'s Pulsar. Undefined when that Pulsar has none to give or does not answer. */
export async function ourPhoneHost(deps: PhoneHostDeps, org?: string): Promise<OurPhoneHost | undefined> {
  const target = await targetForOrg(deps.query, org, deps.socketPath);
  if (!target) return undefined;
  const send: PhoneHostCall = deps.call ?? ((t) => pulsarCall(t, PHONE_HOST_PATH, deps.secret, {}, 5_000));
  try {
    return parsePhoneHost(await send(target));
  } catch {
    return undefined;
  }
}

/**
 * The host a phone login signs in at: ours from the hub's setting as it stands now, another provider's as the person
 * saved it. Undefined when it cannot be known now, and then the call is not placed. For the SIP leg only: never put it
 * in an answer, an event or a log (say "your phone line").
 */
export async function phoneLineHost(deps: PhoneHostDeps, line: { origin: string; org?: string }): Promise<string | undefined> {
  if (line.origin === OUR_PHONE_LINE) return (await ourPhoneHost(deps, line.org))?.host;
  return URL.canParse(line.origin) ? new URL(line.origin).hostname : undefined;
}

/** Puts our mark on the logins saved with one of our own hosts. Every other login keeps its site. Answers how many. */
export async function markOurPhoneLines(query: SqlQuery, ours: OurPhoneHost): Promise<number> {
  const rows = (await query(
    `UPDATE vault_credentials SET origin = $1 WHERE auth->>'type' = 'login' AND origin = ANY($2::text[]) RETURNING id`,
    [OUR_PHONE_LINE, ours.known.map((h) => `https://${h}`)],
  )) as unknown[];
  return rows.length;
}

/** One pass: asks the first business whose Pulsar knows our host (the answer is the hub's, whoever is asked), then marks. */
export async function adoptOurPhoneLines(deps: PhoneHostDeps): Promise<number> {
  await ensureTenantsTable(deps.query);
  const orgs = (await deps.query(`SELECT org_id AS org FROM sticks_tenants ORDER BY tenant LIMIT 20`, [])) as Array<{ org: string }>;
  for (const org of orgs.length > 0 ? orgs.map((o) => o.org) : [undefined]) {
    const ours = await ourPhoneHost(deps, org);
    if (ours) return markOurPhoneLines(deps.query, ours);
  }
  return 0;
}
