// One finished answer in plain words (Ray 2026-12-26, on a chat where one question brought four messages: the answer,
// "Corrected: ...", and then two more about the check itself, with tool names, "my rules" and sums as the calculator
// takes them). The number check looked only after the person had the reply, so every fault cost a message of its own.
//
// The engine now looks at a reply once before the person has it (patch 0130): a figure that nobody gave or worked out
// (number-guard.ts), a tool's name, a sum as the calculator takes it, or talk about the Stick's rules and checks takes
// the draft back, and the Stick writes the whole reply again in the same turn. The look after the run stays, for what
// only it can see (a figure from a helper or another Stick, or said on the way).
//
// Dates are put as people write them, in plain code: 2026-12-31 reads 31 December 2026. What stands in code, a link, a
// file name or a longer number stays as it is.
// STICKS_DRAFT_CHECK=off switches the look at the draft off.
import { NUMBER_GUARD_MARKER, uncalculatedNumbers } from "./number-guard.js";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Text that is copied, not written: code, a link's address, a web address. */
const COPIED = /```[\s\S]*?```|`[^`\n]*`|\]\([^)\n]*\)|https?:\/\/\S+/g;
/** A date by itself: not a part of a file name, an address, a time stamp or a longer number. */
const DATE = /(?<![\w/=.:+-])(20\d\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?![\w/=+-]|\.\w|:)/g;

/** "31 December 2026" from "2026-12-31". A reply in another language (it ends with its English version) is left alone. */
export function plainDates(text: string): string {
  if (/```en\b/.test(text)) return text;
  const put = (s: string) =>
    s.replace(DATE, (written, y: string, m: string, d: string) => {
      const day = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
      return day.getUTCDate() === Number(d) ? `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}` : written;
    });
  let out = "";
  let at = 0;
  for (const c of text.matchAll(COPIED)) {
    out += put(text.slice(at, c.index)) + c[0];
    at = c.index + c[0].length;
  }
  return out + put(text.slice(at));
}

/** A sum as the calculator takes it: its functions, whose names nobody would write. */
const SUM = /\b(?:days_between|add_days|working_days_between|add_working_days|is_working_day)\b|\btoday\(\)/;
/** Talk about how the Stick is set up, or about the check of its own figures. */
const SET_UP = [
  /\bmy (?:own )?(?:rules|instructions|guidelines|system prompt)\b/i,
  /\b(?:calculate|calculator) tool\b/i,
  /\b(?:number|figure) check\b/i,
];
/** The person brought it up, so the Stick may answer about it. */
const ASKED_ABOUT_IT = /\b(?:tools?|rules?|instructions?|guidelines|prompt|calculat\w*|formula|expression|how did you|how do you|check)\b/i;
/** Longer than this isn't a person's own message but a job the engine wrote, which names tools itself. */
const PERSON_WROTE = 1500;
/** Upstream puts the Stick's memory under the message (run-instructions.prompt.ts). */
const TURN_DATA = "\n\nCurrent turn data from Sticks (JSON):";

/** What a reply shows of the inside of the Stick: the words found, [] when it reads as a person would write it. */
export function shopTalk(reply: string, asked: string, tools: ReadonlySet<string>): string[] {
  const own = asked.split(TURN_DATA)[0]!;
  const person = own.length <= PERSON_WROTE ? own : "";
  const said = reply.replace(/```[\s\S]*?```/g, " ");
  const found = new Set<string>();
  for (const [name] of said.matchAll(/\b[a-z]+(?:_[a-z0-9]+)+\b/g)) if (tools.has(name) && !person.includes(name)) found.add(name);
  if (!ASKED_ABOUT_IT.test(person)) {
    const plain = said.replace(COPIED, (c) => (c.startsWith("`") ? c : " "));
    for (const part of [SUM, ...SET_UP]) {
      const m = part.exec(plain);
      if (m) found.add(m[0]);
    }
  }
  return [...found];
}

export const DRAFT_NOTE_START = "[Automated message from Sticks, not from your owner] Your reply has not been sent yet.";

/** The note that sends a draft back. */
export function draftNote(bad: { figures: string[]; talk: string[] }): string {
  return [
    DRAFT_NOTE_START,
    ...(bad.figures.length
      ? [`It has figures that did not come from the calculate tool, the person, a record or your instructions: ${bad.figures.join(", ")}. Work each of them out with the calculate tool first, or leave it out.`]
      : []),
    ...(bad.talk.length
      ? [`It shows how you work inside: ${bad.talk.map((t) => `"${t}"`).join(", ")}. Leave out the names of tools, your rules and checks, and sums as you typed them. If there is something you could not do, still say so plainly, with what it means for the person and what happens next.`]
      : []),
    "Now write the whole reply again, as the one finished answer: the person has not seen the first one, so say nothing about a check, a mistake or a correction.",
  ].join(" ");
}

/** The answer to the look after the run is a line about a figure at most, because the person has the reply already. Longer
 *  than this it is that reply once more (Ray 2026-12-27: his morning brief came a second time). */
const AFTERWARDS = 300;
export const ONCE_MORE_NOTE =
  "[Automated message from Sticks, not from your owner] This has not been sent. The person already has your reply, so don't send it again. If a figure in it was wrong, write one or two short sentences: which one, and what it should be. If none was, answer with only NO_RESPONSE. Say nothing about a check.";

type Draft = { runId: string; draft: string; asked: string; told: string[]; pictures?: boolean };
/** The kinds of fault this look finds. */
export type Fault = "figure" | "tool" | "sum" | "setup";
type Kept = { draft: string; figures: string[]; asked: string; at: Date; kinds: Fault[]; second?: { text: string; right: boolean } };
/** A reply that was sent back, and how the second try came out (corrections.ts). */
export type Mended = { at: Date; kinds: Fault[]; right: boolean; first: string; second: string };

/** Which kinds of fault a reply has. Never the words themselves: this is what is counted. */
export function faultsOf(bad: { figures: string[]; talk: string[] }, tools: ReadonlySet<string>): Fault[] {
  const kinds = bad.talk.map((t): Fault => (tools.has(t) ? "tool" : SUM.test(t) ? "sum" : "setup"));
  return [...new Set<Fault>([...(bad.figures.length ? (["figure"] as const) : []), ...kinds])];
}

const MAX_RUNS = 2000;

/** Looks at each run's reply, and sends it back once at most. `after` tells the look after the run which figures the Stick was already asked about. */
export class PlainAnswer {
  private runs = new Map<string, Kept>();
  private onceMore = new Set<string>();
  private tools: ReadonlySet<string>;
  private now: () => Date;

  // Written out, so that the live evals can load this file as it is (tests/skill_tool.mjs).
  constructor(tools: ReadonlySet<string>, now: () => Date = () => new Date()) {
    this.tools = tools;
    this.now = now;
  }

  private look(draft: string, asked: string, told: string[], pictures: boolean | undefined) {
    // A picture may hold the figure, and nobody can read it here.
    const figures = pictures ? [] : uncalculatedNumbers(draft, told);
    return { figures, talk: shopTalk(draft, asked, this.tools) };
  }

  check = ({ runId, draft, asked, told, pictures }: Draft): string | undefined => {
    if (!runId || this.onceMore.has(runId)) return undefined;
    // The check's own follow-up talks about figures and tools; its answer goes in the place of the last reply.
    if (asked.includes(NUMBER_GUARD_MARKER)) {
      if (draft.trim().length <= AFTERWARDS) return undefined;
      if (this.onceMore.size >= MAX_RUNS) this.onceMore.clear();
      this.onceMore.add(runId);
      return ONCE_MORE_NOTE;
    }
    const kept = this.runs.get(runId);
    if (kept) {
      // The second try goes out as it is. The note that asked for it names the figures, so it allows none of them.
      const { figures, talk } = this.look(draft, kept.asked, told.filter((t) => !t.startsWith(DRAFT_NOTE_START)), pictures);
      kept.second = { text: draft.trim(), right: !figures.length && !talk.length };
      return undefined;
    }
    const bad = this.look(draft, asked, told, pictures);
    if (!bad.figures.length && !bad.talk.length) return undefined;
    if (this.runs.size >= MAX_RUNS) this.runs.delete(this.runs.keys().next().value!);
    this.runs.set(runId, { draft: draft.trim(), figures: bad.figures, asked, at: this.now(), kinds: faultsOf(bad, this.tools) });
    return draftNote(bad);
  };

  /** Of these figures, the ones the Stick was not asked about yet. When the draft went out after all, that is all of them. */
  after(runId: string, reply: string, figures: string[]): string[] {
    const kept = this.runs.get(runId);
    if (!kept || reply.includes(kept.draft)) return figures;
    return figures.filter((f) => !kept.figures.includes(f));
  }

  /** The run is over: what became of the reply that was sent back, if one was. */
  finished({ runId }: { runId: string }): Mended | undefined {
    const kept = this.runs.get(runId);
    this.runs.delete(runId);
    this.onceMore.delete(runId);
    return kept && { at: kept.at, kinds: kept.kinds, right: kept.second?.right ?? false, first: kept.draft, second: kept.second?.text ?? "" };
  }
}
