import { describe, expect, it } from "vitest";
import { ensureFollowUpWatch, FOLLOW_UP_CRON, FOLLOW_UP_NAME, FOLLOW_UP_PROMPT } from "./follow-up-watch.js";
import { INBOX_WATCH_PROMPT } from "./lead-stick.js";

function fakeDb(gmail: boolean, existing = false) {
  const inserted: unknown[][] = [];
  const query = async (text: string, values: unknown[] = []) => {
    if (text.includes("FROM bots")) return [{ id: "lead", spaceId: "s1", userId: "u1" }];
    if (text.includes("FROM connections")) return gmail ? [{ id: "c1" }] : [];
    if (text.includes("FROM routines")) return existing && values[1] === FOLLOW_UP_NAME ? [{ id: "r" }] : [];
    if (text.includes("INSERT INTO routines")) {
      inserted.push(values);
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return { query, inserted, hasGmail: async () => gmail };
}

describe("waiting on replies (Inbox Zero idea: track mail the owner is waiting on)", () => {
  it("is added to the lead Stick once Gmail is connected, on weekdays at 10:00, and its first run is queued", async () => {
    const db = fakeDb(true);
    const woken: string[] = [];
    expect(await ensureFollowUpWatch(db.query, "Africa/Johannesburg", async (id) => woken.push(id), db.hasGmail, new Date("2026-12-11T06:00:00Z"))).toBe(1);
    expect(db.inserted[0]![4]).toBe(FOLLOW_UP_NAME);
    expect(db.inserted[0]![6]).toEqual([FOLLOW_UP_CRON]);
    expect(woken).toEqual([db.inserted[0]![0]]);
  });

  it("waits for Gmail, and never re-adds one the owner paused", async () => {
    expect(await ensureFollowUpWatch(fakeDb(false).query, "UTC", async () => 0, fakeDb(false).hasGmail)).toBe(0);
    expect(await ensureFollowUpWatch(fakeDb(true, true).query, "UTC", async () => 0, fakeDb(true).hasGmail)).toBe(0);
  });

  it("only drafts: nothing is sent without the owner's yes", () => {
    expect(FOLLOW_UP_PROMPT).toContain("gmail_awaiting_reply");
    expect(FOLLOW_UP_PROMPT).toContain("Never send without the owner's yes");
  });
});

describe("inbox watch applies the owner's rules and blocks cold email", () => {
  it("names the rules memory, the sort tool and the cold email label, and never replies to cold email", () => {
    expect(INBOX_WATCH_PROMPT).toContain("Email rules");
    expect(INBOX_WATCH_PROMPT).toContain("gmail_sort");
    expect(INBOX_WATCH_PROMPT).toContain("'Cold email'");
    expect(INBOX_WATCH_PROMPT).toContain("never reply to it");
  });
});
