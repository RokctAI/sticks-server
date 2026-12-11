// Offer only what works now (Ray 2026-12-11, after Duet offered "Remind me at 7 PM", then said it needed Google
// Calendar). Any suggestion or quick-reply a Stick puts in front of a person passes through offerable(): an offer
// whose needs are not all connected is dropped (or turned into a "connect X first" ask by the caller). Reminders
// need nothing: they run as the Stick's own routine, and a connected calendar is only an extra copy.
export type Need = "mail" | "calendar" | "computer" | "pulsar" | "phone" | "whatsapp";

export type Offer = { kind: string; label: string; needs?: Need[] };

/** What each kind of offer needs at the least. A reminder needs nothing (in-app routine). */
const MIN_NEEDS: Record<string, Need[]> = {
  reminder: [],
  email_reply: ["mail"],
  meeting: ["calendar"],
  browse: ["computer"],
};

export function needsOf(o: Offer): Need[] {
  return [...new Set([...(MIN_NEEDS[o.kind] ?? []), ...(o.kind === "reminder" ? [] : o.needs ?? [])])];
}

export function offerable(o: Offer, connected: Iterable<Need>): boolean {
  const have = new Set(connected);
  return needsOf(o).every((n) => have.has(n));
}

/** Keeps only offers the Stick can carry out now. */
export function onlyDoable(offers: Offer[], connected: Iterable<Need>): Offer[] {
  const have = [...connected];
  return offers.filter((o) => offerable(o, have));
}

/** Where a reminder goes: always the in-app routine; the calendar too only when one is connected. */
export function reminderTargets(connected: Iterable<Need>): ("routine" | "calendar")[] {
  return new Set(connected).has("calendar") ? ["routine", "calendar"] : ["routine"];
}
