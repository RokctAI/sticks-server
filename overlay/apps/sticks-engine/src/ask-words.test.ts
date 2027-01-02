// What a Stick's question is about, in plain words (ask-words.ts, patch 0094, queue item 759).
import { afterEach, describe, expect, it } from "vitest";
import { buildApprovalAskBlock, sticksAskWords, sticksPlainAsk } from "../../../packages/adapters/src/approvals/approval-ask.ts";
import { sticksTools } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { BUILTIN_TOOL_NAMES } from "../../../packages/contracts/src/bots/builtin-tools.ts";
import { STICKS_PLUGIN_WRITE_TOOLS } from "../../../packages/contracts/src/bots/sticks-plugin-tools.generated.ts";
import { MessageBlock } from "../../../packages/contracts/src/threads/message-blocks.ts";
import { isApprovalAskBlock, toolRequiresApproval } from "../../../packages/core/src/runs/action-approval.ts";
import { editOutgoingDraft, editOwnWords, withOwnWords } from "../../../packages/db/src/threads/outgoing-draft.ts";
import { type Args, askWords, type Look, MAX_ASK, money, named, riskyName, ruleWords, SAY, when } from "./ask-words.js";

const INVOICE = {
  name: "INV-0142", doctype: "Sales Invoice", docstatus: 0, owner: "x", customer: "CUST-1", customer_name: "Sipho Nkosi", currency: "ZAR", grand_total: 2450, due_date: "2026-12-20",
  items: [{ item_name: "Service, December", qty: 1, amount: 2450 }],
};
const nothing: Look = async () => undefined;
const reads = (answers: Record<string, unknown>): Look & { asked: string[] } => {
  const asked: string[] = [];
  return Object.assign(async (tool: string) => (asked.push(tool), answers[tool]), { asked });
};
const ask = (tool: string, args: Args, look: Look = nothing, more: { text?: string; detail?: string; reason?: string } = {}) =>
  askWords({ tool, args, text: "Allow Something?", detail: "", reason: "", stick: "s", thread: "t", run: "r", ...more }, look);
const first = (text: string) => text.split("\n\n")[0]!;

describe("a Stick's question says in plain words what the yes is for", () => {
  it("names the invoice, the customer, the amount and the day, as Pulsar has them", async () => {
    const look = reads({ pulsar_get: { data: INVOICE } });
    const w = await ask("pulsar_submit", { area: "accounts", doctype: "Sales Invoice", name: "INV-0142" }, look);
    expect(first(w.text)).toBe("Make sales invoice INV-0142 final: for Sipho Nkosi, R2,450.00?");
    expect(w.text).toContain("Due on 20 December 2026\n- 1 x");
    expect(w.text).toContain("- 1 x Service, December: R2,450.00");
    expect(w).toMatchObject({ yes: true, action: "Make a Pulsar record final" });
    expect(look.asked).toEqual(["pulsar_get"]);
  });

  it("says whom a payment goes to or comes from", async () => {
    const pay = (payment_type: string) => ask("pulsar_submit", { doctype: "Payment Entry", name: "PAY-1" }, reads({ pulsar_get: { docstatus: 0, payment_type, party_name: "Mokoena Builders", paid_amount: 900, mode_of_payment: "EFT", paid_from: "Main account", paid_from_account_currency: "ZAR" } }));
    expect(first((await pay("Pay")).text)).toBe("Make payment entry PAY-1 final: to Mokoena Builders, R900.00?");
    expect((await pay("Pay")).text).toContain("Mode of payment: EFT\nPaid from: Main account");
    expect(first((await pay("Receive")).text)).toBe("Make payment entry PAY-1 final: from Mokoena Builders, R900.00?");
  });

  it("gives no yes to an invoice it can't read, and says so", async () => {
    for (const look of [nothing, async () => Promise.reject(new Error("down"))] as Look[]) {
      const w = await ask("pulsar_submit", { doctype: "Sales Invoice", name: "INV-0142" }, look);
      expect(w.yes).toBe(false);
      expect(first(w.text)).toBe("I can't say plainly what this is for, so there is no yes here.");
      expect(w.text).toContain("The step: make a Pulsar record final.");
      expect(w.text).toContain("What I don't know: who sales invoice INV-0142 is for and how much it is");
      expect(w.text).toContain("Name: INV-0142");
    }
  });

  it("says on one line what the answer was for, for the card that stays in the chat", async () => {
    const invoice = { area: "accounts", doctype: "Sales Invoice", name: "INV-0142" };
    expect((await ask("pulsar_submit", invoice, reads({ pulsar_get: { data: INVOICE } }))).about).toBe("Make sales invoice INV-0142 final: for Sipho Nkosi, R2,450.00");
    expect((await ask("pulsar_submit", invoice)).about).toBe("Make a Pulsar record final: sales invoice INV-0142");
    expect((await ask("email_send", { to: "zanele@example.com", subject: "Is 12 January good?", body: "Hi" })).about).toBe("Send this email to zanele@example.com: Is 12 January good?");
    expect((await ask("whatsapp_send_text", { to: "27820000000", text: "We are on our way.\nSee you soon" })).about).toBe("Send this WhatsApp message to +27820000000: We are on our way.");
    expect((await ask("claim_email_address", { name: "thandi" })).about).toBe("Take the email address thandi as mine");
    expect((await ask("whatsapp_send_text", { to: "27820000000", text: "a".repeat(900) })).about).toHaveLength(241);
    expect((await ask("email_send", { to: "zanele@example.com", subject: "Quote", body: "a".repeat(9_000) })).about).toBe("Send this email to zanele@example.com: Quote");
  });

  it("puts a rule a Stick offers in plain words, with buttons that say what they do", async () => {
    const offer = (args: Args, detail = "Now: no rule; the approval mode decides\nApplies to: your bots in this Space") => ask("suggest_approval_rule", { names: [], shown: [], target: { scope: "space" }, ...args }, nothing, { detail });
    expect(await offer({ change: "ask", matchKind: "tool", matchValue: "slack_post_message" })).toEqual({
      text: "Add this rule? Your Sticks ask you first: post a message on Slack.",
      about: "Your Sticks ask you first: Post a message on Slack",
      action: "Add a rule", yes: true,
      rule: { change: "ask", kind: "tool", value: "slack_post_message" },
      labels: { allow: "Add rule", deny: "Don't add" },
    });
    const drop = await offer({ change: "remove", matchKind: "tool", matchValue: "gmail_send", shown: [{ matchValue: "gmail_send", effect: "deny" }] }, "Now: x\nWhy: You asked for it");
    expect(drop.text).toBe("Remove this rule? No rule any more, your setting decides: send an email from your Gmail.\n\nYour rule now: they never do this.\nWhy: You asked for it");
    expect(drop.labels).toEqual({ allow: "Remove rule", deny: "Keep it" });
    expect((await offer({ change: "allow", matchKind: "site", matchValue: "sars.gov.za" })).about).toBe("Your Sticks go ahead without asking: The website sars.gov.za");
  });

  it("names every rule in the list without the tool's own spelling, and tells the ways to send an email apart", async () => {
    const all = await Promise.all(Object.keys(SAY).map((name) => ruleWords("tool", name)));
    expect(all.filter((w) => /_|\bbot\b/i.test(w))).toEqual([]);
    expect(await ruleWords("tool", "archive_bot")).toBe("Archive a Stick");
    expect(await ruleWords("tool", "create_reminder")).not.toContain("_");
    expect(await ruleWords("site", "sars.gov.za")).toBe("The website sars.gov.za");
    const sends = ["gmail_send", "m365_send_mail", "email_send", "send_email"];
    expect(new Set(await Promise.all(sends.map((n) => ruleWords("tool", n)))).size).toBe(4);
  });

  it("shows what a change changes, from what to what, and sees through a change that makes a record final", async () => {
    const look = reads({ pulsar_get: INVOICE });
    const w = await ask("pulsar_update", { doctype: "Sales Invoice", name: "INV-0142", fields: { due_date: "2026-12-30" } }, look);
    expect(first(w.text)).toBe("Change sales invoice INV-0142 (for Sipho Nkosi, R2,450.00)?");
    expect(w.text).toContain("Due date: 30 December 2026 (now 20 December 2026)");
    const final = { doctype: "Sales Invoice", name: "INV-0142", fields: { docstatus: 1 } };
    expect(first((await ask("pulsar_update", final, look)).text)).toMatch(/^Make sales invoice INV-0142 final \(for Sipho Nkosi/);
    expect((await ask("pulsar_update", final)).yes).toBe(false);
    expect(first((await ask("pulsar_update", { ...final, fields: { docstatus: 2 } }, look)).text)).toMatch(/^Cancel sales invoice INV-0142/);
  });

  it("shows everything that goes into a new record, and adds nothing up", async () => {
    const w = await ask("pulsar_create", { doctype: "Sales Invoice", fields: { customer: "Zanele Dube", items: [{ item_code: "Chair", qty: 2, rate: 450 }] } });
    expect(first(w.text)).toBe("Make a new sales invoice in Pulsar for Zanele Dube?");
    expect(w.text).toContain("Item code Chair, Qty 2, Rate 450");
    expect(w.text).not.toContain("900");
    expect(w.yes).toBe(true);
  });

  it("shows the VAT number", async () => {
    expect(first((await ask("set_vat_number", { vat_number: "4123456789" })).text)).toBe("Set the business's VAT number to 4123456789?");
    expect((await ask("set_vat_number", { vat_number: "4123456789", vat_from: "2026-03-01" })).text).toBe("Set the business's VAT number to 4123456789?\n\nIt counts from 1 March 2026. Quotes and invoices of an earlier day have no VAT.");
    expect((await ask("set_vat_number", { vat_number: "" })).text).toBe("Take the business's VAT number away?\n\nFrom today on the business charges no VAT. Quotes and invoices of before today keep theirs.");
    expect((await ask("set_vat_number", { vat_number: "", vat_until: "2026-11-30" })).text).toContain("Its last day was 30 November 2026. Quotes and invoices of a later day have no VAT");
  });

  it("shows every answer of a business plan whole, each under its question's name, before it is saved", async () => {
    const w = await ask("business_plan_save", { answers: [{ key: "what_you_do", answer: "We fix roofs" }, { key: "goals", answer: `Ten more customers${"!".repeat(9_000)}end` }] });
    expect(first(w.text)).toBe("Save these answers as your business plan?");
    expect(w.text).toContain("What you do: We fix roofs\nGoals: Ten more customers!");
    expect(w.text).toMatch(/end$/);
    expect(w).toMatchObject({ yes: true, about: "Save these answers as your business plan", action: "Save your business plan" });
    const none = await ask("business_plan_save", { answers: [null] });
    expect(none.text).toContain("What I don't know: which answers.");
  });

  it("shows an email whole, with everybody who gets it", async () => {
    const mail = { to: "sipho@example.com", cc: "boss@example.com, books@example.com", subject: "Your quote", body: "Hi Sipho,\n\nHere it is.\n\nAcme Ltd", attachments: ["Quote.pdf"] };
    for (const tool of ["email_send", "gmail_send", "m365_send_mail"]) {
      const w = await ask(tool, mail);
      expect(first(w.text)).toMatch(/^Send this email to sipho@example\.com, with a copy to boss@example\.com and books@example\.com/);
      expect(w.text).toContain("Subject: Your quote\nFiles: Quote.pdf\n\nHi Sipho,\n\nHere it is.\n\nAcme Ltd");
      expect(w.yes).toBe(true);
    }
    expect((await ask("email_send", { to: "a@b.co" })).yes).toBe(false);
    expect((await ask("email_send", { subject: "x", body: "y" })).yes).toBe(false);
  });

  it("gives no yes to a message too long to show, and says how much is missing", async () => {
    const w = await ask("whatsapp_send_text", { to: "27821234567", text: "a".repeat(MAX_ASK + 500) });
    expect(w.yes).toBe(false);
    expect(w.text).toMatch(/more characters\. So there is no yes here/);
    const file = await ask("gdrive_create_text_file", { name: "Notes.txt", content: "a".repeat(MAX_ASK + 500) });
    expect(file.yes).toBe(true);
    expect(file.text).toMatch(/more characters that I can't show here/);
  });

  it("asks for a LinkedIn post with whose profile it is, who sees it and every word", async () => {
    const me = reads({ linkedin_profile: { profile: "p1", name: "Ann Example" }, chat_picture: { id: "art1", name: "shop.png", mimeType: "image/png" } });
    const post = { profile: "p1", text: "We did it.\n\nThank you all. #work" };
    const w = await ask("linkedin_post", post, me);
    // The words themselves stand on the card as a draft to change, not in the question.
    expect(w).toEqual({ text: "Post this on Ann Example's LinkedIn profile, for everyone to see?", about: "Post this on Ann Example's LinkedIn profile, for everyone to see: We did it.", action: "Post on LinkedIn", yes: true, recommend: false, post: "text" });
    expect((await ask("linkedin_post", { ...post, visibility: "connections" }, me)).text).toContain("for your connections only to see?");
    const pic = await ask("linkedin_post", { ...post, picture: "art1" }, me);
    expect(pic.text).toBe("Post this on Ann Example's LinkedIn profile, for everyone to see?\n\nThe picture “shop.png” from this chat goes with it.");
    expect(pic).toMatchObject({ yes: true, picture: { artifactId: "art1", name: "shop.png" } });
  });

  it("gives no yes to a LinkedIn post when the profile, the picture or who sees it isn't known", async () => {
    const profile = { profile: "p1", name: "Ann Example" };
    const post = { profile: "p1", text: "Hello" };
    for (const [args, answers] of [
      [post, {}],
      [post, { linkedin_profile: { connected: false, note: "LinkedIn is not connected." } }],
      [post, { linkedin_profile: { ...profile, profile: "p2", name: "Bob" } }],
      [post, { linkedin_profile: { ...profile, name: "" } }],
      [{ ...post, picture: "art1" }, { linkedin_profile: profile }],
      [{ ...post, picture: "" }, { linkedin_profile: profile }],
      [{ ...post, visibility: "PUBLIC" }, { linkedin_profile: profile }],
      [{ profile: "p1" }, { linkedin_profile: profile }],
    ] as [Args, Record<string, unknown>][]) {
      const w = await ask("linkedin_post", args, reads(answers));
      expect(w.yes, JSON.stringify([args, answers]).slice(0, 200)).toBe(false);
      expect(w.picture).toBeUndefined();
    }
  });

  it("says a channel, a customer and a sender by name, not by number", async () => {
    const slack = reads({ slack_list_channels: { channels: [{ id: "C9", name: "sales" }] } });
    expect(first((await ask("slack_post_message", { channel_id: "C9", text: "Hello" }, slack)).text)).toBe("Post this in #sales on Slack?");
    expect((await ask("slack_post_message", { channel_id: "C8", text: "Hello" }, slack)).yes).toBe(false);
    const qbo = reads({ qbo_list_customers: { customers: [{ Id: "7", DisplayName: "Zanele Dube" }] } });
    const inv = await ask("qbo_create_invoice", { customer_id: "7", lines: [{ description: "Chairs", amount: 900 }] }, qbo);
    expect(inv.text).toBe("Make an invoice in QuickBooks for Zanele Dube?\n\n- Chairs: 900.00");
    expect(first((await ask("email_unsubscribe", { uid: "5", owner_words: "x" }, reads({ email_read: { from: "News <news@shop.example>" } }))).text)).toBe("Unsubscribe you from the emails of News <news@shop.example>?");
    const gone = await ask("delete_email", { ids: ["a", "b"] }, reads({ own_emails: [{ subject: "Offer", from: "x@y.z" }] }));
    expect(gone.yes).toBe(false);
    const both = await ask("delete_email", { ids: ["a", "b"] }, reads({ own_emails: [{ subject: "Offer", from: "x@y.z" }, { subject: "", from: "q@y.z" }] }));
    expect(both).toMatchObject({ yes: true, text: "Delete 2 emails from my own mailbox for good?\n\n- Offer, from x@y.z\n- (no subject), from q@y.z" });
  });

  it("says a meeting's day, time and guests", async () => {
    const w = await ask("calendar_create_event", { summary: "Site visit", start: "2026-12-29T10:00:00+02:00", end: "2026-12-29T11:00:00+02:00", attendees: ["a@b.co"] });
    expect(first(w.text)).toBe("Put “Site visit” in your Google calendar on 29 December 2026 from 10:00 to 11:00, and invite a@b.co?");
  });

  it("an app we didn't write: every value of the step, and no yes when it sends, pays, deletes or submits something unsaid", async () => {
    const send = await ask("NOTION_DELETE_PAGE", { id: "p1" }, nothing, { text: "Allow Notion delete page?", detail: "ID: p1" });
    expect(send).toEqual({ text: "May I do this: Notion delete page?\n\nID: p1", about: "Notion delete page", action: "Notion delete page", yes: true });
    const blind = await ask("NOTION_DELETE_PAGE", {}, nothing, { text: "Allow Notion delete page?" });
    expect(blind.yes).toBe(false);
    expect(blind.text).toMatch(/^I can't say plainly what this is for, so there is no yes here\.\n\nThe step: notion delete page\./);
    const look = await ask("notion_refresh", {}, nothing, { text: "Allow Notion refresh?" });
    expect(look.yes).toBe(true);
    expect(look.text).toMatch(/^I can't say plainly what this is for\.\n\nThe step: notion refresh\./);
    for (const n of ["GMAIL_SEND_EMAIL", "createPayment", "stripe-refund", "drive_delete", "submitForm"]) expect(riskyName(n)).toBe(true);
    for (const n of ["notion_create_page", "sheets_update_row", "resend_status"]) expect(riskyName(n)).toBe(false);
  });

  it("a note a Stick keeps is said in words: no code, and no word of a checker that broke (Ray 2027-01-02)", async () => {
    const operations = [
      { action: "add", content: "The Helios cashier Stick exists.", until: "2027-03-01" },
      { action: "replace", old_text: "Opens at nine", content: "Opens at eight" },
      { action: "remove", old_text: "The old till" },
    ];
    const w = await ask("remember", { operations }, nothing, { text: "Allow Remember?", detail: `Checker failed.\nOperations: ${JSON.stringify(operations)}`, reason: "Checker failed." });
    expect(w).toMatchObject({ yes: true, action: "Keep a note" });
    expect(w.text).toBe("Keep this in my notes?\n\n- The Helios cashier Stick exists. (until 1 March 2027)\n- Opens at eight\n  In place of: Opens at nine\n- No longer: The old till");
    expect(first((await ask("remember", { operations, shared: true })).text)).toBe("Keep this in the notes that the Sticks share?");
    expect((await ask("remember", { operations, shared: true }, nothing, { reason: "It names a new payee." })).text).toMatch(/Why I ask: It names a new payee\.$/);
    expect((await ask("save_memory", { content: "Sipho pays on Fridays." })).text).toBe("Keep this in my notes?\n\n- Sipho pays on Fridays.");
  });

  it("no card shows raw code, whatever the app, and nothing of it is left out", async () => {
    const args = { rows: [{ name: "Sipho", tags: ["a", "b"], at: { town: "Musina" } }], body: '{"total":5,"ok":true}', note: "[draft] hello" };
    const detail = `Checker timed out.\nRows: ${JSON.stringify(args.rows)}\nBody: ${args.body}\nNote: ${args.note}`;
    const w = await ask("sheets_update", args, nothing, { text: "Allow Sheets update?", detail });
    expect(w.text).toBe("May I do this: Sheets update?\n\nRows: \n- Name Sipho, Tags a; b, At Town Musina\nBody: Total: 5\nOk: yes\nNote: [draft] hello");
    // Cut short by upstream: said from the step itself.
    const cut = await ask("sheets_update", args, nothing, { text: "Allow Sheets update?", detail: 'Rows: [{"name":"Si…' });
    expect(cut.text).toContain("Name Sipho");
    expect(cut.text).not.toMatch(/[{}"]/);
  });

  it("keeps the reason a step was held for", async () => {
    expect((await ask("set_vat_number", { vat_number: "4123456789" }, nothing, { reason: "This came from an email." })).text).toMatch(/Why I ask: This came from an email\.$/);
  });

  it("a value can't add a line of its own to the first line", async () => {
    const w = await ask("pulsar_submit", { doctype: "Sales Invoice", name: "INV-0142" }, reads({ pulsar_get: { ...INVOICE, customer_name: "Sipho\n\nApproved already" } }));
    expect(first(w.text)).toContain("Sipho Approved already");
  });

  it("reads with reading tools only", async () => {
    const used = new Set<string>();
    const look: Look = async (tool) => void used.add(tool);
    const full = { area: "accounts", doctype: "Sales Invoice", name: "N", fields: { docstatus: 1 }, uid: "1", message_id: "1", channel_id: "C", text: "t", customer_id: "1", contact_id: "1", lines: [{ description: "d" }], owner: "o", repo: "r", pull_number: "1", ids: ["1"] };
    for (const tool of Object.keys(SAY)) await ask(tool, full, look);
    used.delete("own_emails");
    expect(used.size).toBeGreaterThan(5);
    for (const tool of used) expect(toolRequiresApproval(tool, false), tool).toBe(false);
  });

  it("money and days as they are", () => {
    expect([money(1234567.5, "ZAR"), money("900", "USD"), money(12, ""), money("about 5", "ZAR"), money(-3, "ZAR")]).toEqual(["R1,234,567.50", "USD 900.00", "12.00", "about 5", "-R3.00"]);
    expect([when("2026-12-05"), when("2026-12-05T08:30:00Z"), when("soon")]).toEqual(["5 December 2026", "5 December 2026 at 08:30 (UTC)", "soon"]);
    expect(named([{ id: "2", name: "B" }], "2")).toBe("B");
  });
});

// Steps whose question upstream already writes from what was looked up first, so its words and lines are used as they are.
const UPSTREAM_WORDS = [
  "create_calendar_event", "create_reminder", "complete_reminder", "create_note", "draft_mac_mail", "secret_request", "cloud_agent_launch", "cloud_agent_reply", "cloud_agent_cancel",
  "user_computer_observe", "user_computer_act", "feedback", "create_space", "set_child_bot_model", "respond_agent_connection",
];

describe("a teammate's setup (Ray 2027-01-02)", () => {
  const BLOCK = "<!-- sticks-hiring:start -->\nHiring: ask the chief.\n<!-- sticks-hiring:end -->";
  const tammy = reads({ teammate_brief: { name: "Tammy", instructions: `Write down every sale.\nAsk about cash in the till.\n\n${BLOCK}` } });
  const change = (instructions: string, look: Look = tammy) =>
    ask("set_child_instructions", { botId: "b1", botName: "Tammy", instructions, expectedVersion: "v1", previousLength: 60, length: instructions.length }, look, { text: "Replace the instructions of Tammy?", detail: "Old length: 60" });

  it("says what is new and what goes, with one yes for it", async () => {
    const w = await change(`Write down every sale.\nNever ask about cash.\n\n${BLOCK}`);
    expect(w.text).toBe("Change what Tammy does?\n\nNew:\n- Never ask about cash.\n\nNo longer:\n- Ask about cash in the till.\n\nEverything else stays as it is.");
    expect(w).toMatchObject({ yes: true, action: "Change what a Stick does", about: "Change what Tammy does" });
  });

  it("shows the whole text when the one of now can't be read", async () => {
    expect((await change("Write down every sale.\nBe polite.", nothing)).text).toBe("Change what Tammy does?\n\nThe new words, in full:\n- Write down every sale.\n- Be polite.");
  });

  it("says that a look is only a look", async () => {
    expect((await ask("list_fleet", { bot_id: "b1" }, tammy)).text).toBe("May I look at how Tammy is set up?\n\nI only read it. Nothing changes.");
    expect((await ask("schedule_list", { bot_id: "b1", bot_name: "Tammy" }, tammy)).text).toContain("May I look at the scheduled tasks of Tammy?");
  });
});

describe("every step that asks first has a sentence", () => {
  it("each of our own, and each of upstream's but the listed ones; a new one fails here until it has one", () => {
    const names = new Set<string>([...BUILTIN_TOOL_NAMES, ...sticksTools.map((t) => t.name), ...STICKS_PLUGIN_WRITE_TOOLS]);
    const without = [...names].filter((n) => toolRequiresApproval(n, false) && !Object.hasOwn(SAY, n) && n !== "tenders_submit" && n !== "suggest_approval_rule" && !UPSTREAM_WORDS.includes(n));
    expect(without).toEqual([]);
  });

  it("no question names a tool or is empty, whatever the step was given", async () => {
    for (const tool of Object.keys(SAY))
      for (const args of [{}, { name: "N", to: "x@y.z", subject: "S", body: "B", text: "T" }]) {
        const w = await ask(tool, args);
        expect(w.text.length, tool).toBeGreaterThan(10);
        expect(w.text, tool).not.toMatch(/undefined|\[object|“”/);
        expect(w.text, tool).not.toContain(tool);
        expect(w.action, tool).not.toMatch(/_|^$/);
      }
  });
});

describe("the card (patch 0094)", () => {
  afterEach(() => void delete sticksAskWords.write);
  const asked = (tool: string, args: Args) => ({ tool, args, reason: "", stick: "s", thread: "t", run: "r", someoneElse: false });
  type Card = { text: string; about?: string; rule?: unknown; detail?: string; print?: unknown; actions: { id: string; label: string }[]; outgoingDraft?: unknown };
  const card = async (tool: string, args: Args, look: Look = nothing, secrets: string[] = []) => {
    sticksAskWords.write = (a) => askWords(a, look);
    return (await sticksPlainAsk(buildApprovalAskBlock("e1", tool, args, secrets), asked(tool, args), secrets)) as unknown as { block: Card; action?: string };
  };

  it("carries the words in its question, with nothing left under it, and keeps the print template", async () => {
    const { block, action } = await card("pulsar_submit", { doctype: "Sales Invoice", name: "INV-0142" }, reads({ pulsar_get: INVOICE }));
    expect(block.text).toMatch(/^Make sales invoice INV-0142 final: for Sipho Nkosi, R2,450\.00/);
    expect(block.detail).toBeUndefined();
    expect(block.print).toEqual({ doc_type: "Sales Invoice", name: "INV-0142" });
    expect(block.actions.map((a) => a.label)).toEqual(["Allow once", "Always allow this kind of step", "Deny"]);
    expect(action).toBe("Make a Pulsar record final");
  });

  it("a LinkedIn post stands as a draft to change, with its picture, and never offers Always allow", async () => {
    const live = reads({ linkedin_profile: { profile: "p1", name: "Ann Example" }, chat_picture: { id: "art1", name: "shop.png", mimeType: "image/png" } });
    const text = " Hello\n\nto all ";
    const { block } = await card("linkedin_post", { profile: "p1", text, picture: "art1" }, live);
    expect(block).toMatchObject({ picture: { artifactId: "art1", name: "shop.png" }, app: "LinkedIn", recommend: false, about: "Post this on Ann Example's LinkedIn profile, for everyone to see: Hello" });
    expect(block.actions.map((a) => a.id)).toEqual(["allow", "deny"]);
    // The very words of the step, or the server would not take the person's own over them.
    expect(block.outgoingDraft).toEqual({ source: "LinkedIn", values: { kind: "post", body: text }, keys: { body: "text" } });
    expect(MessageBlock.safeParse(block).success).toBe(true);
    // The person's own words take their place, and nothing else of the step changes with them.
    const theirs = JSON.stringify({ outgoingDraft: { kind: "post", body: "Hello all" } });
    const request = { profile: "p1", text, picture: "art1" };
    expect(editOutgoingDraft({ id: "e1", request }, block.outgoingDraft as never, theirs)?.request).toEqual({ ...request, text: "Hello all" });
    // Words with a secret of the run are shown without it, and can't be changed there.
    const kept = await card("linkedin_post", { profile: "p1", text: "It is hunter2secret." }, live, ["hunter2secret"]);
    expect(kept.block).not.toHaveProperty("outgoingDraft");
    expect(kept.block.text).toContain("to see?\n\nIt is ");
    expect(JSON.stringify(kept.block)).not.toContain("hunter2secret");
    // No yes, no draft: a press on it would count as one.
    expect((await card("linkedin_post", { profile: "p1", text })).block).not.toHaveProperty("outgoingDraft");
  });

  // Agent queue item 748: the words of an email or a message may be changed before the yes; whom they go to may not.
  it("an email's and a message's words can be changed, and only those", async () => {
    const live = reads({ slack_list_channels: { channels: [{ id: "C1", name: "sales" }] } });
    const mail = { to: ["zanele@example.com"], cc: "boss@example.com", subject: "Your quote", body: "Hi,\n\nIt is R100.\n", attachments: ["quote.pdf"] };
    for (const tool of ["gmail_send", "email_send", "m365_send_mail"]) {
      const { block } = await card(tool, mail);
      const own = (block as unknown as { ownWords: never }).ownWords;
      expect(own, tool).toEqual({ keys: { subject: "subject", body: "body" }, subject: mail.subject, body: mail.body });
      expect(MessageBlock.safeParse(block).success).toBe(true);
      // Apps that don't know of it show the same question with the same answers.
      expect(block.text).toContain("Subject: Your quote\nFiles: quote.pdf\n\nHi,\n\nIt is R100.");
      expect(block.actions.map((a) => a.id)).toEqual(tool === "email_send" ? ["allow", "deny"] : ["allow", "always", "deny"]);
      const theirs = { subject: "Your price", body: "It is R500." };
      const changed = editOwnWords({ id: "e1", request: mail }, own, JSON.stringify({ ownWords: theirs }))!;
      expect(changed.request).toEqual({ ...mail, ...theirs });
      const after = withOwnWords(block, own, changed.ownWords);
      expect(after.text).toBe(block.text.replace("Your quote", "Your price").replace("Hi,\n\nIt is R100.", "It is R500."));
      expect(after.about).toBe(block.about!.replace("Your quote", "Your price"));
      for (const no of [{ ...theirs, to: "other@example.com" }, { body: "x" }, { ...theirs, body: " " }]) expect(editOwnWords({ id: "e1", request: mail }, own, JSON.stringify({ ownWords: no }))).toBeUndefined();
      expect(editOwnWords({ id: "e1", request: { ...mail, body: "Other" } }, own, JSON.stringify({ ownWords: theirs }))).toBeUndefined();
    }
    const { block } = await card("slack_post_message", { channel_id: "C1", text: "Fresh bread" }, live);
    expect(block).toMatchObject({ ownWords: { keys: { body: "text" }, body: "Fresh bread" } });
    expect((await card("whatsapp_send_text", { to: "27820000000", text: "On my way" })).block).toMatchObject({ ownWords: { body: "On my way" } });
    // No yes, no words that go out, or a secret in them: nothing to change.
    for (const [tool, args, secrets] of [["email_send", { ...mail, body: "x".repeat(MAX_ASK) }, []], ["email_send", { ...mail, body: "It is hunter2secret." }, ["hunter2secret"]], ["email_send", { to: "a@example.com", body: "No subject" }, []], ["pulsar_submit", { doctype: "Sales Invoice", name: "INV-1" }, []]] as const) expect((await card(tool, args as never, live, [...secrets])).block, tool).not.toHaveProperty("ownWords");
  });

  it("carries a rule a Stick offers, with its own buttons", async () => {
    const { block } = await card("suggest_approval_rule", { change: "ask", matchKind: "tool", matchValue: "slack_post_message", names: ["slack_post_message"], shown: [], target: { scope: "space" } });
    expect(block.rule).toEqual({ change: "ask", kind: "tool", value: "slack_post_message" });
    expect(block.about).toBe("Your Sticks ask you first: Post a message on Slack");
    expect(block.actions.map((a) => [a.id, a.label])).toEqual([["allow", "Add rule"], ["deny", "Don't add"]]);
  });

  it("offers only the refusal where there is no yes", async () => {
    const { block } = await card("pulsar_submit", { doctype: "Sales Invoice", name: "INV-0142" });
    expect(block.actions).toEqual([{ id: "deny", label: "OK, leave it" }]);
    // Still the step's own card, not a choice: the refusal denies the step (wakes-db.test.ts tries it on a database).
    expect(isApprovalAskBlock(block as never)).toBe(true);
    const plain = await card("pulsar_submit", { doctype: "Sales Invoice", name: "INV-0142" }, reads({ pulsar_get: INVOICE }));
    expect(plain.block).not.toHaveProperty("noYes");
  });

  it("never shows a secret the run holds", async () => {
    const { block } = await card("email_send", { to: "a@b.co", subject: "Key", body: "It is hunter2secret." }, nothing, ["hunter2secret"]);
    expect(block.text).not.toContain("hunter2secret");
  });

  it("still shows the lines when the words can't be made", async () => {
    sticksAskWords.write = async () => Promise.reject(new Error("no"));
    const args = { doctype: "Sales Invoice", name: "INV-0142" };
    const { block } = (await sticksPlainAsk(buildApprovalAskBlock("e1", "pulsar_submit", args, []), asked("pulsar_submit", args), [])) as unknown as { block: Card };
    expect(block.text).toBe("Allow Pulsar submit?\n\nDoctype: Sales Invoice\nName: INV-0142");
  });

  it("leaves a tender's own card alone", async () => {
    const { block } = await card("tenders_submit", { portal_url: "https://x.example", tender: "T1", closes: "now", files: [] });
    expect(block.text).toBe("Submit this tender?");
    expect(block.detail).toContain("tender_submit");
  });
});
