// Reminders before a bid closes and before a paper runs out (tender-reminders.ts).
import { describe, expect, it } from "vitest";
import type { TenderAskDeps } from "./tender-asks.js";
import { closingNote, paperNote, remindOfTenders } from "./tender-reminders.js";

const chief = (id: string) => ({ id, spaceId: `space-${id}`, userId: `owner-${id}` });
const BID = { title: "Fibre in Musina", kind: "tender", closes: "2027-01-08", left: 7, open: ["Price schedule", "Sign"], more: 1, papers: [] };

describe("the words", () => {
  it("say when it closes and what is open", () => {
    expect(closingNote(BID)).toBe('Reminder: "Fibre in Musina" closes on Fri 8 Jan, in 7 days. Still open: Price schedule, Sign and 1 more.');
    expect(closingNote({ ...BID, left: 1, open: ["Sign"], more: 0, papers: ["B-BBEE expired on 2027-01-02"] })).toBe('Reminder: "Fibre in Musina" closes tomorrow, Fri 8 Jan. Still open: Sign. Papers: B-BBEE expired on 2027-01-02.');
    expect(closingNote({ ...BID, left: 0, open: [], more: 0 })).toBe('Reminder: "Fibre in Musina" closes today, Fri 8 Jan. Its work is done, but nothing here says that it was handed in. Tell me when it is.');
    for (const bad of [{}, { ...BID, left: -1 }, { ...BID, closes: "" }]) expect(closingNote(bad)).toBe("");
  });
  it("say which paper runs out, and where a new one goes", () => {
    expect(paperNote({ label: "Letter of good standing (COIDA)", expires: "2027-04-30", left: 30 })).toBe(
      "Your Letter of good standing (COIDA) runs out on Fri 30 Apr. A bid that asks for it needs a new one. When you have it, add it on your profile, under Tenders and grants, Your documents.");
    expect(paperNote({ label: "CSD registration", expires: "2027-04-30", left: -1 })).toContain("ran out on Fri 30 Apr");
    expect(paperNote({ label: "CSD registration", expires: "2027-04-30", left: 0 })).toContain("runs out today");
    expect(paperNote({ label: "", expires: "2027-04-30", left: 3 })).toBe("");
  });
});

describe("the hourly look", () => {
  const deps = (answers: Record<string, unknown>, allowed = (_: string) => true) => {
    const said: [string, string][] = [];
    const asked: [string, string, unknown][] = [];
    return {
      said, asked,
      deps: {
        chiefs: async () => Object.keys(answers).map(chief),
        allowed: async (id: string) => allowed(id),
        localNow: () => "2027-01-01T09:00",
        pulsarForOwner: async (lead: { id: string }, cmd: string, payload: unknown) => {
          asked.push([lead.id, cmd, payload]);
          const a = answers[lead.id];
          if (a instanceof Error) throw a;
          return a;
        },
        postNote: async (lead: { id: string }, text: string) => void said.push([lead.id, text]),
      } as unknown as TenderAskDeps,
    };
  };
  it("each business hears its own in its own chat; one that fails or an older Pulsar keeps no other from it", async () => {
    const w = deps({ a: { closing: [BID], papers: [{ label: "CSD registration", expires: "2027-01-31", left: 30 }] }, b: new Error("down"), c: { status: "error", message: "unknown call" }, d: { closing: [], papers: [] }, e: { closing: [{ ...BID, title: "Clinic" }] } });
    expect(await remindOfTenders(w.deps)).toBe(3);
    expect(w.said.map(([id, text]) => [id, text.slice(0, 18)])).toEqual([["a", 'Reminder: "Fibre i'], ["a", "Your CSD registrat"], ["e", 'Reminder: "Clinic"']]);
    expect(w.asked[0]).toEqual(["a", "api.sticks.tenders.reminders", { now: "2027-01-01T09:00" }]);
  });
  it("a plan without tenders is left alone", async () => {
    const w = deps({ a: { closing: [BID] } }, () => false);
    expect(await remindOfTenders(w.deps)).toBe(0);
    expect(w.asked).toEqual([]);
  });
});
