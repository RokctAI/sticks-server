import { describe, expect, it } from "vitest";
import { FOLLOW_UP_PROMPT } from "./follow-up-watch.js";
import { INBOX_WATCH, INBOX_WATCH_PROMPT } from "./lead-stick.js";
import { CHECK_ACTIONS, CHECK_TOOLS, checkCard, opensMail } from "./mailbox-check.js";
import { PLUGIN_TOOL_INDEX } from "./plugin-tools.js";

describe("what a check of an owner's mailbox may do (agent queue item 402)", () => {
  it("only reads Gmail: no sending, sorting or unsubscribing, and no other app", () => {
    expect([...CHECK_TOOLS].sort()).toEqual(["gmail_awaiting_reply", "gmail_read", "gmail_search", "gmail_send_as", "gmail_senders", "gmail_unsubscribed"]);
    expect(CHECK_TOOLS.has(INBOX_WATCH.tool)).toBe(true);
  });

  it("knows every mail tool, in whichever app", () => {
    const mail = [...PLUGIN_TOOL_INDEX.keys()].filter(opensMail);
    expect(mail).toEqual(expect.arrayContaining([...CHECK_TOOLS, "gmail_send", "gmail_sort", "m365_list_mail", "m365_send_mail"]));
    expect(opensMail("email_search")).toBe(true);
    for (const other of ["m365_list_events", "xero_list_invoices", "pulsar_find"]) expect(opensMail(other)).toBe(false);
  });

  it("the card names the owner, what is read, who else can see it, and how to stop it", () => {
    const { text, detail } = checkCard("Ann");
    expect(JSON.parse(detail)).toEqual({ mailbox_check: { owner: "Ann", app: "Gmail" } });
    expect(text).toMatch(/^Ann, may I check your Gmail by myself\?/);
    for (const said of ["never send, move or delete", "other owners and admins", "nothing until you say yes", "switch it off any time in Plugins"]) expect(text).toContain(said);
    expect(CHECK_ACTIONS.map((a) => a.id)).toEqual(["check_mailbox", "not_now"]);
  });

  it("the Stick is told it only reads there, and sends nothing without the owner's yes", () => {
    for (const prompt of [INBOX_WATCH_PROMPT, FOLLOW_UP_PROMPT]) {
      expect(prompt).toContain("you only read");
      expect(prompt).toContain("without the owner's yes");
    }
  });
});
