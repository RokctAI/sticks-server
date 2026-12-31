// The clock of a bid and of the papers (Ray 2026-12-28: "Verify we didn't lose anything"). The older tender app mailed its
// owner when a bid was about to close with work open and when a paper ran out; Sticks had lost both. Pulsar says what there
// is to say, each thing once and never at night (api.sticks.tenders.reminders); the chief of staff says it in its chat as a
// plain line: no model turn, no credits.
import type { Lead, TenderAskDeps } from "./tender-asks.js";

type Closing = { title?: unknown; kind?: unknown; closes?: unknown; left?: unknown; open?: unknown; more?: unknown; papers?: unknown };
type Paper = { label?: unknown; expires?: unknown; left?: unknown };

const str = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
const list = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** "Fri 8 Jan" from "2027-01-08". */
const dayWords = (iso: string): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso : `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};
const joined = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? ""));

export function closingNote(c: Closing): string {
  const left = Number(c.left);
  const day = dayWords(str(c.closes));
  if (!str(c.closes) || !Number.isFinite(left) || left < 0) return "";
  const when = left === 0 ? `today, ${day}` : left === 1 ? `tomorrow, ${day}` : `on ${day}, in ${left} days`;
  const more = Number(c.more) || 0;
  const open = [...list(c.open), ...(more > 0 ? [`${more} more`] : [])];
  const papers = list(c.papers);
  const what = str(c.title) || (c.kind === "grant" ? "Your grant application" : "Your tender");
  return [
    `Reminder: "${what}" closes ${when}.`,
    open.length ? `Still open: ${joined(open)}.` : "",
    papers.length ? `Papers: ${papers.join("; ")}.` : "",
    open.length || papers.length ? "" : "Its work is done, but nothing here says that it was handed in. Tell me when it is.",
  ].filter(Boolean).join(" ");
}

export function paperNote(p: Paper): string {
  const left = Number(p.left);
  const label = str(p.label);
  if (!label || !str(p.expires) || !Number.isFinite(left)) return "";
  const day = dayWords(str(p.expires));
  const it = left < 0 ? `ran out on ${day}` : left === 0 ? "runs out today" : `runs out on ${day}`;
  return `Your ${label} ${it}. A bid that asks for it needs a new one. When you have it, add it on your profile, under Tenders and grants, Your documents.`;
}

/** Every hour, after the briefings. Returns how many lines were posted. An older Pulsar doesn't know the call. */
export async function remindOfTenders(deps: TenderAskDeps): Promise<number> {
  let said = 0;
  for (const chief of (await deps.chiefs()) as Lead[]) {
    try {
      if (!(await deps.allowed(chief.id).catch(() => false))) continue;
      const got = (await deps.pulsarForOwner(chief, "api.sticks.tenders.reminders", { now: deps.localNow() }).catch(() => undefined)) as { closing?: Closing[]; papers?: Paper[] } | undefined;
      for (const note of [...(got?.closing ?? []).map(closingNote), ...(got?.papers ?? []).map(paperNote)]) {
        if (!note) continue;
        await deps.postNote(chief, note);
        said++;
      }
    } catch (error) {
      console.error("tender reminders: a business's look failed", { bot: chief.id, error: String(error) });
    }
  }
  return said;
}
