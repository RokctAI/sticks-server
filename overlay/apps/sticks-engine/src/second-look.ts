// A second look before risky steps, and more thinking on hard ones (queue item 60, from item 14; small-model harness,
// Ray 2026-12-11 agent #1136). Sticks run on Haiku, so the harness carries what a small model gets wrong:
//  1. Second look. Before a Stick runs a step that cannot be undone (tool facts: irreversible) or that moves money
//     (an Accounts write in Pulsar), the cheapest model is asked one short question: does this step do what the
//     person asked, and nothing more? A "no" holds the step: it is not run, and the Stick is told why and to ask the
//     person before it tries again. The same step is held again without a model call until the person writes; after
//     that it runs, because the person was asked. Any failure of the check lets the step run: the confirm rules stay
//     as they are, this only adds a look. Only risky steps are checked, so the cost stays a few short calls a day.
//  2. Think harder. After a hard step (a held step, a write Pulsar refused, a write Pulsar saved differently) the
//     run's next model call gets a higher thinking level (patch 0074), instead of a switch to a bigger model.
// Both are written to sticks_harness_events (harness.ts): second_look with its verdict, think_harder with its reason.
// Which risky steps are checked and how hard the next call thinks come from the model's profile (model-profile.ts,
// queue item 61): a big model gets the second look only on money steps and no extra thinking.
import type { HarnessEvent } from "./harness.js";
import { type ModelProfile, PROFILES } from "./model-profile.js";
import { factsFor } from "./tool-facts.js";

/** The thinking level for the model call after a hard step, on the small profile. */
export const HARD_STEP_THINKING = PROFILES.small.hardStepThinking;
const LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const HOLD_WINDOW_MS = 30 * 60 * 1000;
const HARD_WINDOW_MS = 10 * 60 * 1000;
/** The check's answer: YES or NO and a few words. */
export const SECOND_LOOK_TOKENS = 40;

export type Risk = "money" | "irreversible";

/** Why a step needs a second look, or undefined for every other step. */
export function riskyStep(tool: string, args: Record<string, unknown> = {}): Risk | undefined {
  if (/^pulsar_(create|update|submit)$/.test(tool) && args.area === "accounts") return "money";
  if (factsFor(tool, args).irreversible) return "irreversible";
  return undefined;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The one short question for the cheap model: what the person asked, and the step about to run. */
export function secondLookPrompt(asked: string[], tool: string, args: Record<string, unknown>, risk: Risk): string {
  return [
    `A person asked an assistant for this (their newest messages, last one newest):`,
    ...asked.map((a) => `- ${clip(a.replace(/\s+/g, " ").trim(), 600)}`),
    ``,
    `The assistant is about to run ${tool} with:`,
    clip(JSON.stringify(args), 1200),
    ``,
    `This step ${risk === "money" ? "moves money" : "cannot be undone"}. Does it do what the person asked, for the right record, person and amount, and nothing more?`,
    `Answer YES or NO first, then the reason in under 15 words.`,
  ].join("\n");
}

/** The check's verdict: yes, no, or unclear when the answer starts with neither. */
export function verdictIn(answer: string): { verdict: "yes" | "no" | "unclear"; reason: string } {
  const m = /^\W*(yes|no)\b[\s.,:;!-]*(.*)$/is.exec(answer.trim());
  if (!m) return { verdict: "unclear", reason: clip(answer.trim(), 200) };
  return { verdict: m[1]!.toLowerCase() as "yes" | "no", reason: clip(m[2]!.trim(), 200) };
}

/** What the Stick sees when its step is held. */
export function heldReply(risk: Risk, reason: string): string {
  return [
    `Second look: this step ${risk === "money" ? "moves money" : "cannot be undone"}, and it may not be what the person asked${reason ? ` (${reason})` : ""}. It was not run.`,
    `Think it through again: re-read what the person asked and check the record, person and amount.`,
    `If the step is right, tell the person in plain words what you are about to do and ask them to confirm before you try again. If it is wrong, fix it.`,
  ].join(" ");
}

/** Bounded map with a time window, oldest out first. */
class Recent<T> {
  private map = new Map<string, { at: number; value: T }>();
  constructor(private windowMs: number, private now: () => number, private max = 2000) {}
  set(key: string, value: T): void {
    this.map.delete(key);
    this.map.set(key, { at: this.now(), value });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
  get(key: string): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (this.now() - e.at >= this.windowMs) {
      this.map.delete(key);
      return undefined;
    }
    return e.value;
  }
  delete(key: string): void {
    this.map.delete(key);
  }
}

/** Chats whose next model call should think harder, each once, for a short while after the hard step. */
export class ThinkHarder {
  private marks: Recent<{ stick: string; reason: string; level: string }>;
  constructor(now: () => number = Date.now) {
    this.marks = new Recent(HARD_WINDOW_MS, now);
  }

  /** `level` is the thinking the model's profile gives after a hard step ("off": none). */
  mark(thread: string, stick: string, reason: string, level: string = HARD_STEP_THINKING): void {
    if (thread) this.marks.set(thread, { stick, reason, level });
  }

  /** The hard step for this chat, if one is waiting; it is used up. */
  take(thread: string): { stick: string; reason: string; level: string } | undefined {
    const m = this.marks.get(thread);
    if (m) this.marks.delete(thread);
    return m;
  }
}

/**
 * The hook patch 0074 calls before each model call: a waiting hard step raises the level to the one its mark holds
 * (the model's profile). A model that does not think, already thinks at that level or more, or whose profile adds no
 * thinking, is left as it is; the event says so.
 */
export function thinkingBoost(hard: ThinkHarder, record: (e: HarnessEvent) => void) {
  return (run: { runId: string; threadId: string; thinking: string }): string | undefined => {
    const h = hard.take(run.threadId);
    if (!h) return undefined;
    const from = LEVEL_ORDER.indexOf(run.thinking);
    const to = LEVEL_ORDER.indexOf(h.level);
    const raise = from > 0 && to > 0 && from < to;
    const why = to <= 0 ? "this model's profile adds no thinking" : from <= 0 ? "model does not think" : "already thinking at this level";
    record({
      kind: "think_harder",
      stick: h.stick,
      thread: run.threadId,
      run: run.runId,
      reason: h.reason,
      shadow: !raise,
      detail: { from: run.thinking, to: raise ? h.level : run.thinking, ...(raise ? {} : { why }) },
    });
    return raise ? h.level : undefined;
  };
}

export type SecondLookDeps = {
  /** One short prompt to the cheap check model, for this chat; undefined switches the second look off. */
  ask?: (prompt: string, thread: string) => Promise<string>;
  /** The person's newest messages in the chat (newest last) and the newest one's number. */
  asked: (thread: string) => Promise<{ texts: string[]; newest: number }>;
  record: (e: HarnessEvent) => void;
  holds: SecondLookHolds;
  hard: ThinkHarder;
  /** The profile of the model the chat runs on (model-profile.ts); without it every chat gets the small profile. */
  profile?: (thread: string) => Promise<ModelProfile>;
};

export type SecondLookCall = { stick: string; thread: string; tool: string; args: Record<string, unknown> };
export type SecondLookResult = { ok: true } | { ok: false; reply: string };

/** Held steps by Stick, chat and exact call, with the person's newest message at the time of the hold. */
export class SecondLookHolds {
  private held: Recent<{ newest: number; reply: string }>;
  constructor(now: () => number = Date.now) {
    this.held = new Recent(HOLD_WINDOW_MS, now);
  }
  key(c: SecondLookCall): string {
    return [c.stick, c.thread, c.tool, JSON.stringify(c.args)].join("\u0000");
  }
  get(key: string) {
    return this.held.get(key);
  }
  hold(key: string, newest: number, reply: string): void {
    this.held.set(key, { newest, reply });
  }
  release(key: string): void {
    this.held.delete(key);
  }
}

/** Runs the second look on one Stick tool call. Only risky steps are looked at; anything else runs as before. */
export async function secondLook(d: SecondLookDeps, c: SecondLookCall): Promise<SecondLookResult> {
  const risk = riskyStep(c.tool, c.args);
  if (!risk || !d.ask) return { ok: true };
  const profile = d.profile ? await d.profile(c.thread).catch(() => PROFILES.small) : PROFILES.small;
  const event = (verdict: string, reason: string, extra: Record<string, unknown> = {}) =>
    d.record({ kind: "second_look", stick: c.stick, thread: c.thread, tool: c.tool, reason, detail: { risk, verdict, profile: profile.name, ...extra } });
  if (!profile.secondLook.includes(risk)) {
    event("not checked", `the ${profile.name} model profile skips this kind of step`);
    return { ok: true };
  }
  const asked = await d.asked(c.thread).catch(() => ({ texts: [] as string[], newest: 0 }));
  const key = d.holds.key(c);
  const held = d.holds.get(key);
  if (held) {
    if (asked.newest > held.newest) {
      d.holds.release(key);
      event("person answered", "held before; the person has written since, so it runs");
      return { ok: true };
    }
    d.hard.mark(c.thread, c.stick, `second look still holds ${c.tool}`, profile.hardStepThinking);
    event("still held", "tried again before the person answered");
    return { ok: false, reply: held.reply };
  }
  if (!asked.texts.length) {
    event("not checked", "no message from the person to check against");
    return { ok: true };
  }
  let answer: string;
  try {
    answer = await d.ask(secondLookPrompt(asked.texts, c.tool, c.args, risk), c.thread);
  } catch (error) {
    event("check failed", clip(String(error), 200));
    return { ok: true };
  }
  const v = verdictIn(answer);
  if (v.verdict !== "no") {
    event(v.verdict === "yes" ? "fits" : "unclear", v.reason || (v.verdict === "yes" ? "fits the request" : "no clear answer; runs"));
    return { ok: true };
  }
  const reply = heldReply(risk, v.reason);
  d.holds.hold(key, asked.newest, reply);
  d.hard.mark(c.thread, c.stick, `second look held ${c.tool}`, profile.hardStepThinking);
  event("held", v.reason || "does not fit the request");
  return { ok: false, reply };
}
