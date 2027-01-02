// A Stick writes a story for the business's news site in fixed steps (agent queue items 1333 and 1313; Ray 2027-01-02, "Build
// it"). One long chat that finds, reads, writes and checks sends everything it read again at every step: about 125 credits a
// story. Here the cheapest model takes the facts out of each page, a better one writes once from the facts alone, the cheapest
// one checks it sentence by sentence and it is put right once: about 20. The words and the plain checks: story-words.ts.
//
// - write_story (patch 0169) only starts it and answers at once; the work goes on here, paid from the business's own credits.
// - Nothing of a story reaches the customer's GitHub before it may go up. Then it is one new file under content/posts, on a
//   branch of its own; the site's host tries it there, and only a site that builds gets it.
// - Who decides: the owner, on a card with the whole story. With "Checked stories go up by themselves" on (the site's page in
//   the app, off until the owner turns it on) a story goes up without the card when nothing was found wrong with it AND nobody
//   is criticized, no child is in it and it isn't about health, money or the law. Plain code holds that gate (mayGoUp).
// - A story can be taken off again at once, in the app.
import { randomUUID } from "node:crypto";

import { GithubError, type RepoDoor } from "./github-app.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { ensureTable } from "./pulsar-link.js";
import { STORIES_TABLE_SQL, STORY_SITES_TABLE_SQL } from "./stories-tables.js";
import {
  checkPrompt, type Draft, type Fact, factsPrompt, PAGE_CHARS, type Page, plainDoubts, readCheck, readDraft, readFacts, readSite, readStops, type SiteSettings, slugOf, type Stop, stopsPrompt, storyCard, storyFile, writePrompt,
} from "./story-words.js";
import type { Lead, PostedAsk } from "./tender-asks.js";

export const STORY_TOOL_NAMES = ["write_story", "list_stories"];
export const STORY_TASK = "A story waits for the owner's yes (posted without a model turn)";
export const PUT_UP = { id: "put_up", label: "Put it up" } as const;
export const LEAVE_IT = { id: "leave_it", label: "Leave it" } as const;
export const STORIES_LOOK_MS = 60_000;

const SETTINGS = "content/site.json";
const MOST_PAGES = 8;
/** Under way in one business at the same time. */
const MOST_AT_ONCE = 4;
/** Started in one business within a day: search engines turn away sites that make pages by the heap, and each one costs credits. */
const MOST_A_DAY = 12;
/** After so many in a day that came to nothing, the Stick talks to the owner before it tries again. */
const MOST_FAILED = 4;
const FEWEST_FACTS = 3;
/** Cut off by a restart: taken up again after this long, once. */
const STALE = "interval '10 minutes'";
/** A host that says nothing about the branch at all doesn't build branches: then the story goes on. */
const SILENT_MS = 10 * 60_000;
const BUILD_MS = 45 * 60_000;

type State = "writing" | "asked" | "building" | "live" | "down" | "dropped" | "failed";
type Row = {
  id: string; space_id: string; repo: string; bot_id: string; user_id: string; story: string; topic: string; pages: Array<{ url: string; title: string }>; facts: Fact[]; draft: Draft | null; doubts: string[]; stops: Stop[];
  state: State; why: string; tries: number; path: string | null; branch: string | null; sha: string | null; run_id: string | null; message_id: string | null; by_owner: boolean; created_at: Date | string; moved_at: Date | string; live_at: Date | string | null;
};
type SiteRow = { space_id: string; repo: string; name: string; address: string; live: boolean };

/** One question to a model, paid by the business as part of this story. Throws when its credits are used up. */
export type StoryAsk = (of: "reader" | "writer", prompt: string) => Promise<string>;
export type StoryDeps = {
  query: SqlQuery;
  /** GitHub for one repository of this Stick's business; undefined when the business gave no such repository. */
  door: (stick: string, repo: string) => Promise<RepoDoor | undefined>;
  /** A page as text, read as web_fetch reads one. */
  read: (url: string, who: Lead & { story: string }) => Promise<{ title: string; text: string }>;
  asks: (who: Lead & { story: string }) => { ask: StoryAsk; done: () => Promise<void> };
  /** "2027-01-31" where the business is. */
  today: (stick: string) => Promise<string>;
  isAdmin: (stick: string, userId: string) => Promise<boolean>;
  postAsk: (stick: Lead, text: string, detail: string, actions: Array<{ id: string; label: string }>, task: string) => Promise<PostedAsk | undefined>;
  postNote: (stick: Lead, text: string) => Promise<void>;
  closeAsk: (a: PostedAsk & { answer: string }) => Promise<void>;
  startStick: (stick: Lead, prompt: string, asked: boolean) => Promise<void>;
  log: (msg: string, error: unknown) => void;
};

/** Whether a story may go up without the owner's yes. */
export const mayGoUp = (live: boolean, doubts: readonly string[], stops: readonly string[] | undefined): boolean => live && doubts.length === 0 && stops !== undefined && stops.length === 0;

/** What the model is told when a story comes to nothing. */
class NoStory extends Error {}

const line = (v: unknown, most: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, most) : "");
const no = (error: string): Record<string, unknown> => ({ error: `${error} Nothing was written.` });
const NO_SITE = "That is not a news site that Sticks can write for: its files are on GitHub and it has a content/site.json with topics. For any other site, write the text in the chat.";

export class Stories {
  private readonly atWork = new Set<string>();
  constructor(private readonly d: StoryDeps) {}

  private async tables(): Promise<void> {
    await ensureTable(this.d.query, STORY_SITES_TABLE_SQL);
    await ensureTable(this.d.query, STORIES_TABLE_SQL);
  }
  private async rows(where: string, values: unknown[] = []): Promise<Row[]> {
    await this.tables();
    return (await this.d.query(`SELECT * FROM sticks_stories WHERE ${where}`, values)) as Row[];
  }
  /** Changes a story only while it stands in one of these states: undefined for whoever came second. */
  private async move(id: string, from: State[], set: string, values: unknown[] = []): Promise<Row | undefined> {
    const [row] = (await this.d.query(`UPDATE sticks_stories SET moved_at = now(), ${set} WHERE id = $1 AND state = ANY($2::text[]) RETURNING *`, [id, from, ...values])) as Row[];
    return row;
  }
  private async lead(stick: string, userId: string): Promise<Lead | undefined> {
    const [bot] = (await this.d.query(`SELECT id, "spaceId" FROM bots WHERE id = $1 AND "archivedAt" IS NULL`, [stick])) as Array<{ id: string; spaceId: string }>;
    return bot ? { id: bot.id, spaceId: bot.spaceId, userId } : undefined;
  }

  /** The site as it stands on GitHub now, kept so the app can show it. */
  private async site(lead: Lead, repo: string): Promise<{ door: RepoDoor; settings: SiteSettings; row: SiteRow } | undefined> {
    const door = await this.d.door(lead.id, repo);
    const file = door && (await door.file(SETTINGS));
    const settings = file ? readSite(file.text) : undefined;
    if (!door || !settings) return undefined;
    await this.tables();
    const [row] = (await this.d.query(
      `INSERT INTO sticks_story_sites (space_id, repo, name, address) VALUES ($1, $2, $3, $4)
       ON CONFLICT (space_id, repo) DO UPDATE SET name = EXCLUDED.name, address = EXCLUDED.address RETURNING *`,
      [lead.spaceId, door.repo, settings.name, settings.address],
    )) as SiteRow[];
    return { door, settings, row: row! };
  }

  /** A Stick just put a new site in place (code-jobs.ts): its page in the app can show the switch before the first story. */
  async started(stickId: string, repo: string, name: string): Promise<void> {
    await this.tables();
    await this.d.query(`INSERT INTO sticks_story_sites (space_id, repo, name) SELECT "spaceId", $2, $3 FROM bots WHERE id = $1 ON CONFLICT (space_id, repo) DO NOTHING`, [stickId, repo, name.slice(0, 80)]);
  }

  /** Whether this Stick's business has a site to write for: without one the tools are not offered. */
  async offered(stickId: string): Promise<boolean> {
    await this.tables();
    return ((await this.d.query(`SELECT 1 FROM sticks_story_sites s JOIN bots b ON b."spaceId" = s.space_id WHERE b.id = $1 LIMIT 1`, [stickId])) as unknown[]).length > 0;
  }

  // ---- the Stick's two tools ---------------------------------------------------------------------------------------

  /** write_story: a new one from pages, or one it wrote before with something changed. */
  async write(stickId: string, userId: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const lead = await this.lead(stickId, userId);
    if (!lead) return no("This Stick is not there any more.");
    const before = line(args.again, 64) ? (await this.rows("id = $1 AND space_id = $2", [line(args.again, 64), lead.spaceId]))[0] : undefined;
    if (line(args.again, 64) && (!before?.draft || !["asked", "dropped", "failed"].includes(before.state))) return no("There is no story of this business with that id that can still be changed. list_stories shows them.");
    const change = line(args.change, 600);
    if (before && !change) return no("Say in change what has to be different.");
    const story = before?.story ?? line(args.story, 600);
    if (!story) return no("Say in story what the story must find out.");
    const site = await this.site(lead, before?.repo ?? line(args.repo, 200));
    if (!site) return no(NO_SITE);
    const topics = Object.keys(site.settings.topics);
    const topic = before?.topic ?? line(args.topic, 60);
    if (!topics.includes(topic)) return no(`topic is one of: ${topics.join(", ")}.`);
    const given = Array.isArray(args.pages) ? [...new Set(args.pages.map((p) => line(p, 2000)))].filter((u) => /^https?:\/\/[^\s/]+/i.test(u)) : [];
    if (!before && (!given.length || given.length > MOST_PAGES)) return no(`pages holds one to ${MOST_PAGES} addresses of pages that you found with web_search.`);
    const [busy] = (await this.d.query(
      `SELECT count(*) FILTER (WHERE state IN ('writing', 'building'))::int AS now, count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day, count(*) FILTER (WHERE state = 'failed' AND moved_at > now() - interval '24 hours')::int AS failed FROM sticks_stories WHERE space_id = $1`,
      [lead.spaceId],
    )) as Array<{ now: number; day: number; failed: number }>;
    if ((busy?.now ?? 0) >= MOST_AT_ONCE) return no(`${MOST_AT_ONCE} stories are under way already. Wait until one is finished.`);
    if ((busy?.day ?? 0) >= MOST_A_DAY) return no(`${MOST_A_DAY} stories were started in the last 24 hours, the most in a day. Go on tomorrow.`);
    if ((busy?.failed ?? 0) >= MOST_FAILED) return no(`${MOST_FAILED} stories came to nothing today. Tell the owner what went wrong, and try again tomorrow.`);
    if (before?.state === "asked") await this.drop(before, "Written again");
    const id = randomUUID();
    await this.d.query(`INSERT INTO sticks_stories (id, space_id, repo, bot_id, user_id, story, topic, pages, facts, draft, doubts) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb)`, [
      id, lead.spaceId, site.door.repo, stickId, userId, story, topic,
      JSON.stringify(before ? before.pages : given.map((url) => ({ url, title: "" }))), JSON.stringify(before?.facts ?? []), before ? JSON.stringify(before.draft) : null, JSON.stringify(before ? [change] : []),
    ]);
    this.begin(id);
    return {
      writing: true,
      id,
      note: site.row.live
        ? "It is being written and checked now, by itself. When nothing is wrong with it, it goes up; otherwise a card asks the owner. Don't write it yourself, don't wait for it and don't say that it is on the site. list_stories shows how it stands."
        : "It is being written and checked now, by itself. Then a card shows the owner the whole story and asks whether it should go up. Don't write it yourself and don't wait for it. list_stories shows how it stands.",
    };
  }

  async list(stickId: string): Promise<Record<string, unknown>> {
    const lead = await this.lead(stickId, "");
    const rows = lead ? await this.rows("space_id = $1 ORDER BY created_at DESC LIMIT 40", [lead.spaceId]) : [];
    const sites = lead ? await this.sitesOf(lead.spaceId) : [];
    return {
      sites: sites.map((s) => ({ repo: s.repo, name: s.name, address: s.address || null, checked_stories_go_up_by_themselves: s.live })),
      stories: rows.map((r) => ({ id: r.id, title: r.draft?.title ?? r.story, topic: r.topic, state: r.state, day: new Date(r.live_at ?? r.created_at).toISOString().slice(0, 10), ...(r.why ? { why: r.why } : {}) })),
    };
  }

  // ---- writing -----------------------------------------------------------------------------------------------------

  private begin(id: string): void {
    if (this.atWork.has(id)) return;
    this.atWork.add(id);
    void this.work(id)
      .catch((error) => this.d.log("a story stopped halfway", error))
      .finally(() => this.atWork.delete(id));
  }

  private async work(id: string): Promise<void> {
    const [r] = await this.rows("id = $1 AND state = 'writing'", [id]);
    const lead = r && (await this.lead(r.bot_id, r.user_id));
    if (!r || !lead) return void (r && (await this.move(id, ["writing"], "state = 'failed', why = 'The Stick is gone.'")));
    const { ask, done } = this.d.asks({ ...lead, story: id });
    try {
      const site = await this.site(lead, r.repo);
      if (!site) throw new NoStory("The website could not be opened on GitHub.");
      const made = await this.make(r, lead, site.settings, ask);
      const set = "draft = $3::jsonb, facts = $4::jsonb, pages = $5::jsonb, doubts = $6::jsonb, stops = $7::text[]";
      const values = [JSON.stringify(made.draft), JSON.stringify(made.facts), JSON.stringify(made.pages), JSON.stringify(made.doubts), made.stops ?? []];
      // Looked up now: the owner may have turned the switch off while it was being written.
      if (mayGoUp((await this.siteRow(r))?.live === true, made.doubts, made.stops)) {
        const up = await this.move(id, ["writing"], `state = 'building', ${set}`, values);
        if (up) await this.putOnBranch(up, lead);
        return;
      }
      const asked = await this.move(id, ["writing"], `state = 'asked', ${set}`, values);
      if (asked) await this.askOwner(asked, lead, site.settings.name);
    } catch (error) {
      if (!(error instanceof NoStory)) this.d.log("a story was not written", error);
      const now = await this.rows("id = $1", [id]);
      if (now[0]) await this.fail(now[0], lead, error instanceof NoStory || (error as { sticksTerminal?: boolean })?.sticksTerminal || (error as Error)?.name === "CreditsRefused" ? (error as Error).message : "The model or the website didn't answer.");
    } finally {
      await done().catch((error) => this.d.log("a story's credits were not settled", error));
    }
  }

  /** The card with the whole story, for one that stands as asked. */
  private async askOwner(r: Row, lead: Lead, site: string): Promise<void> {
    const card = storyCard(r.draft!, site, { doubts: r.doubts, stops: r.stops });
    const posted = await this.d.postAsk(lead, card.text, card.detail, [{ ...PUT_UP }, { ...LEAVE_IT }], STORY_TASK);
    if (posted) await this.move(r.id, ["asked"], "run_id = $3, message_id = $4", [posted.runId, posted.messageId]);
    else await this.fail(r, lead, "Its card could not be shown.");
  }

  private async make(r: Row, lead: Lead, site: SiteSettings, ask: StoryAsk): Promise<{ draft: Draft; facts: Fact[]; pages: Row["pages"]; doubts: string[]; stops: Stop[] | undefined }> {
    let facts = r.facts;
    let pages = r.pages;
    if (!facts.length) {
      const read = await Promise.all(
        pages.map(async ({ url }): Promise<{ page: Page; facts: Fact[] } | undefined> => {
          const got = await this.d.read(url, { ...lead, story: r.id }).catch(() => undefined);
          if (!got?.text.trim()) return undefined;
          const page = { url, title: got.title, text: got.text.slice(0, PAGE_CHARS) };
          return { page, facts: readFacts(await ask("reader", factsPrompt(r.story, page)), page) };
        }),
      );
      const good = read.filter((x) => x !== undefined && x.facts.length > 0) as Array<{ page: Page; facts: Fact[] }>;
      facts = good.flatMap((x) => x.facts);
      pages = good.map((x) => ({ url: x.page.url, title: x.page.title }));
      if (facts.length < FEWEST_FACTS) throw new NoStory(`Too little stands on ${read.some(Boolean) ? "these pages" : "these pages, or they don't open"} to write this story from.`);
    }
    const look = async (draft: Draft) => [...plainDoubts(draft, facts), ...readCheck(await ask("reader", checkPrompt(draft, facts)))];
    const change = r.draft ? r.doubts[0] : undefined;
    let draft = readDraft(await ask("writer", writePrompt(site, r.story, facts, r.draft && change ? { draft: r.draft, wrong: change } : undefined)));
    if (!draft) throw new NoStory("What was written was no story.");
    let doubts = await look(draft);
    if (doubts.length) {
      const mended = readDraft(await ask("writer", writePrompt(site, r.story, facts, { draft, wrong: doubts.join("\n") })));
      if (mended) {
        draft = mended;
        doubts = await look(draft);
      }
    }
    const stops = readStops(await ask("reader", stopsPrompt(draft)));
    return { draft, facts, pages, doubts: stops ? doubts : [...doubts, "Nobody could say whether it is about somebody's health, money or good name."], stops };
  }

  private async fail(r: Row, lead: Lead, why: string): Promise<void> {
    const failed = await this.move(r.id, ["writing", "asked", "building"], "state = 'failed', why = $3", [why.slice(0, 400)]);
    if (!failed) return;
    const title = r.draft?.title ?? r.story;
    await this.d
      .startStick(lead, `[Automated message from Sticks, not from the person] The story "${title}" is not on the site. ${why} Look whether you can solve it yourself: other pages, or another story. Don't start the same one a third time. If only the owner can solve it, tell them in one or two short sentences.`, false)
      .catch((error) => this.d.log("a Stick was not told of its story", error));
  }

  // ---- putting it up -----------------------------------------------------------------------------------------------

  /** One new file on a branch of its own. The site's host tries the branch, and lookAtBuilds goes on from there. */
  private async putOnBranch(r: Row, lead: Lead): Promise<void> {
    const door = await this.d.door(r.bot_id, r.repo);
    const draft = r.draft!;
    try {
      if (!door) throw new NoStory("The website could not be opened on GitHub.");
      let slug = slugOf(draft.title);
      if (await door.file(`content/posts/${slug}.md`)) slug = `${slug}-${r.id.slice(0, 4)}`;
      const path = `content/posts/${slug}.md`;
      const branch = `stick/story-${r.id.slice(0, 8)}`;
      await door.branch(branch);
      const sha = await door.put(path, storyFile(draft, { day: await this.d.today(r.bot_id), topic: r.topic }, r.pages), `New story: ${draft.title}`, branch);
      await this.move(r.id, ["building"], "path = $3, branch = $4, sha = $5", [path, branch, sha]);
    } catch (error) {
      this.d.log("a story was not put on its branch", error);
      await this.fail(r, lead, error instanceof NoStory || error instanceof GithubError ? error.message : "GitHub didn't answer.");
    }
  }

  /** Each minute: stories that the host tried go up or come back, and one that a restart cut off is taken up again. */
  async look(now: Date = new Date()): Promise<void> {
    for (const r of await this.rows(`state = 'writing' AND moved_at < now() - ${STALE}`)) {
      if (this.atWork.has(r.id)) continue;
      const lead = await this.lead(r.bot_id, r.user_id);
      if (!lead || r.tries >= 2) {
        if (lead) await this.fail(r, lead, "It was cut off twice.");
        else await this.move(r.id, ["writing"], "state = 'failed', why = 'The Stick is gone.'");
      } else if (await this.move(r.id, ["writing"], "tries = tries + 1")) this.begin(r.id);
    }
    for (const r of await this.rows(`state = 'building' AND (branch IS NOT NULL OR moved_at < now() - ${STALE})`)) await this.lookAtBuild(r, now).catch((error) => this.d.log("a story's build was not looked at", error));
  }

  private async lookAtBuild(r: Row, now: Date): Promise<void> {
    const lead = await this.lead(r.bot_id, r.user_id);
    const door = lead && (await this.d.door(r.bot_id, r.repo));
    const waited = now.getTime() - new Date(r.moved_at).getTime();
    if (!lead || !door || !r.branch || !r.sha) {
      if (lead) await this.fail(r, lead, "The website could not be opened on GitHub.");
      return;
    }
    const states = await door.states(r.sha);
    const bad = states.find((s) => s.state === "failed");
    if (bad) {
      await this.fail(r, lead, `The website could not be built with it: ${bad.name}${bad.said ? `, "${bad.said.slice(0, 200)}"` : ""}.`);
      return door.forget(r.branch);
    }
    if (states.some((s) => s.state === "waits") || (!states.length && waited < SILENT_MS)) {
      if (waited > BUILD_MS) await this.fail(r, lead, "The website's host never said whether it could be built.");
      return;
    }
    // The owner turned the switch off while the host tried it: then it asks after all.
    const site = r.by_owner ? undefined : await this.siteRow(r);
    if (!r.by_owner && !site?.live) {
      const asked = await this.move(r.id, ["building"], "state = 'asked', branch = NULL, sha = NULL, path = NULL");
      if (!asked) return;
      await door.forget(r.branch).catch(() => undefined);
      return this.askOwner(asked, lead, site?.name ?? "the site");
    }
    // The claim comes first: two looks at once put it up once.
    const up = await this.move(r.id, ["building"], "state = 'live', live_at = now()");
    if (!up) return;
    try {
      await door.merge(r.branch, `New story: ${r.draft!.title}`);
    } catch (error) {
      await this.move(r.id, ["live"], "state = 'building', live_at = NULL");
      return this.fail(r, lead, error instanceof GithubError ? error.message : "GitHub didn't answer.");
    }
    await door.forget(r.branch).catch(() => undefined);
    if (r.by_owner) await this.d.postNote(lead, `"${r.draft!.title}" is on the site.${await this.at(r)}`);
  }

  private async at(r: Row): Promise<string> {
    const url = this.urlOf(r, await this.siteRow(r));
    return url ? ` ${url}` : "";
  }
  private urlOf(r: Row, site: SiteRow | undefined): string {
    return site?.address && r.path ? `${site.address}/posts/${r.path.replace(/^content\/posts\/|\.md$/g, "")}` : "";
  }

  // ---- what people press -------------------------------------------------------------------------------------------

  private async drop(r: Row, answer: string): Promise<boolean> {
    const gone = await this.move(r.id, ["asked"], "state = 'dropped'");
    if (gone && r.run_id && r.message_id) await this.d.closeAsk({ runId: r.run_id, messageId: r.message_id, answer });
    return Boolean(gone);
  }

  /** The ask-answer hook: true when the answer was for a story's card. */
  async answer(input: { spaceId: string; runId: string; messageId: string; answeredByUserId: string; answer: string }): Promise<boolean> {
    const [r] = await this.rows("run_id = $1 AND message_id = $2", [input.runId, input.messageId]);
    if (!r) return false;
    if (r.space_id !== input.spaceId || r.state !== "asked") return true;
    const lead = await this.lead(r.bot_id, input.answeredByUserId);
    if (!lead) return true;
    if (!(await this.d.isAdmin(r.bot_id, input.answeredByUserId))) {
      await this.d.postNote(lead, "Only the business's owner or an admin decides what goes up on the site.");
      return true;
    }
    const answer = input.answer.trim();
    if (answer === PUT_UP.id) {
      const up = await this.move(r.id, ["asked"], "state = 'building', by_owner = true, user_id = $3", [input.answeredByUserId]);
      if (!up) return true;
      await this.d.closeAsk({ runId: input.runId, messageId: input.messageId, answer: PUT_UP.id });
      await this.putOnBranch(up, lead);
      return true;
    }
    if (!(await this.drop(r, answer === LEAVE_IT.id ? LEAVE_IT.id : answer.slice(0, 300))) || answer === LEAVE_IT.id) return true;
    // They typed what should be different.
    await this.d.startStick(lead, `The person read your story "${r.draft!.title}" and wants something changed before it goes up: ${answer.slice(0, 600)}\nCall write_story with again "${r.id}" and, in change, what has to be different. Say in one short sentence that you are on it.`, true);
    return true;
  }

  // ---- the site's page in the app ----------------------------------------------------------------------------------

  private async sitesOf(spaceId: string): Promise<SiteRow[]> {
    await this.tables();
    return (await this.d.query(`SELECT space_id, repo, name, address, live FROM sticks_story_sites WHERE space_id = $1 ORDER BY created_at, repo`, [spaceId])) as SiteRow[];
  }

  private async siteRow(r: Pick<Row, "space_id" | "repo">): Promise<SiteRow | undefined> {
    return (await this.sitesOf(r.space_id)).find((s) => s.repo === r.repo);
  }

  async view(spaceId: string): Promise<Record<string, unknown>> {
    const sites = await this.sitesOf(spaceId);
    const rows = await this.rows("space_id = $1 AND state IN ('live', 'down') ORDER BY live_at DESC NULLS LAST LIMIT 200", [spaceId]);
    const months = (await this.d.query(`SELECT repo, count(*)::int AS n FROM sticks_stories WHERE space_id = $1 AND state = 'live' AND live_at >= date_trunc('month', now()) GROUP BY repo`, [spaceId])) as Array<{ repo: string; n: number }>;
    return {
      sites: sites.map((s) => ({
        repo: s.repo, name: s.name, address: s.address, live: s.live, this_month: months.find((m) => m.repo === s.repo)?.n ?? 0,
        stories: rows.filter((r) => r.repo === s.repo && r.state === "live").slice(0, 10).map((r) => ({ id: r.id, title: r.draft?.title ?? r.story, day: new Date(r.live_at!).toISOString(), url: this.urlOf(r, s) })),
      })),
    };
  }

  /** The switch. The caller has made sure that the owner asks. */
  async setLive(spaceId: string, repo: unknown, live: unknown, by: string): Promise<boolean> {
    if (typeof repo !== "string" || typeof live !== "boolean") return false;
    await this.tables();
    return ((await this.d.query(`UPDATE sticks_story_sites SET live = $3, live_by = $4, live_at = now() WHERE space_id = $1 AND repo = $2 RETURNING 1`, [spaceId, repo, live, by])) as unknown[]).length > 0;
  }

  /** Takes a story off the site at once. */
  async takeDown(spaceId: string, id: string): Promise<"done" | "gone" | "failed"> {
    const [r] = await this.rows("id = $1 AND space_id = $2 AND state = 'live'", [id, spaceId]);
    if (!r?.path) return "gone";
    try {
      // The Stick that wrote it may be gone: any of the business's Sticks reaches the same GitHub.
      const [stick] = (await this.d.query(`SELECT id FROM bots WHERE "spaceId" = $1 ORDER BY id = $2 DESC, "archivedAt" IS NULL DESC LIMIT 1`, [spaceId, r.bot_id])) as Array<{ id: string }>;
      const door = stick && (await this.d.door(stick.id, r.repo));
      if (!door) return "failed";
      const file = await door.file(r.path);
      if (file) await door.remove(r.path, file.sha, `Take down: ${r.draft?.title ?? r.path}`);
      await this.move(id, ["live"], "state = 'down'");
      return "done";
    } catch (error) {
      this.d.log("a story was not taken down", error);
      return "failed";
    }
  }
}
