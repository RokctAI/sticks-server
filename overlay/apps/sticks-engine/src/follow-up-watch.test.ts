import { describe, expect, it } from "vitest";
import { FOLLOW_UP_PROMPT } from "./follow-up-watch.js";
import { INBOX_WATCH_PROMPT } from "./lead-stick.js";

describe("waiting on replies (Inbox Zero idea: track mail the owner is waiting on)", () => {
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
