import { describe, expect, it } from "vitest";
import { FOLLOW_UP_PROMPT } from "./follow-up-watch.js";
import { inboxWatch, inboxWatchPrompt } from "./lead-stick.js";
import { APPS } from "./mail-tracking.js";
import { CHECK_TOOLS, NEW_WORK_TOOLS, opensMail } from "./mailbox-check.js";
import { PLUGIN_TOOL_INDEX } from "./plugin-tools.js";

describe("what a check of an owner's mailbox may do (agent queue item 402)", () => {
  it("only reads that mailbox: no sending, sorting or unsubscribing, and no other app", () => {
    expect([...CHECK_TOOLS.gmail].sort()).toEqual(["gmail_awaiting_reply", "gmail_open_file", "gmail_read", "gmail_search", "gmail_send_as", "gmail_senders", "gmail_unsubscribed"]);
    expect([...CHECK_TOOLS.email].sort()).toEqual(["email_folders", "email_open_file", "email_read", "email_search", "email_senders", "email_unsubscribed"]);
    for (const app of APPS) expect(CHECK_TOOLS[app].has(inboxWatch(app).tool)).toBe(true);
  });

  it("knows every mail tool, in whichever app", () => {
    const mail = [...PLUGIN_TOOL_INDEX.keys()].filter(opensMail);
    expect(mail).toEqual(expect.arrayContaining([...CHECK_TOOLS.gmail, "gmail_send", "gmail_sort", "m365_list_mail", "m365_send_mail"]));
    expect(opensMail("email_search")).toBe(true);
    for (const other of ["m365_list_events", "xero_list_invoices", "pulsar_find"]) expect(opensMail(other)).toBe(false);
  });

  it("sets up nothing that would go on after it is off", () => {
    expect(NEW_WORK_TOOLS).toEqual(["schedule_create", "schedule_update", "track_email", "ask_chief", "archive_project", "delete_project", "send_paper", "save_products", "record_sale"]);
  });

  it("the Stick is told it only reads there, and sends nothing without the owner's yes", () => {
    for (const prompt of [...APPS.map(inboxWatchPrompt), FOLLOW_UP_PROMPT]) {
      expect(prompt).toContain("you only read");
      expect(prompt).toContain("without the owner's yes");
    }
    expect(inboxWatchPrompt("gmail")).toContain("gmail_sort");
    expect(inboxWatchPrompt("email")).toContain("email_move");
    expect(inboxWatchPrompt("email")).not.toContain("gmail");
  });
});
