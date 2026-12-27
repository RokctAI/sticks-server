// Sticks stay on the newest version of a model family by themselves (Ray 2026-12-27: "make model versions to change
// automatically so we can always be in latest version of that provider"). An entry of STICKS_AUTO_MODELS or
// STICKS_BACKUP_MODELS without a version ("anthropic/opus") follows that family; an entry with one
// ("anthropic/claude-opus-5-5") is held to exactly that model, as before.
//
// The provider's own list of models says what is out. A newer version takes over only when it is released (never a
// preview, a dated trial or another family), its price can be read and is not higher, and it passed a short test with
// the platform's own key: it answers, uses a tool and reads a picture, with the settings Sticks send. A dearer one is
// put to the platform's owner once. One whose price can't be read never takes over. When a version that took over gives
// trouble, everything goes back to the one before it by itself, and the owner hears of it.
//
// Where the engine asks: sticksModelVersions (patch 0141). A run that is under way stays on its version. A family joins
// only by being named in the setting. This file decides; model-follow-live.ts asks the provider, the database and the chat.

export type Tier = { inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number };
/** Dollars for a million tokens, as the catalogue has them. */
export type Cost = { input: number; output: number; cacheRead: number; cacheWrite: number; tiers?: Tier[] };
/** A model's card in the catalogue. What isn't named here goes along from the version before. */
export type Card = {
  id: string; name: string; provider: string; baseUrl: string; cost: Cost; contextWindow: number; maxTokens: number; input: string[];
  thinkingLevelMap?: Record<string, string | null>; compat?: Record<string, unknown>; [more: string]: unknown;
};
/** One model as the provider lists it. */
export type Listed = {
  id: string; display_name?: string; created_at?: string; lifecycle?: string; line?: string | null;
  max_input_tokens?: number; max_tokens?: number; capabilities?: Record<string, unknown>;
};

const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** "claude-opus-5-5" is the words claude and opus, version 5.5. Undefined: a date, or numbers in more than one place. Pure; tested. */
export function versionOf(id: string): { words: string[]; version: number[] } | undefined {
  const parts = id.toLowerCase().split(/[-_.\s]+/).filter(Boolean);
  const words = parts.filter((p) => !/^\d+$/.test(p));
  const from = parts.findIndex((p) => /^\d+$/.test(p));
  if (from < 0 || !words.length) return undefined;
  const numbers = parts.slice(from, from + parts.length - words.length);
  if (numbers.some((p) => !/^\d{1,3}$/.test(p))) return undefined;
  return { words, version: numbers.map(Number) };
}

/** Above zero when `a` is the later version. */
export function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
}
const sameWords = (a: string[], b: string[]) => a.join(" ") === b.join(" ");
/** The words of any id of the family, a dated one too: a Stick may still be saved on it. */
const wordsOf = (id: string) => id.toLowerCase().split(/[-_.\s]+/).filter((p) => p && !/^\d+$/.test(p));

export type FamilyEntry = { provider: string; family: string };

/** The entries of the settings that name a family: no version in it, and no model that is simply called that. Pure; tested. */
export function familyEntries(settings: Array<string | undefined>, isModel: (provider: string, id: string) => boolean): FamilyEntry[] {
  const out: FamilyEntry[] = [];
  for (const entry of settings.flatMap((s) => (s ?? "").split(",")).map((s) => s.trim())) {
    const slash = entry.indexOf("/");
    const [provider, family] = [entry.slice(0, slash), entry.slice(slash + 1).toLowerCase()];
    if (slash <= 0 || !family || /\d/.test(family) || isModel(provider, entry.slice(slash + 1))) continue;
    if (!out.some((o) => o.provider === provider && o.family === family)) out.push({ provider, family });
  }
  return out;
}

/** The newest plain version of a family among the cards the engine came with. Pure; tested. */
export function newestOf(cards: readonly Card[], family: string): Card | undefined {
  const wanted = wordsOf(family);
  const fits = cards.flatMap((card) => {
    const v = versionOf(card.id);
    return v && wanted.every((w) => v.words.includes(w)) ? [{ card, ...v }] : [];
  });
  const fewest = Math.min(...fits.map((f) => f.words.length));
  const plain = fits.filter((f) => f.words.length === fewest);
  // Two lines by that name: nobody can say which is meant.
  if (!plain.length || plain.some((f) => !sameWords(f.words, plain[0]!.words))) return undefined;
  return plain.reduce((a, b) => (compareVersions(b.version, a.version) > 0 ? b : a)).card;
}

/** Released versions of the same family above `current`, newest first. Pure; tested. */
export function newerVersions(listed: readonly Listed[], current: string, family: string, now: Date): Listed[] {
  const mine = versionOf(current);
  if (!mine) return [];
  return listed
    .flatMap((m) => {
      const v = versionOf(m.id);
      if (!v || !sameWords(v.words, mine.words) || compareVersions(v.version, mine.version) <= 0) return [];
      if ((m.lifecycle ?? "active") !== "active") return [];
      if (typeof m.line === "string" && m.line.toLowerCase() !== family) return [];
      if (m.created_at && new Date(m.created_at).getTime() > now.getTime()) return [];
      return [{ m, v }];
    })
    .sort((a, b) => compareVersions(b.v.version, a.v.version))
    .map(({ m }) => m);
}

const realPrice = (c: Omit<Tier, "inputTokensAbove">) => [c.input, c.output, c.cacheRead, c.cacheWrite].every((n) => Number.isFinite(n) && n > 0) && c.output >= c.input && c.cacheRead <= c.input;
/** A price that can be charged. */
export const priced = (c: Cost | undefined): c is Cost => !!c && realPrice(c) && (c.tiers ?? []).every(realPrice);

const at = (c: Cost, tokens: number): Omit<Tier, "inputTokensAbove"> =>
  (c.tiers ?? []).filter((t) => tokens > t.inputTokensAbove).reduce<Tier | Cost>((a, t) => ("inputTokensAbove" in a && a.inputTokensAbove > t.inputTokensAbove ? a : t), c);

/** -1 cheaper, 0 the same, 1 dearer: one sort of token that costs more, at any length, makes it dearer. `more`: how many more tokens the same words take. Pure; tested. */
export function comparePrice(next: Cost, now: Cost, more = 1): -1 | 0 | 1 {
  const lengths = [0, ...[...(next.tiers ?? []), ...(now.tiers ?? [])].map((t) => t.inputTokensAbove + 1)];
  // Up to two in a hundred more tokens is how one text differs from another.
  const by = more > 1.02 ? more : 1;
  let less = false;
  for (const n of lengths) {
    const [a, b] = [at(next, n), at(now, n)];
    for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      if (a[k] * by > b[k] + 1e-9) return 1;
      if (a[k] < b[k] - 1e-9) less = true;
    }
  }
  return less ? -1 : 0;
}
const samePrice = (a: Cost | undefined, b: Cost | undefined) => !!a && !!b && comparePrice(a, b) === 0 && comparePrice(b, a) === 0;

/**
 * A model's price from the provider's price page (Markdown): the table with the base input price, the row with exactly that
 * name, or its two rows for short and long prompts. Anything else on that name gives nothing. Pure; tested.
 */
export function priceOnPage(page: string, name: string): Cost | undefined {
  const lines = page.split("\n");
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  const head = lines.findIndex((l) => l.trim().startsWith("|") && /\|\s*base input/i.test(l));
  if (head < 0) return undefined;
  const titles = cells(lines[head]!).map((t) => t.toLowerCase());
  const column = (re: RegExp) => { const hits = titles.flatMap((t, i) => (re.test(t) ? [i] : [])); return hits.length === 1 ? hits[0]! : -1; };
  const at = { name: column(/^model$/), input: column(/^base input/), output: column(/^output/), cacheRead: column(/^cache (hits|reads?)/), cacheWrite: column(/^5m cache writes?/) };
  if (Object.values(at).some((i) => i < 0)) return undefined;
  const dollars = (cell: string | undefined) => {
    const m = /^\$(\d+(?:\.\d+)?)(?: USD)? \/ MTok(?:<sup>[\d,\s]+<\/sup>)?$/.exec(cell ?? "");
    return m ? Number(m[1]) : Number.NaN;
  };
  type Row = Omit<Tier, "inputTokensAbove"> & { upTo?: number; over?: number };
  const rows: Row[] = [];
  for (let i = head + 2; i < lines.length && lines[i]!.trim().startsWith("|"); i++) {
    const c = cells(lines[i]!);
    const title = c[at.name] ?? "";
    if (title !== name && !title.startsWith(`${name} (`)) continue;
    const row: Row = { input: dollars(c[at.input]), output: dollars(c[at.output]), cacheRead: dollars(c[at.cacheRead]), cacheWrite: dollars(c[at.cacheWrite]) };
    if (title !== name) {
      const m = /^\(for prompts (up to|over) ([\d,]+) tokens\)$/.exec(title.slice(name.length + 1));
      if (!m) return undefined;
      row[m[1] === "over" ? "over" : "upTo"] = Number(m[2]!.replace(/,/g, ""));
    }
    rows.push(row);
  }
  const plain = ({ upTo: _u, over: _o, ...price }: Row) => price;
  let cost: Cost | undefined;
  if (rows.length === 1 && rows[0]!.upTo === undefined && rows[0]!.over === undefined) cost = plain(rows[0]!);
  if (rows.length === 2) {
    const [short, long] = [rows.find((r) => r.upTo), rows.find((r) => r.over)];
    if (short && long && short.upTo === long.over) cost = { ...plain(short), tiers: [{ inputTokensAbove: long.over!, ...plain(long) }] };
  }
  return priced(cost) ? cost : undefined;
}

const supported = (v: unknown): boolean | undefined =>
  typeof v === "boolean" ? v : v && typeof v === "object" && typeof (v as { supported?: unknown }).supported === "boolean" ? (v as { supported: boolean }).supported : undefined;
const inside = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), v);

/** What a newer version can't do that the one of now can, in words for the owner. Pure; tested. */
export function lessThanNow(next: Listed, now: Listed | undefined, card: Card): string | undefined {
  if (card.input.includes("image") && supported(inside(next.capabilities, "image_input")) === false) return "it can't read pictures";
  if (next.max_input_tokens && next.max_input_tokens < (now?.max_input_tokens ?? 0)) return "it can't read as much at once";
  if (next.max_tokens && next.max_tokens < (now?.max_tokens ?? 0)) return "it can't write as much at once";
  return undefined;
}

/** The card of a version the engine's own catalogue doesn't know yet: the one before it, with what the provider says of this one. Pure; tested. */
export function cardFor(next: Listed, before: Card, cost: Cost): Card {
  const levels: Record<string, string | null> = { ...before.thinkingLevelMap };
  for (const level of LEVELS) if (supported(inside(next.capabilities, "effort", level)) === false) levels[level] = null;
  if (supported(inside(next.capabilities, "thinking", "types", "disabled")) === false) levels.off = null;
  return {
    ...before,
    id: next.id,
    name: next.display_name ?? next.id,
    cost,
    contextWindow: Math.min(before.contextWindow, next.max_input_tokens ?? before.contextWindow),
    maxTokens: Math.min(before.maxTokens, next.max_tokens ?? before.maxTokens),
    thinkingLevelMap: levels,
    // A version that enforces a tool's schema may stop in a way this engine doesn't know. Without it, it asks as it always could.
    compat: { ...before.compat, supportsStrictTools: false },
  };
}

/**
 * current: runs now. previous: ran before it, the way back. withdrawn: took over and was taken back. asked: the owner has a
 * card on its price. stay: the owner said no to its price. failed: didn't pass the test. unpriced: its price can't be read.
 */
export type VersionState = "current" | "previous" | "withdrawn" | "asked" | "stay" | "failed" | "unpriced";
export type VersionRow = {
  provider: string; family: string; id: string; state: VersionState; card: Card;
  /** The price the owner said yes to. */
  agreed?: Cost | undefined;
  /** What the owner heard about it last, so it is said once. */
  told: string;
  /** How often it was taken back. */
  back: number;
  since: Date;
  ask?: { runId: string; messageId: string; userId: string } | undefined;
};
export type VersionStore = { all: () => Promise<VersionRow[]>; save: (row: VersionRow) => Promise<void> };

/** ok; failed (its own doing, `why` in plain words); later (nothing can be said now: busy, down, no answer). */
export type Verdict = { kind: "ok" } | { kind: "failed"; why: string } | { kind: "later" };
/** Runs that ended in the last while, on this version and on the platform's other models. */
export type Recent = { mine: { runs: number; trouble: number }; others: { runs: number; trouble: number } };

export type FollowDeps = {
  /** The cards the engine came with. */
  bundled: (provider: string) => readonly Card[];
  store: VersionStore;
  /** Undefined: no answer. */
  list: (provider: string) => Promise<Listed[] | undefined>;
  /** From the provider's price page; undefined when it can't be read. */
  pagePrice: (provider: string, name: string) => Promise<Cost | undefined>;
  /** How many tokens a fixed text takes; undefined when it can't be asked now. */
  countTokens: (provider: string, id: string) => Promise<number | undefined>;
  check: (card: Card) => Promise<Verdict>;
  recent: (provider: string, id: string, since: Date) => Promise<Recent>;
  /** To the platform's owner. False or undefined: not reached. */
  tell: (text: string) => Promise<boolean>;
  ask: (text: string, detail: string) => Promise<VersionRow["ask"]>;
  closeAsk: (ask: NonNullable<VersionRow["ask"]>, answer: string) => Promise<void>;
  withdrawAsk: (ask: NonNullable<VersionRow["ask"]>) => Promise<void>;
  /** The cards the catalogue has to have beside its own. */
  publish: (added: Map<string, Card[]>) => void;
  log?: (msg: string, fields: Record<string, unknown>) => void;
  now?: () => Date;
};

export const LOOK_EVERY_MS = 6 * 60 * 60_000;
export const WATCH_EVERY_MS = 5 * 60_000;
/** A version that failed its test is tried again after this. */
export const TRY_AGAIN_MS = 20 * 60 * 60_000;
/** One that was taken back, after this, and no more than twice in all. */
export const AFTER_BACK_MS = 7 * 24 * 60 * 60_000;
export const MAX_BACK = 2;
export const RECENT_MS = 2 * 60 * 60_000;
const RECHECK_MS = 30 * 60_000;
/** A version is watched this long after it took over; what goes wrong later has another cause. */
export const WATCHED_MS = 7 * 24 * 60 * 60_000;
/** From this many troubled runs, and half of all, it goes back without another test. */
export const MANY = 4;

export const VERSION_ACTIONS = [
  { id: "up", label: "Move up" },
  { id: "stay", label: "Stay" },
] as const;

const money = (n: number) => `$${Number(n.toFixed(4))}`;
const priceWords = (c: Cost) => `${money(c.input)} in and ${money(c.output)} out for a million tokens${c.tiers?.length ? " (more for long chats)" : ""}`;

type Family = FamilyEntry & { words: string[]; card: Card; since: Date | undefined; checkedAt: number };

export class ModelFollower {
  private families: Family[] = [];
  private rows: VersionRow[] = [];
  private busy: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: FollowDeps) {}

  private now = () => this.deps.now?.() ?? new Date();
  private log = (msg: string, fields: Record<string, unknown> = {}) => this.deps.log?.(msg, fields);
  /** One thing at a time: a look, a watch and an answer never cross. */
  private alone<T>(work: () => Promise<T>): Promise<T> {
    const next = this.busy.then(work);
    this.busy = next.catch(() => undefined);
    return next;
  }
  private bundledCard = (provider: string, id: string) => this.deps.bundled(provider).find((c) => c.id === id);
  private rowsOf = (f: FamilyEntry) => this.rows.filter((r) => r.provider === f.provider && r.family === f.family);

  /** Where every family stands: what ran last, else the newest version the engine came with. Throws on a family nobody knows. */
  async start(entries: FamilyEntry[]): Promise<void> {
    this.rows = entries.length ? await this.deps.store.all() : [];
    this.families = entries.map((e) => {
      const row = this.rowsOf(e).find((r) => r.state === "current");
      const card = row ? (this.bundledCard(e.provider, row.id) ?? row.card) : newestOf(this.deps.bundled(e.provider), e.family);
      if (!card) throw new Error(`no model of the family ${e.provider}/${e.family} is known`);
      return { ...e, card, words: wordsOf(card.id), since: row?.since, checkedAt: 0 };
    });
    this.publish();
  }

  get following(): boolean {
    return this.families.length > 0;
  }

  /** The version that runs now for a family's name or any version of it; undefined for a model nobody follows. */
  current = (provider: string, id: string, recorded?: string | null): string | undefined => {
    const family = this.families.find((f) => f.provider === provider && (id.toLowerCase() === f.family || sameWords(wordsOf(id), f.words)));
    if (!family) return undefined;
    if (recorded && recorded !== family.card.id && sameWords(wordsOf(recorded), family.words)) {
      const row = this.rowsOf(family).find((r) => r.id === recorded);
      if (row ? row.state === "previous" : this.bundledCard(provider, recorded)) return recorded;
    }
    return family.card.id;
  };

  private publish(): void {
    const added = new Map<string, Card[]>();
    for (const r of this.rows) {
      if ((r.state !== "current" && r.state !== "previous") || this.bundledCard(r.provider, r.id)) continue;
      added.set(r.provider, [...(added.get(r.provider) ?? []), r.card]);
    }
    this.deps.publish(added);
  }

  private async save(row: VersionRow): Promise<VersionRow> {
    await this.deps.store.save(row);
    this.rows = [...this.rows.filter((r) => !(r.provider === row.provider && r.family === row.family && r.id === row.id)), row];
    return row;
  }

  /** Says a thing about a version once; one the owner couldn't be reached with is said at the next look. */
  private async tellOnce(row: VersionRow, what: string, text: string): Promise<void> {
    if (row.told === what || !(await this.deps.tell(text).catch(() => false))) return;
    await this.save({ ...row, told: what });
  }

  /** Looks at the provider's list for each family; answers how many moved up. */
  look = (): Promise<number> =>
    this.alone(async () => {
      const lists = new Map<string, Listed[] | undefined>();
      const moved: Array<{ from: Card; to: Card; price: number }> = [];
      for (const family of this.families) {
        try {
          if (!lists.has(family.provider)) lists.set(family.provider, await this.deps.list(family.provider).catch(() => undefined));
          const listed = lists.get(family.provider);
          if (!listed?.length) continue;
          const from = family.card;
          const price = await this.lookAt(family, listed);
          if (price !== undefined) moved.push({ from, to: family.card, price });
        } catch (error) {
          this.log("model version look failed", { family: family.family, error: String(error) });
        }
      }
      if (moved.length) {
        const lines = moved.map((m) => `${m.to.name} instead of ${m.from.name}${m.price < 0 ? ", which costs less" : m.price > 0 ? ", at the price you said yes to" : ", at the same price"}`);
        await this.deps.tell(`Your Sticks run on a newer model now: ${lines.join("; ")}. It passed its test first.`).catch(() => false);
      }
      return moved.length;
    });

  /** The price step when the family moved up, else undefined. */
  private async lookAt(family: Family, listed: Listed[]): Promise<number | undefined> {
    const now = this.now();
    const mine = listed.find((m) => m.id === family.card.id);
    for (const next of newerVersions(listed, family.card.id, family.family, now)) {
      const name = next.display_name ?? next.id;
      const old = this.rowsOf(family).find((r) => r.id === next.id);
      const age = old ? now.getTime() - old.since.getTime() : Number.POSITIVE_INFINITY;
      if (old?.state === "withdrawn" && (old.back >= MAX_BACK || age < AFTER_BACK_MS)) continue;
      const known = this.bundledCard(family.provider, next.id);
      const cost = priced(known?.cost) ? known.cost : await this.price(family, name);
      const card = known ?? cardFor(next, family.card, cost ?? family.card.cost);
      const row: VersionRow = { provider: family.provider, family: family.family, id: next.id, told: "", back: 0, since: now, ...old, state: old?.state ?? "unpriced", card };
      if (!cost) {
        const kept = await this.save({ ...row, state: "unpriced" });
        await this.tellOnce(kept, "unpriced", `${name} is out, but I can't read its price, so your Sticks stay on ${family.card.name}. I look again every day.`);
        continue;
      }
      const more = await this.moreTokens(family, next.id);
      if (more === undefined) continue;
      const step = comparePrice(cost, family.card.cost, more);
      if (step > 0 && !samePrice(row.agreed, cost)) {
        await this.askAbout(family, row, cost, more);
        continue;
      }
      if (old?.state === "failed" && age < TRY_AGAIN_MS) continue;
      const less = lessThanNow(next, mine, family.card);
      const verdict: Verdict = less ? { kind: "failed", why: less } : await this.deps.check(card);
      this.log("model version checked", { id: next.id, verdict: verdict.kind, ...(verdict.kind === "failed" ? { why: verdict.why } : {}) });
      if (verdict.kind === "later") continue;
      if (verdict.kind === "failed") {
        const kept = await this.save({ ...row, state: "failed", since: now });
        await this.tellOnce(kept, "failed", `${name} is out, but it didn't pass its test: ${verdict.why}. Your Sticks stay on ${family.card.name}, and I try it again every day.`);
        continue;
      }
      await this.moveTo(family, row);
      return step;
    }
    return undefined;
  }

  /** From the page, and only when the page still says what we charge for the version of now: else it isn't read right. */
  private async price(family: Family, name: string): Promise<Cost | undefined> {
    const mine = await this.deps.pagePrice(family.provider, family.card.name).catch(() => undefined);
    if (!samePrice(mine, family.card.cost)) return undefined;
    const cost = await this.deps.pagePrice(family.provider, name).catch(() => undefined);
    return priced(cost) ? cost : undefined;
  }

  private async moreTokens(family: Family, id: string): Promise<number | undefined> {
    const [next, now] = [await this.deps.countTokens(family.provider, id).catch(() => undefined), await this.deps.countTokens(family.provider, family.card.id).catch(() => undefined)];
    return next && now ? next / now : undefined;
  }

  private async askAbout(family: Family, row: VersionRow, cost: Cost, more: number): Promise<void> {
    // Said no, or the same question is still open.
    if (row.state === "stay" || (row.state === "asked" && row.ask && samePrice(this.rowsOf(family).find((r) => r.id === row.id)?.card.cost, cost))) return;
    if (row.ask) await this.deps.withdrawAsk(row.ask).catch(() => undefined);
    const detail = [
      `${family.card.name} (now): ${priceWords(family.card.cost)}`,
      `${row.card.name}: ${priceWords(cost)}`,
      ...(more > 1.02 ? [`It also counts the same words as about ${Math.round((more - 1) * 100)}% more tokens.`] : []),
      "Businesses would use more credits for the same work. Until you say yes, everything stays as it is.",
    ].join("\n");
    const ask = await this.deps.ask(`${row.card.name} is out and costs more than ${family.card.name}. Should your Sticks move to it?`, detail).catch(() => undefined);
    await this.save({ ...row, ask, agreed: undefined, state: ask ? "asked" : "unpriced" });
  }

  private async moveTo(family: Family, row: VersionRow): Promise<void> {
    const now = this.now();
    const before = this.rowsOf(family).find((r) => r.id === family.card.id);
    if (row.ask) await this.deps.withdrawAsk(row.ask).catch(() => undefined);
    // The way back is written before the new one, so a stop in between leaves the old one running.
    await this.save({ provider: family.provider, family: family.family, id: family.card.id, told: "", back: 0, ...before, state: "previous", card: family.card, since: now });
    await this.save({ ...row, state: "current", ask: undefined, since: now });
    this.log("model version moved up", { family: family.family, from: family.card.id, to: row.id });
    family.card = row.card;
    family.since = now;
    // The first trouble is looked into at once.
    family.checkedAt = 0;
    this.publish();
    for (const r of this.rowsOf(family)) {
      if (!r.ask || compareVersions(versionOf(r.id)?.version ?? [], versionOf(row.id)?.version ?? []) > 0) continue;
      await this.deps.withdrawAsk(r.ask).catch(() => undefined);
      await this.save({ ...r, ask: undefined, state: "stay" });
    }
  }

  /** Whether a version that took over does well; answers how many went back. */
  watch = (): Promise<number> =>
    this.alone(async () => {
      let back = 0;
      for (const family of this.families) {
        const before = this.rowsOf(family).filter((r) => r.state === "previous").sort((a, b) => b.since.getTime() - a.since.getTime())[0];
        if (!before || !family.since) continue;
        try {
          const now = this.now().getTime();
          if (now - family.since.getTime() > WATCHED_MS) continue;
          const { mine, others } = await this.deps.recent(family.provider, family.card.id, new Date(Math.max(family.since.getTime(), now - RECENT_MS)));
          if (!mine.trouble) continue;
          // The whole platform in trouble isn't this version's doing.
          const everywhere = others.runs >= MANY && others.trouble * 2 >= others.runs;
          let why = mine.trouble >= MANY && mine.trouble * 2 >= mine.runs && !everywhere ? `${mine.trouble} of its last ${mine.runs} pieces of work went wrong` : undefined;
          if (!why && now - family.checkedAt >= RECHECK_MS) {
            family.checkedAt = now;
            const verdict = await this.deps.check(family.card);
            if (verdict.kind === "failed") why = verdict.why;
          }
          if (!why) continue;
          await this.goBack(family, before, why);
          back++;
        } catch (error) {
          this.log("model version watch failed", { family: family.family, error: String(error) });
        }
      }
      return back;
    });

  private async goBack(family: Family, before: VersionRow, why: string): Promise<void> {
    const now = this.now();
    const bad = this.rowsOf(family).find((r) => r.id === family.card.id)!;
    const card = this.bundledCard(before.provider, before.id) ?? before.card;
    await this.save({ ...bad, state: "withdrawn", back: bad.back + 1, since: now, told: "" });
    await this.save({ ...before, state: "current", since: now });
    this.log("model version went back", { family: family.family, from: bad.id, to: before.id, why });
    family.card = card;
    family.since = now;
    this.publish();
    await this.deps.tell(`${bad.card.name} gave trouble: ${why}. Your Sticks are back on ${card.name}, and nothing is needed from you.`).catch(() => false);
  }

  /** The owner's tap on a card about a dearer version. False: not one of these cards. Undefined work is left to the next look. */
  async answer(input: { runId: string; messageId: string; answeredByUserId: string; answer: string }): Promise<boolean> {
    const mine = () => this.rows.find((r) => r.ask?.runId === input.runId && r.ask.messageId === input.messageId);
    if (!mine()) return false;
    const answer = input.answer.trim().toLowerCase();
    const yes = await this.alone(async () => {
      const row = mine();
      if (!row?.ask || row.ask.userId !== input.answeredByUserId || (answer !== "up" && answer !== "stay")) return false;
      await this.save({ ...row, state: answer === "up" ? "unpriced" : "stay", ask: undefined, ...(answer === "up" ? { agreed: row.card.cost } : {}) });
      await this.deps.closeAsk(row.ask, answer);
      return answer === "up";
    });
    if (yes) void this.look().catch((error) => this.log("model version look failed", { error: String(error) }));
    return true;
  }
}
