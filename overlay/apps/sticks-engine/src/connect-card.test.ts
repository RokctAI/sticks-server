import { describe, expect, it } from "vitest";
import { booksAreHere, BOOKS_ELSEWHERE_NOTE, BOOKS_HERE_NOTE, canConnect, connectCard, missingInBrief, missingNeeds, missingNote, needOf, standing, type States } from "./connect-card.js";
import { answerCard } from "./waiting.js";

const off = { connected: false };
const nothing: States = { gmail: off, m365: off, email: off, google_calendar: off, xero: off, sage: off };

describe("what a Stick asked to connect", () => {
  it("knows each app by its id, its name and the words people use", () => {
    for (const said of ["mailbox", "Email", "e-mail", "inbox"]) expect(needOf(said), said).toBe("mailbox");
    expect(needOf("gmail")).toBe("gmail");
    expect(needOf("Google Calendar")).toBe("google_calendar");
    expect(needOf("Microsoft 365")).toBe("m365");
    expect(needOf("Outlook")).toBe("m365");
    expect(needOf("GitHub")).toBe("github");
    expect(needOf("LinkedIn")).toBe("linkedin");
    for (const said of ["", "  ", 7, undefined, "Pagesnap", "slack"]) expect(needOf(said), String(said)).toBeUndefined();
  });
});

describe("whether something is missing", () => {
  it("any one mailbox is a mailbox", () => {
    expect(standing(nothing, "mailbox")).toBe("missing");
    for (const app of ["gmail", "m365", "email"]) expect(standing({ ...nothing, [app]: { connected: true } }, "mailbox"), app).toBe("connected");
  });
  it("claims nothing when Pulsar did not say for one of them, or the plan has none", () => {
    expect(standing({ ...nothing, gmail: {} }, "mailbox")).toBe("unknown");
    expect(standing({}, "mailbox")).toBe("unknown");
    expect(missingNeeds({ gmail: {}, email: off })).toEqual([]);
  });
  it("offers only a sign-in that works here: not one without its key, nor an app that another one took the job of", () => {
    expect(canConnect(nothing, "mailbox")).toEqual(["gmail", "email"]);
    expect(canConnect({ ...nothing, m365: { connected: false, ready: true } }, "mailbox")).toEqual(["gmail", "m365", "email"]);
    expect(canConnect({ ...nothing, gmail: { connected: false, ready: false } }, "mailbox")).toEqual(["email"]);
    expect(canConnect({ ...nothing, gmail: { connected: false, paused: true } }, "mailbox")).toEqual(["email"]);
    expect(missingNeeds(nothing)).toEqual(["mailbox", "sage"]);
    // LinkedIn stays away until this server has its key there (Ray 2026-12-28).
    for (const linkedin of [off, { connected: false, ready: false }]) expect(missingNeeds({ ...nothing, linkedin })).toEqual(["mailbox", "sage"]);
    expect(missingNeeds({ ...nothing, linkedin: { connected: false, ready: true } })).toEqual(["mailbox", "linkedin", "sage"]);
    expect(missingNeeds({ ...nothing, xero: { connected: false, ready: true } })).toEqual(["mailbox", "xero", "sage"]);
  });
});

describe("a business's books are here (Ray 2027-01-02)", () => {
  it("no accounting program is missing then, and the rest still is", () => {
    const ready: States = { ...nothing, xero: { connected: false, ready: true }, quickbooks: { connected: false, ready: true } };
    expect(missingNeeds(ready)).toEqual(["mailbox", "quickbooks", "xero", "sage"]);
    expect(missingNeeds(ready, true)).toEqual(["mailbox"]);
  });
  it("unless the part is off, the company picked another home for them, or somebody connected their own program", () => {
    const here = { open: true, paused: [], states: nothing };
    expect(booksAreHere(here)).toBe(true);
    expect(booksAreHere({ ...here, open: false })).toBe(false);
    expect(booksAreHere({ ...here, paused: ["pulsar-accounts"] })).toBe(false);
    expect(booksAreHere({ ...here, paused: ["pulsar-crm"] })).toBe(true);
    expect(booksAreHere({ ...here, states: { ...nothing, xero: { connected: true } } })).toBe(false);
  });
  it("the note goes before what a Stick was hired with or wrote down, and an owner who uses another program can say so", () => {
    expect(BOOKS_HERE_NOTE).toMatch(/Never ask or write down which accounting program .* whatever your instructions, a brief or your notes say/);
    expect(BOOKS_HERE_NOTE).toContain("no cash-up, float or cash difference belongs to it");
    expect(BOOKS_ELSEWHERE_NOTE).toMatch(/Only when the person themselves says .* connect_app/);
    for (const app of ["quickbooks", "xero", "sage"]) expect(needOf(app)).toBe(app);
  });
});

describe("the line a Stick starts its work with", () => {
  it("says what is missing and to show the card before it drafts", () => {
    const note = missingNote(["mailbox", "sage"])!;
    expect(note).toContain('"mailbox": Gmail or any other');
    expect(note).toContain('Sage ("sage")');
    expect(note).toMatch(/call connect_app .* FIRST, before you write, draft/);
    expect(note).not.toContain("go on without");
  });
  it("is not there when nothing is missing", () => {
    expect(missingNote([])).toBeUndefined();
    expect(missingInBrief([])).toBeUndefined();
  });
  it("offers to connect with the card alone, never as a choice of a question", () => {
    expect(missingNote(["github"])).toContain("never make that a choice in ask_user");
    expect(missingInBrief(["mailbox", "github"])).toMatch(/a mailbox, GitHub\. Do not offer to connect any of these/);
  });
  it("shows no card again today to somebody who chose to go on without it", () => {
    expect(missingNote(["mailbox", "sage"], ["mailbox"])).toContain("go on without a mailbox");
    expect(missingNote(["sage"], ["mailbox"])).not.toContain("go on without");
  });
});

describe("the card", () => {
  it("has a button for each way in, and two ways out", () => {
    const card = connectCard("mailbox", ["gmail", "email"]);
    expect(card.text).toMatch(/^No mailbox is connected/);
    expect(card.actions).toEqual([
      { id: "connect_gmail", label: "Connect Gmail" },
      { id: "connect_email", label: "Connect another mailbox" },
      { id: "go_on", label: "Go on without it" },
      { id: "not_now", label: "Not now" },
    ]);
    expect(JSON.parse(card.detail)).toEqual({ connect_app: { need: "mailbox", name: "", apps: ["gmail", "email"] } });
    expect(connectCard("google_calendar", ["google_calendar"]).text).toMatch(/^Google Calendar isn't connected/);
  });
  it("shows no facts meant for the app on the website", () => {
    const card = connectCard("mailbox", ["gmail"]);
    const block = { kind: "ask", text: card.text, detail: card.detail, detailFormat: "code", status: "pending", actions: card.actions };
    expect(answerCard({ waiting: {} as never, block, blocks: [block] }).detail).toBe("");
  });
});
