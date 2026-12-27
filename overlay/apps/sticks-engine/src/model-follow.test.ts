import { beforeEach, describe, expect, it } from "vitest";
import {
  AFTER_BACK_MS, type Card, cardFor, comparePrice, type Cost, familyEntries, type FollowDeps, type Listed, MANY, ModelFollower, newerVersions, newestOf, priceOnPage, type Recent,
  TRY_AGAIN_MS, type Verdict, type VersionRow, versionOf,
} from "./model-follow.js";

// A made-up provider with made-up models: "nova" and "lyra" are two families of "acme".
const HOUR = 60 * 60_000;
const P: Cost = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const DEARER: Cost = { input: 5, output: 25, cacheRead: 0.25, cacheWrite: 6.25 };
const LYRA: Cost = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }] };
const card = (id: string, name: string, cost: Cost): Card => ({ id, name, provider: "acme", baseUrl: "https://acme.example", cost, contextWindow: 1_000_000, maxTokens: 128_000, input: ["text", "image"], thinkingLevelMap: { low: "low", max: "max" }, compat: { a: true, supportsStrictTools: true } });
const BUNDLED = [card("acme-nova-5", "Acme Nova 5", DEARER), card("acme-nova-5-5", "Acme Nova 5.5", P), card("acme-nova-4-20250101", "Acme Nova 4", DEARER), card("acme-lyra-5-5", "Acme Lyra 5.5", LYRA), card("acme-titan-9", "Acme Titan 9", DEARER)];
const listed = (id: string, name: string, more: Partial<Listed> = {}): Listed => ({ id, display_name: name, created_at: "2026-12-01T00:00:00Z", lifecycle: "active", line: id.split("-")[1]!, max_input_tokens: 1_000_000, max_tokens: 128_000, ...more });
const NOW55 = [listed("acme-nova-5-5", "Acme Nova 5.5"), listed("acme-lyra-5-5", "Acme Lyra 5.5")];
const N56 = listed("acme-nova-5-6", "Acme Nova 5.6");
const N57 = listed("acme-nova-5-7", "Acme Nova 5.7");
const ENTRIES = [{ provider: "acme", family: "lyra" }, { provider: "acme", family: "nova" }];
const QUIET: Recent = { mine: { runs: 3, trouble: 0 }, others: { runs: 3, trouble: 0 } };

let list: Listed[] | undefined;
let page: Record<string, Cost | undefined>;
let verdicts: Record<string, Verdict>;
let tokens: Record<string, number>;
let recent: Recent;
let said: string[];
let asks: Array<{ text: string; detail: string; closed?: string; taken?: boolean }>;
let tried: string[];
let rows: VersionRow[];
let added: Map<string, Card[]>;
let clock: number;
let reachable: boolean;

const deps = (): FollowDeps => ({
  bundled: () => BUNDLED,
  store: { all: async () => structuredClone(rows), save: async (r) => { rows = [...rows.filter((x) => x.id !== r.id), structuredClone(r)]; } },
  list: async () => list,
  pagePrice: async (_, name) => page[name],
  countTokens: async (_, id) => tokens[id] ?? 1000,
  check: async (c) => { tried.push(c.id); return verdicts[c.id] ?? { kind: "ok" }; },
  recent: async () => recent,
  tell: async (text) => { if (reachable) said.push(text); return reachable; },
  ask: async (text, detail) => { asks.push({ text, detail }); return { runId: `r${asks.length}`, messageId: `m${asks.length}`, userId: "ray" }; },
  closeAsk: async (a, answer) => { asks[Number(a.runId.slice(1)) - 1]!.closed = answer; },
  withdrawAsk: async (a) => { asks[Number(a.runId.slice(1)) - 1]!.taken = true; },
  publish: (m) => { added = m; },
  now: () => new Date(clock),
});
const follower = async () => { const f = new ModelFollower(deps()); await f.start(ENTRIES); return f; };
const tap = (f: ModelFollower, n: number, answer: string, who = "ray") => f.answer({ runId: `r${n}`, messageId: `m${n}`, answeredByUserId: who, answer });

beforeEach(() => {
  list = [...NOW55];
  page = { "Acme Nova 5.5": P, "Acme Nova 5.6": P, "Acme Nova 5.7": P, "Acme Lyra 5.5": LYRA };
  verdicts = {}; tokens = {}; recent = QUIET; said = []; asks = []; tried = []; rows = []; added = new Map(); clock = Date.parse("2026-12-27T08:00:00Z"); reachable = true;
});

describe("reading ids, settings and prices", () => {
  it("splits a name into its family and its version", () => {
    expect(versionOf("claude-opus-5-5")).toEqual({ words: ["claude", "opus"], version: [5, 5] });
    expect(versionOf("gpt-6.3-astra")).toEqual({ words: ["gpt", "astra"], version: [6, 3] });
    expect(versionOf("claude-haiku-4-5-20251001")).toBeUndefined();
    expect(versionOf("model-5-mini-2")).toBeUndefined();
    expect(versionOf("gpt-oss-120b")).toBeUndefined();
  });

  it("only an entry without a version names a family", () => {
    const known = (_: string, id: string) => id === "plain";
    expect(familyEntries(["acme/lyra,acme/acme-nova-5-5", "acme/Lyra, other/plain ,groq/openai/gpt-oss-120b", undefined], known)).toEqual([{ provider: "acme", family: "lyra" }]);
  });

  it("starts from the newest plain version the engine came with", () => {
    expect(newestOf(BUNDLED, "nova")?.id).toBe("acme-nova-5-5");
    expect(newestOf(BUNDLED, "comet")).toBeUndefined();
    expect(newestOf([card("a-nova-5", "A", P), card("b-nova-6", "B", P)], "nova")).toBeUndefined();
  });

  it("takes only released versions of the same family, newest first", () => {
    const all = [
      ...NOW55, N56, N57, listed("acme-nova-5-8-preview", "x"), listed("acme-nova-5-8-20270101", "x"), listed("acme-nova-fast-5-9", "x"), listed("acme-titan-10", "x"),
      listed("acme-nova-6", "x", { lifecycle: "deprecated" }), listed("acme-nova-7", "x", { created_at: "2027-02-01T00:00:00Z" }), listed("acme-nova-8", "x", { line: "titan" }), listed("acme-nova-5", "x"),
    ];
    expect(newerVersions(all, "acme-nova-5-5", "nova", new Date(clock)).map((m) => m.id)).toEqual(["acme-nova-5-7", "acme-nova-5-6"]);
    expect(newerVersions([listed("acme-nova-5-10", "x")], "acme-nova-5-9", "nova", new Date(clock))).toHaveLength(1);
  });

  const PAGE = [
    "| Model | Input | Output |", "| --- | --- | --- |", "| Acme Nova 5.6 | $1 USD / MTok | $2 USD / MTok |", "",
    "| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |",
    "| :---- | :---- | :---- | :---- | :---- | :---- |",
    "| Acme Nova 5.6 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |",
    "| Acme Nova 5.7 ([limited](https://acme.example)) | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok | $20 / MTok |",
    "| Acme Nova 5.8 | from $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok | $20 / MTok |",
    "| Acme Lyra 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |",
    "| Acme Lyra 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |",
    "", "| Model | Base input tokens |", "| Acme Nova 5.9 | $1 / MTok |",
  ].join("\n");

  it("reads a price only where the page says it plainly", () => {
    expect(priceOnPage(PAGE, "Acme Nova 5.6")).toEqual(P);
    expect(priceOnPage(PAGE, "Acme Lyra 5.5")).toEqual(LYRA);
    for (const name of ["Acme Nova 5.7", "Acme Nova 5.8", "Acme Nova 5.9", "Acme Nova 5"]) expect(priceOnPage(PAGE, name)).toBeUndefined();
    expect(priceOnPage(PAGE.replace(/Cache hits and refreshes/, "Reads"), "Acme Nova 5.6")).toBeUndefined();
    expect(priceOnPage("<html>Sign in</html>", "Acme Nova 5.6")).toBeUndefined();
  });

  it("one sort of token that costs more makes it dearer, at any length", () => {
    expect(comparePrice(P, P)).toBe(0);
    expect(comparePrice({ ...P, output: 21, input: 1 }, P)).toBe(1);
    expect(comparePrice({ ...P, input: 3 }, P)).toBe(-1);
    expect(comparePrice({ ...LYRA, tiers: [] }, LYRA)).toBe(-1);
    expect(comparePrice({ ...LYRA, tiers: [{ ...LYRA.tiers![0]!, inputTokensAbove: 50_000 }] }, LYRA)).toBe(1);
    expect(comparePrice(P, P, 1.01)).toBe(0);
    expect(comparePrice(P, P, 1.3)).toBe(1);
  });

  it("a new version's card says what the provider says of it", () => {
    const next = { ...N56, max_tokens: 64_000, capabilities: { effort: { max: { supported: false } }, thinking: { types: { disabled: { supported: false } } } } };
    expect(cardFor(next, BUNDLED[1]!, DEARER)).toMatchObject({
      id: "acme-nova-5-6", name: "Acme Nova 5.6", provider: "acme", cost: DEARER, maxTokens: 64_000, contextWindow: 1_000_000,
      thinkingLevelMap: { low: "low", max: null, off: null }, compat: { a: true, supportsStrictTools: false },
    });
  });
});

describe("following a family", () => {
  it("a new version at the same price takes over after its test, with its price, and the owner hears it", async () => {
    const f = await follower();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    list!.push(N56);
    expect(await f.look()).toBe(1);
    expect(tried).toEqual(["acme-nova-5-6"]);
    // By the family's name and by any version a Stick was saved on.
    for (const id of ["nova", "acme-nova-5-5", "acme-nova-5", "acme-nova-4-20250101", "acme-nova-5-6"]) expect(f.current("acme", id)).toBe("acme-nova-5-6");
    expect(f.current("acme", "acme-lyra-5-5")).toBe("acme-lyra-5-5");
    expect(added.get("acme")).toMatchObject([{ id: "acme-nova-5-6", cost: P }]);
    expect(said).toEqual([expect.stringContaining("Acme Nova 5.6 instead of Acme Nova 5.5, at the same price")]);
    // Nothing more to do, and a new start stands where this one stood.
    expect(await f.look()).toBe(0);
    added = new Map();
    const again = await follower();
    expect(again.current("acme", "nova")).toBe("acme-nova-5-6");
    expect(added.get("acme")).toHaveLength(1);
    expect(tried).toHaveLength(1);
  });

  it("a model nobody follows is left alone, and no other family joins", async () => {
    const f = await follower();
    list!.push(N56, listed("acme-titan-10", "Acme Titan 10"), listed("acme-comet-1", "Acme Comet 1"));
    await f.look();
    expect(f.current("acme", "acme-titan-9")).toBeUndefined();
    expect(f.current("other", "acme-nova-5-5")).toBeUndefined();
    expect(f.current("acme", "acme-nova-5-5-fast")).toBeUndefined();
    expect(tried).toEqual(["acme-nova-5-6"]);
    await expect(new ModelFollower(deps()).start([{ provider: "acme", family: "comet" }])).rejects.toThrow("acme/comet");
  });

  it("a run under way keeps its version, unless that one was taken back", async () => {
    const f = await follower();
    list!.push(N56);
    await f.look();
    expect(f.current("acme", "acme-nova-5-5", "acme-nova-5-5")).toBe("acme-nova-5-5");
    expect(f.current("acme", "acme-nova-5-5", "acme-lyra-5-5")).toBe("acme-nova-5-6");
    recent = { mine: { runs: 4, trouble: 4 }, others: { runs: 0, trouble: 0 } };
    await f.watch();
    expect(f.current("acme", "nova", "acme-nova-5-6")).toBe("acme-nova-5-5");
  });

  it("a dearer one waits for the owner's yes and is asked once", async () => {
    const f = await follower();
    list!.push(N56);
    page["Acme Nova 5.6"] = DEARER;
    await f.look();
    await f.look();
    expect(asks).toHaveLength(1);
    expect(asks[0]!.text).toContain("costs more than Acme Nova 5.5");
    expect(asks[0]!.detail).toContain("$5 in and $25 out");
    expect(tried).toEqual([]);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    // Somebody else's tap, and a card that isn't ours.
    expect(await tap(f, 1, "up", "eve")).toBe(true);
    expect(await tap(f, 9, "up")).toBe(false);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    expect(await tap(f, 1, "up")).toBe(true);
    await f.watch(); // behind the look the yes started
    expect(asks[0]!.closed).toBe("up");
    expect(tried).toEqual(["acme-nova-5-6"]);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-6");
    expect(added.get("acme")![0]!.cost).toEqual(DEARER);
    expect(asks).toHaveLength(1);
  });

  it("a no holds, also after a new start, until the price comes down", async () => {
    let f = await follower();
    list!.push(N56);
    page["Acme Nova 5.6"] = DEARER;
    await f.look();
    await tap(f, 1, "stay");
    f = await follower();
    await f.look();
    expect(asks).toHaveLength(1);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    page["Acme Nova 5.6"] = P;
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-6");
  });

  it("a yes to one price is no yes to a higher one", async () => {
    const f = await follower();
    list!.push(N56);
    page["Acme Nova 5.6"] = DEARER;
    await f.look();
    page["Acme Nova 5.6"] = { ...DEARER, output: 50 };
    await tap(f, 1, "up");
    await f.watch();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    expect(asks).toHaveLength(2);
    expect(asks[1]!.detail).toContain("$50 out");
  });

  it("the same price with more tokens for the same words is dearer", async () => {
    const f = await follower();
    list!.push(N56);
    tokens["acme-nova-5-6"] = 1300;
    await f.look();
    expect(asks[0]!.detail).toContain("30% more tokens");
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
  });

  it("without a price it never takes over, and that is said once", async () => {
    const f = await follower();
    list!.push(N56);
    delete page["Acme Nova 5.6"];
    reachable = false;
    await f.look();
    reachable = true;
    await f.look();
    await f.look();
    expect(said).toEqual([expect.stringContaining("can't read its price")]);
    // A page that has another price for the version of now isn't read right either.
    page["Acme Nova 5.6"] = P;
    page["Acme Nova 5.5"] = { ...P, input: 3 };
    await f.look();
    expect(tried).toEqual([]);
    page["Acme Nova 5.5"] = P;
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-6");
  });

  it("one that fails its test stays out, is said once and is tried again a day later", async () => {
    const f = await follower();
    list!.push(N56);
    verdicts["acme-nova-5-6"] = { kind: "failed", why: "it didn't read a picture" };
    await f.look();
    clock += 6 * HOUR;
    await f.look();
    expect(tried).toHaveLength(1);
    clock += TRY_AGAIN_MS;
    await f.look();
    expect(tried).toHaveLength(2);
    expect(said).toEqual([expect.stringContaining("it didn't read a picture")]);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    verdicts = {};
    clock += TRY_AGAIN_MS;
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-6");
  });

  it("one that does less than now stays out untried", async () => {
    const f = await follower();
    list!.push({ ...N56, capabilities: { image_input: { supported: false } } }, { ...N57, max_input_tokens: 200_000 });
    await f.look();
    expect(tried).toEqual([]);
    expect(said.join()).toMatch(/can't read as much.*can't read pictures/s);
  });

  it("no answer, a busy test or an empty list changes nothing and says nothing", async () => {
    const f = await follower();
    list = undefined;
    expect(await f.look()).toBe(0);
    list = [];
    expect(await f.look()).toBe(0);
    list = [...NOW55, N56];
    verdicts["acme-nova-5-6"] = { kind: "later" };
    expect(await f.look()).toBe(0);
    expect(said).toEqual([]);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    verdicts = {};
    expect(await f.look()).toBe(1);
  });

  it("two versions at once: the newest that passes, else the one below it", async () => {
    let f = await follower();
    list!.push(N56, N57);
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-7");
    expect(tried).toEqual(["acme-nova-5-7"]);

    rows = []; tried = [];
    page["Acme Nova 5.7"] = DEARER;
    f = await follower();
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-6");
    expect(asks).toHaveLength(1);
    // The question about the newest is still open, and a yes moves on to it.
    await tap(f, 1, "up");
    await f.watch();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-7");
  });

  it("a question about a version that was passed over is taken back", async () => {
    const f = await follower();
    list!.push(N56);
    page["Acme Nova 5.6"] = DEARER;
    await f.look();
    list!.push(N57);
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-7");
    expect(asks[0]!.taken).toBe(true);
  });
});

describe("going back", () => {
  const moved = async () => { const f = await follower(); list!.push(N56); await f.look(); tried = []; said = []; return f; };

  it("trouble that the test finds too takes everything back, and the owner hears it", async () => {
    const f = await moved();
    recent = { mine: { runs: 9, trouble: 1 }, others: { runs: 0, trouble: 0 } };
    verdicts["acme-nova-5-6"] = { kind: "failed", why: "it gave no answer" };
    clock += HOUR;
    expect(await f.watch()).toBe(1);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    expect(said).toEqual([expect.stringContaining("back on Acme Nova 5.5")]);
    // It doesn't come straight back, and comes back once it has had its rest and passes.
    verdicts = {}; recent = QUIET;
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    clock += AFTER_BACK_MS + 1;
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-6");
    // After the second time it stays away, but the next version doesn't.
    recent = { mine: { runs: MANY, trouble: MANY }, others: { runs: 0, trouble: 0 } };
    await f.watch();
    recent = QUIET;
    clock += 3 * AFTER_BACK_MS;
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-5");
    list!.push(N57);
    await f.look();
    expect(f.current("acme", "nova")).toBe("acme-nova-5-7");
  });

  it("one bad run with a good test changes nothing, and it isn't tested over and over", async () => {
    const f = await moved();
    recent = { mine: { runs: 9, trouble: 1 }, others: { runs: 0, trouble: 0 } };
    clock += HOUR;
    await f.watch();
    clock += 5 * 60_000;
    await f.watch();
    expect(tried).toEqual(["acme-nova-5-6"]);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-6");
  });

  it("when everything is in trouble it isn't this version", async () => {
    const f = await moved();
    recent = { mine: { runs: 8, trouble: 8 }, others: { runs: 8, trouble: 7 } };
    expect(await f.watch()).toBe(0);
    expect(f.current("acme", "nova")).toBe("acme-nova-5-6");
  });

  it("a family that never moved is never taken back", async () => {
    const f = await follower();
    recent = { mine: { runs: 8, trouble: 8 }, others: { runs: 0, trouble: 0 } };
    expect(await f.watch()).toBe(0);
    expect(tried).toEqual([]);
  });
});
