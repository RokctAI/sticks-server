import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "./harness.js";
import { PROFILES } from "./model-profile.js";
import { sticksThinkingBoost, sticksThinkingBoosts } from "../../../packages/adapters/src/runtime/pi/tools/turn-budget.ts";
import {
  HARD_STEP_THINKING,
  heldReply,
  riskyStep,
  secondLook,
  SecondLookHolds,
  secondLookPrompt,
  ThinkHarder,
  thinkingBoost,
  verdictIn,
  type SecondLookDeps,
} from "./second-look.js";

function deps(over: Partial<Omit<SecondLookDeps, "asked">> & { answers?: string[]; history?: { texts: string[]; newest: number } } = {}) {
  const events: HarnessEvent[] = [];
  const prompts: string[] = [];
  const answers = over.answers ?? ["YES, it sends the quote Thandi asked for."];
  let asked = over.history ?? { texts: ["Send Thandi the quote for 20 crates"], newest: 4 };
  const d: SecondLookDeps = {
    ask:
      "ask" in over
        ? over.ask
        : async (p) => {
            prompts.push(p);
            return answers.shift() ?? "YES";
          },
    asked: async () => asked,
    record: (e) => events.push(e),
    holds: over.holds ?? new SecondLookHolds(),
    hard: over.hard ?? new ThinkHarder(),
    ...(over.profile ? { profile: over.profile } : {}),
  };
  return { d, events, prompts, setAsked: (a: { texts: string[]; newest: number }) => (asked = a) };
}

const send = { stick: "s1", thread: "t1", tool: "email_send", args: { to: "thandi@example.com", subject: "Quote" } };

describe("second look before risky steps", () => {
  it("looks only at steps that cannot be undone or move money", () => {
    expect(riskyStep("email_send")).toBe("irreversible");
    expect(riskyStep("tenders_submit")).toBe("irreversible");
    expect(riskyStep("pulsar_submit", { area: "selling" })).toBe("irreversible");
    expect(riskyStep("pulsar_create", { area: "accounts" })).toBe("money");
    expect(riskyStep("pulsar_submit", { area: "accounts" })).toBe("money");
    expect(riskyStep("pulsar_create", { area: "crm" })).toBeUndefined();
    expect(riskyStep("pulsar_find", { area: "accounts" })).toBeUndefined();
    expect(riskyStep("email_search")).toBeUndefined();
    expect(riskyStep("calculate")).toBeUndefined();
  });

  it("looks at every way out of the business alike: another mailbox, Gmail, Outlook, the Stick's own address, invites, posts", () => {
    for (const tool of [
      "email_send", "gmail_send", "m365_send_mail", "send_email", "slack_post_message", "slack_reply_thread", "whatsapp_send_text", "whatsapp_send_template", "whatsapp_send_file",
      "gmail_unsubscribe", "github_create_issue", "github_comment_on_issue", "github_merge_pull_request", "send_mac_message", "place_call", "delete_email", "linkedin_post",
    ]) expect(riskyStep(tool, { to: "x@example.com" }), tool).toBe("irreversible");
    for (const tool of ["qbo_create_invoice", "sage_create_invoice", "xero_create_invoice"]) expect(riskyStep(tool), tool).toBe("money");
  });

  it("an event is looked at once somebody is invited to it", () => {
    for (const tool of ["calendar_create_event", "m365_create_event"]) {
      expect(riskyStep(tool, { attendees: ["thandi@example.com"] }), tool).toBe("irreversible");
      for (const args of [{}, { attendees: [] }, { attendees: [" "] }, { attendees: null }]) expect(riskyStep(tool, args as never), tool).toBeUndefined();
    }
  });

  it("leaves what only reads or can be undone alone", () => {
    for (const tool of ["gmail_send_as", "gmail_search", "gmail_senders", "gmail_awaiting_reply", "gmail_sort", "gdrive_create_text_file", "m365_list_mail", "slack_read_channel", "linkedin_profile", "qbo_list_invoices", "github_write_file", "email_move", "read_email"])
      expect(riskyStep(tool), tool).toBeUndefined();
  });

  it("knows a step of an app we didn't write by its name, in a batch too, and by its guests", () => {
    const app = (steps: string[], readOnly?: boolean) => ({ steps, ...(readOnly === undefined ? {} : { readOnly }) });
    expect(riskyStep("GMAIL_SEND_EMAIL", {}, app(["GMAIL_SEND_EMAIL"]))).toBe("irreversible");
    expect(riskyStep("GMAIL_FORWARD_MESSAGE", {}, app(["GMAIL_FORWARD_MESSAGE"]))).toBe("irreversible");
    expect(riskyStep("drive_share_file", {}, app(["drive_share_file"], false))).toBe("irreversible");
    expect(riskyStep("run_many", {}, app(["run_many", "NOTION_GET_PAGE", "OUTLOOK_REPLY_EMAIL"]))).toBe("irreversible");
    expect(riskyStep("acme_create_event", { guests: ["x@example.com"] }, app(["acme_create_event"]))).toBe("irreversible");
    expect(riskyStep("acme_create_event", {}, app(["acme_create_event"]))).toBeUndefined();
    expect(riskyStep("acme_list_messages", {}, app(["acme_list_messages"], true))).toBeUndefined();
  });

  it("who it goes to is in the question, however long the text before it is", () => {
    const p = secondLookPrompt(["Send it"], "gmail_send", { body: "y".repeat(5000), subject: "Quote", to: "thandi@example.com" }, "irreversible");
    expect(p).toContain("thandi@example.com");
    expect(p).toContain("Quote");
    expect(p).toContain("yyy");
    expect(p.length).toBeLessThan(2400);
  });

  it("asks one short question with the request and the step", () => {
    const p = secondLookPrompt(["Pay Sipho R500"], "pulsar_create", { area: "accounts", doctype: "Payment Entry" }, "money");
    expect(p).toContain("Pay Sipho R500");
    expect(p).toContain("pulsar_create");
    expect(p).toContain("moves money");
    expect(p).toContain("Answer YES or NO first");
    expect(secondLookPrompt(["x".repeat(5000)], "email_send", { body: "y".repeat(5000) }, "irreversible").length).toBeLessThan(2400);
  });

  it("reads YES, NO and anything else", () => {
    expect(verdictIn("YES. Matches the ask.")).toEqual({ verdict: "yes", reason: "Matches the ask." });
    expect(verdictIn("no - wrong customer")).toEqual({ verdict: "no", reason: "wrong customer" });
    expect(verdictIn("Maybe").verdict).toBe("unclear");
    expect(verdictIn("Nothing here").verdict).toBe("unclear");
  });

  it("runs a step that fits and logs it", async () => {
    const { d, events, prompts } = deps();
    expect(await secondLook(d, send)).toEqual({ ok: true });
    expect(prompts).toHaveLength(1);
    expect(events).toEqual([expect.objectContaining({ kind: "second_look", tool: "email_send", detail: expect.objectContaining({ verdict: "fits", risk: "irreversible" }) })]);
  });

  it("never asks the model for a step that is not risky", async () => {
    const { d, events, prompts } = deps();
    expect(await secondLook(d, { ...send, tool: "email_search", args: {} })).toEqual({ ok: true });
    expect(prompts).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("holds a step that does not fit, marks the chat to think harder, and does not ask again until the person writes", async () => {
    const hard = new ThinkHarder();
    const { d, events, prompts, setAsked } = deps({ answers: ["NO, the person asked for a quote, not an invoice."], hard });
    const first = await secondLook(d, send);
    expect(first.ok).toBe(false);
    expect(first.ok === false && first.reply).toContain("It was not run");
    expect(first.ok === false && first.reply).toContain("quote, not an invoice");
    expect(events.at(-1)?.detail).toMatchObject({ verdict: "held" });
    expect(hard.take("t1")).toEqual({ stick: "s1", reason: "second look held email_send", level: "high" });

    const again = await secondLook(d, send);
    expect(again.ok).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(events.at(-1)?.detail).toMatchObject({ verdict: "still held" });

    setAsked({ texts: ["Send Thandi the quote for 20 crates", "Yes, send it as it is"], newest: 6 });
    expect(await secondLook(d, send)).toEqual({ ok: true });
    expect(prompts).toHaveLength(1);
    expect(events.at(-1)?.detail).toMatchObject({ verdict: "person answered" });
  });

  it("a different call is checked on its own", async () => {
    const { d, prompts } = deps({ answers: ["NO wrong person", "YES"] });
    expect((await secondLook(d, send)).ok).toBe(false);
    expect((await secondLook(d, { ...send, args: { to: "sipho@example.com" } })).ok).toBe(true);
    expect(prompts).toHaveLength(2);
  });

  it("lets the step run when the check fails, is off, or has no request to check", async () => {
    const failing = deps({ ask: async () => Promise.reject(new Error("gateway 503")) });
    expect(await secondLook(failing.d, send)).toEqual({ ok: true });
    expect(failing.events.at(-1)?.detail).toMatchObject({ verdict: "check failed" });

    const off = deps({ ask: undefined });
    expect(await secondLook(off.d, send)).toEqual({ ok: true });
    expect(off.events).toHaveLength(0);

    const none = deps({ history: { texts: [], newest: -1 } });
    expect(await secondLook(none.d, send)).toEqual({ ok: true });
    expect(none.prompts).toHaveLength(0);
    expect(none.events.at(-1)?.detail).toMatchObject({ verdict: "not checked" });

    const unclear = deps({ answers: ["I am not sure"] });
    expect(await secondLook(unclear.d, send)).toEqual({ ok: true });
    expect(unclear.events.at(-1)?.detail).toMatchObject({ verdict: "unclear" });
  });

  it("a hold lasts 30 minutes", async () => {
    let now = 0;
    const holds = new SecondLookHolds(() => now);
    const { d, prompts } = deps({ answers: ["NO", "YES"], holds });
    expect((await secondLook(d, send)).ok).toBe(false);
    now += 31 * 60 * 1000;
    expect((await secondLook(d, send)).ok).toBe(true);
    expect(prompts).toHaveLength(2);
  });

  it("on a big model's profile only money steps are checked, and a hold adds no thinking", async () => {
    const hard = new ThinkHarder();
    const big = deps({ answers: ["NO, wrong amount"], hard, profile: async () => PROFILES.large });
    expect(await secondLook(big.d, send)).toEqual({ ok: true });
    expect(big.prompts).toHaveLength(0);
    expect(big.events.at(-1)?.detail).toMatchObject({ verdict: "not checked", profile: "large", risk: "irreversible" });

    const pay = { ...send, tool: "pulsar_create", args: { area: "accounts", doctype: "Payment Entry" } };
    expect((await secondLook(big.d, pay)).ok).toBe(false);
    expect(big.prompts).toHaveLength(1);
    expect(hard.take("t1")).toEqual({ stick: "s1", reason: "second look held pulsar_create", level: "off" });
  });

  it("checks every risky step on the small profile, and when the profile lookup fails", async () => {
    const small = deps({ profile: async () => PROFILES.small });
    expect(await secondLook(small.d, send)).toEqual({ ok: true });
    expect(small.prompts).toHaveLength(1);
    expect(small.events.at(-1)?.detail).toMatchObject({ verdict: "fits", profile: "small" });

    const broken = deps({ profile: async () => Promise.reject(new Error("db down")) });
    expect(await secondLook(broken.d, send)).toEqual({ ok: true });
    expect(broken.prompts).toHaveLength(1);
  });

  it("the held reply says what to do", () => {
    expect(heldReply("money", "wrong amount")).toContain("moves money");
    expect(heldReply("money", "wrong amount")).toContain("ask them to confirm");
  });
});

describe("more thinking after a hard step", () => {
  it("raises the next model call once, and logs it", () => {
    const hard = new ThinkHarder();
    const events: HarnessEvent[] = [];
    const boost = thinkingBoost(hard, (e) => events.push(e));
    expect(boost({ runId: "r1", threadId: "t1", thinking: "medium" })).toBeUndefined();
    hard.mark("t1", "s1", "Pulsar refused accounts/create");
    expect(boost({ runId: "r1", threadId: "t1", thinking: "medium" })).toBe(HARD_STEP_THINKING);
    expect(boost({ runId: "r1", threadId: "t1", thinking: "medium" })).toBeUndefined();
    expect(events).toEqual([
      expect.objectContaining({ kind: "think_harder", stick: "s1", run: "r1", reason: "Pulsar refused accounts/create", shadow: false, detail: { from: "medium", to: "high" } }),
    ]);
  });

  it("leaves a model that does not think, or already thinks hard, as it is", () => {
    const hard = new ThinkHarder();
    const events: HarnessEvent[] = [];
    const boost = thinkingBoost(hard, (e) => events.push(e));
    hard.mark("t1", "s1", "x");
    expect(boost({ runId: "r1", threadId: "t1", thinking: "off" })).toBeUndefined();
    hard.mark("t1", "s1", "x");
    expect(boost({ runId: "r1", threadId: "t1", thinking: "xhigh" })).toBeUndefined();
    expect(events.map((e) => [e.shadow, e.detail?.why])).toEqual([
      [true, "model does not think"],
      [true, "already thinking at this level"],
    ]);
  });

  it("uses the level the mark holds, and a profile with no extra thinking leaves the call as it is", () => {
    const hard = new ThinkHarder();
    const events: HarnessEvent[] = [];
    const boost = thinkingBoost(hard, (e) => events.push(e));
    hard.mark("t1", "s1", "x", "medium");
    expect(boost({ runId: "r1", threadId: "t1", thinking: "low" })).toBe("medium");
    hard.mark("t1", "s1", "x", "off");
    expect(boost({ runId: "r1", threadId: "t1", thinking: "low" })).toBeUndefined();
    expect(events.map((e) => [e.shadow, e.detail?.to, e.detail?.why])).toEqual([
      [false, "medium", undefined],
      [true, "low", "this model's profile adds no thinking"],
    ]);
  });

  it("a mark fades after ten minutes and is per chat", () => {
    let now = 0;
    const hard = new ThinkHarder(() => now);
    hard.mark("t1", "s1", "x");
    expect(hard.take("t2")).toBeUndefined();
    now += 11 * 60 * 1000;
    expect(hard.take("t1")).toBeUndefined();
    hard.mark("", "s1", "no chat");
    expect(hard.take("")).toBeUndefined();
  });

  it("reaches the runtime through patch 0074's hook list", () => {
    const hard = new ThinkHarder();
    const hook = thinkingBoost(hard, () => {});
    sticksThinkingBoosts.push(hook);
    try {
      hard.mark("t9", "s1", "x");
      expect(sticksThinkingBoost({ runId: "r", threadId: "t9", thinking: "low" })).toBe("high");
      expect(sticksThinkingBoost({ runId: "r", threadId: "t9", thinking: "low" })).toBeUndefined();
    } finally {
      sticksThinkingBoosts.splice(sticksThinkingBoosts.indexOf(hook), 1);
    }
  });
});
