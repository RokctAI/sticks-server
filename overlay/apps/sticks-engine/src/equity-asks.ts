// Investors, suggested rarely (Ray 2026-12-24: "Yes, build equity"). Equity is money for a share of the business, so a
// Stick may bring it up only when the owner has switched on "open to investors" (off until then), when tenders, grants
// and a loan together can't bring what the plan needs, and when the business has real sales and books. At most once in
// half a year. Nothing goes to an investor without the owner's yes.
//
// The rules are plain code in Pulsar (the tenders plugin's equity.py): a Stick names the need, Pulsar reads the switch
// and the books and says yes or no. On a yes this file posts one card at the business's chief of staff, through the same
// ask as a tender (tender-asks.ts), so it is shown once per business and only its owner answers. No model is called for
// it. A yes opens a project to get ready in and starts the chief on that; it approaches nobody.
//
// What keeps a message from an investor: the approval card before every email (patch 0112: no "Always allow", no
// reviewer and no "Never ask" skips it when the mail is about investing or goes to a funder), and the lock on the last
// Submit on a funder's site (tender-submit-lock.ts).
import type { BusinessChief } from "./business-chiefs.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { keepAsk, type PostedAsk, TENDER_ACCEPT_CREDITS, TENDER_ASKS_TABLE_SQL, type TenderAskDeps, type TenderDetails } from "./tender-asks.js";

export const EQUITY = "equity";
/** The ids are the tender card's, so one hook takes both answers. */
export const EQUITY_CARD = {
  actions: [
    { id: "accept", label: "Get me ready" },
    { id: "decline", label: "Not now" },
  ],
  task: "Investor suggestion (posted without a model turn)",
} as const;

export type Funder = { name?: unknown; short?: unknown; about?: unknown; asks?: unknown; website?: unknown };
/** What Pulsar's equity_check gives for the card. No figure from the books is in it. */
export type EquityOffer = { title?: unknown; amount?: unknown; short?: unknown; funders?: unknown; fit?: unknown };

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const list = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export const NOTHING_GOES_OUT = "Nothing goes to an investor until you say yes to that message.";
/** What a Stick hears with a no, whichever rule said it. */
export const DONT_MENTION =
  "Don't suggest, mention or hint at investors, shares or equity to the owner. Help with tenders, grants, a loan, or doing it in smaller steps.";

function funderLine(f: Funder): string {
  const name = str(f.name);
  const asks = list(f.asks)[0];
  return name ? clip(asks ? `${name}: ${asks.charAt(0).toLowerCase()}${asks.slice(1)}` : name, 120) : "";
}

/** The card's words. Worded as the Stick's own thought, from a template, no model. */
export function equityAskText(offer: EquityOffer, business = ""): { text: string; detail: string; tender: TenderDetails } {
  const funders = (Array.isArray(offer.funders) ? offer.funders : []) as Funder[];
  const title = clip(str(offer.title) || "The money your plan needs", 300);
  const amount = str(offer.amount);
  const who = business.trim();
  const text = `An investor could fit ${who || "your business"} here: ${title}${amount ? `, ${amount}` : ""}. They'd get a share of the business. Shall I help you get ready?`;
  const tender: TenderDetails = {
    kind: EQUITY,
    title,
    number: "",
    ...(who ? { business: clip(who, 200) } : {}),
    issuer: funders.map((f) => str(f.short) || str(f.name)).filter(Boolean).join(", "),
    closes: "",
    daysLeft: null,
    summary: "An investor puts money in and gets a share of the business. You don't pay it back like a loan, but you own less and they have a say.",
    value: amount,
    location: "",
    category: "",
    requirements: funders.map(funderLine).filter(Boolean),
    missing: [],
    fit: list(offer.fit).map((x) => clip(x, 120)),
    onAccept: `I open a project, get your books and a one-page story ready, and list what each funder asks. ${NOTHING_GOES_OUT}`,
    credits: TENDER_ACCEPT_CREDITS,
    documents: [],
  };
  const lines = [tender.summary, tender.value ? `Amount: ${tender.value}` : "", tender.issuer ? `Could fund it: ${tender.issuer}` : "", NOTHING_GOES_OUT];
  return { text, detail: lines.filter(Boolean).join("\n"), tender };
}

/** What the chief is told after the owner's yes: get ready, and stop before anybody hears of it. */
export function equityPrompt(project: unknown): string {
  const p = (project && typeof project === "object" ? project : {}) as { name?: unknown };
  const where = str(p.name)
    ? `Pulsar opened project ${str(p.name)} with the tasks to get ready; here it is as JSON:`
    : "Pulsar could not open a project for it, so there is no task list: tell the owner that in one line. Here is what it is about, as JSON:";
  return [
    "The owner wants to get ready for investors. That is a yes to getting ready, not to approaching anybody.",
    where,
    JSON.stringify(project ?? {}),
    "Work through it in this order: 1) from Pulsar only, the last twelve months: sales, costs, what customers owe, what the",
    "business owes; name what is missing or doesn't add up; 2) one page on the business: what it does, who buys, what the",
    "money is for and what it brings in, with no number that isn't in the books; 3) the company papers the owner must still",
    "get; 4) for each funder in the JSON, read its own site and say in two lines whether the business meets what it asks and",
    "what is missing; 5) then show the owner what is ready and ask which funder, if any, to approach.",
    "Rules: never say what a share is worth or how much of the business to give: an accountant or attorney does that with the",
    "owner. Never write to, call, or fill in a form for a funder or investor before the owner has said yes to that one",
    "message. Never offer shares in public, in a post, an advert or a mail to many people: a private company may not. Say",
    "plainly when a grant or a loan turns out to be enough after all.",
  ].join(" ");
}

export type EquityDeps = Pick<TenderAskDeps, "query" | "chiefs" | "businessName" | "allowed" | "pulsar" | "postAsk" | "withdrawAsk">;
export type EquityAnswer = { status: "asked" | "no"; why?: string; note: string };

const no = (why: string): EquityAnswer => ({ status: "no", why, note: DONT_MENTION });

type OpenCard = { bot_id: string; run_id: string; message_id: string };

const openCards = async (query: SqlQuery, org?: string): Promise<OpenCard[]> =>
  (await query(
    `SELECT a.bot_id, a.run_id, a.message_id FROM sticks_tender_asks a JOIN bots b ON b.id = a.bot_id JOIN spaces s ON s.id = b."spaceId"
      WHERE a.kind = 'equity' AND a.answer IS NULL AND ($1::text IS NULL OR s."organizationId" = $1)`,
    [org ?? null],
  )) as OpenCard[];

/** Two Sticks of one business that ask at the same moment get one card. */
const busy = new Map<string, Promise<unknown>>();

/**
 * A Stick asks whether investors may be suggested for one need (tool tenders_equity). Pulsar decides; the card goes to the
 * business's chief of staff, whichever of its Sticks asked. The Stick gets back whether the owner was asked, or no and why.
 */
export async function suggestEquity(deps: EquityDeps, stickId: string, need: Record<string, unknown>): Promise<EquityAnswer> {
  const org = ((await deps.query(`SELECT s."organizationId" AS org FROM bots b JOIN spaces s ON s.id = b."spaceId" WHERE b.id = $1`, [stickId])) as Array<{ org: string }>)[0]?.org;
  const chief = org ? (await deps.chiefs()).find((c) => c.org === org) : undefined;
  if (!org || !chief) return no("This business has no chief of staff to bring it to the owner.");
  const turn = (busy.get(org) ?? Promise.resolve()).then(() => suggestTo(deps, chief, need));
  const settled = turn.catch(() => undefined);
  busy.set(org, settled);
  try {
    return await turn;
  } finally {
    if (busy.get(org) === settled) busy.delete(org);
  }
}

async function suggestTo(deps: EquityDeps, chief: BusinessChief, need: Record<string, unknown>): Promise<EquityAnswer> {
  if (!(await deps.allowed(chief.id).catch(() => false))) return no("This business's plan has no tenders and funding.");
  await deps.query(TENDER_ASKS_TABLE_SQL, []);
  if ((await openCards(deps.query, chief.org)).length) return no("The owner has an open question about investors already.");
  const { purpose, amount, field, from_tenders, from_grants, from_loan } = need;
  const got = (await deps.pulsar(chief.id, "api.sticks.tenders.equity_check", { purpose, amount, field, from_tenders, from_grants, from_loan })) as
    | { status?: unknown; why?: unknown; message?: unknown; slug?: unknown; offer?: EquityOffer }
    | undefined;
  const slug = str(got?.slug);
  if (got?.status !== "fits" || !slug || !got.offer) return no(str(got?.why) || str(got?.message) || "It could not be checked now.");
  const { text, detail, tender } = equityAskText(got.offer, await deps.businessName(chief).catch(() => ""));
  const ask: PostedAsk | undefined = await deps.postAsk(chief, text, detail, tender, EQUITY_CARD);
  if (!ask) return no("The owner's chat could not be reached.");
  await keepAsk(deps.query, chief.id, EQUITY, slug, ask);
  await deps.pulsar(chief.id, "api.sticks.tenders.equity_shown", { slug });
  return { status: "asked", note: "The owner has the card now and answers it there. Don't ask about it again, and don't start on it before they say yes." };
}

/** Takes the open cards back of owners who have switched investors off again. Returns how many. */
export async function withdrawClosedEquity(deps: EquityDeps): Promise<number> {
  await deps.query(TENDER_ASKS_TABLE_SQL, []);
  let taken = 0;
  for (const card of await openCards(deps.query)) {
    try {
      const got = (await deps.pulsar(card.bot_id, "api.sticks.tenders.equity_get", {})) as { open?: unknown } | undefined;
      if (got?.open !== false) continue; // an error says nothing about the switch
      const claimed = (await deps.query(`DELETE FROM sticks_tender_asks WHERE run_id = $1 AND message_id = $2 AND answer IS NULL RETURNING 1`, [card.run_id, card.message_id])) as unknown[];
      if (!claimed.length) continue;
      await deps.withdrawAsk({ runId: card.run_id, messageId: card.message_id });
      taken++;
    } catch (error) {
      console.error("investor card could not be checked", { bot: card.bot_id, error: String(error) });
    }
  }
  return taken;
}
