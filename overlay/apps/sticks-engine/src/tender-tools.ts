// What the engine answers itself of the tender tools: tenders_read, tenders_checklist and tenders_pack. Pulsar says at each
// call whether this business accepted the tender, which files the buyer published, what the business's records hold, and
// whether the person who asks runs the business; the engine opens the files and makes the pack.
import { ANSWER_WITHIN_MS, readTender, type Job, type ListedFile, type Reader } from "./tender-files.js";
import { FACT_FIELDS, FIELD_WORDS, plain, type FactField } from "./tender-forms.js";
import { PERSON_FIELDS, REFERENCE_FIELDS, toldRows } from "./tender-marks.js";
import { CHECK_KINDS, checkedItems, joinFacts, makePack, PackError, saidFacts, toldIn, type HeldPaper, type PackAnswer, type PackStore } from "./tender-pack.js";

export type TenderCall = { stick: string; org: string; job: Job; requestedBy?: string };
export type TenderToolDeps = {
  reader: Reader;
  store: PackStore;
  /** One call to Pulsar as this Stick, for the person who asked. Answers Pulsar's message, or its refusal. */
  pulsar: (call: TenderCall, cmd: string, payload: Record<string, unknown>) => Promise<unknown>;
  /** The messages that the person who asks wrote to this Stick (tender-said.ts). */
  heard: (call: TenderCall) => Promise<string[]>;
  /** Puts a file on the Stick's own computer. */
  put: (stick: string, path: string, bytes: Uint8Array) => Promise<void>;
  today: () => string;
};
export type ToolAnswer = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

const no = (error: string, status: 400 | 403 | 503 = 400): ToolAnswer => ({ status, body: { error } });
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const yes = (v: unknown) => v === true || v === "true" || v === "1";
const whole = (v: unknown): number | undefined => {
  const n = Number(v);
  return v !== undefined && v !== null && v !== "" && Number.isInteger(n) && n > 0 ? n : undefined;
};

export function tenderTools(deps: TenderToolDeps) {
  /** Packs under way or just made, by business, tender and what was asked: a second call gets the one that is being made. */
  const making = new Map<string, Promise<PackAnswer>>();
  /** Tenders of which a Stick was told that they want ink. "typed" counts after that alone: no owner can have said it before. */
  const toldInk = new Set<string>();

  const accepted = async (call: TenderCall, args: Record<string, unknown>) => {
    const slug = typeof args.slug === "string" ? args.slug.trim() : "";
    if (!/^[\w.:/-]{1,200}$/.test(slug)) return { refusal: no("slug is the source in the accepted brief") };
    const kind = args.kind === "grant" ? "grant" : "tender";
    const got = obj(await deps.pulsar(call, "api.sticks.tenders.files", { slug, kind }));
    if (!Array.isArray(got.files)) return { refusal: no(typeof got.message === "string" && got.message ? got.message : "Pulsar did not name the files of this tender. Try again in a minute.") };
    const files = (got.files as Record<string, unknown>[]).flatMap((f): ListedFile[] => (typeof f?.url === "string" && /^https:\/\//.test(f.url) ? [{ url: f.url, title: String(f.title ?? "") }] : []));
    return { slug, kind, facts: obj(got.facts), files };
  };

  return {
    async read(call: TenderCall, args: Record<string, unknown>): Promise<ToolAnswer> {
      const t = await accepted(call, args);
      if (t.refusal) return t.refusal;
      const find = typeof args.find === "string" ? args.find.trim().slice(0, 120) : "";
      const file = args.file === undefined ? "" : String(args.file).trim();
      const answer = await readTender(deps.reader, call, { facts: t.facts, files: t.files }, { ...(find ? { find } : {}), ...(file ? { file } : {}), page: whole(args.page), start: whole(args.start), picture: yes(args.picture) });
      if (typeof answer.error === "string") return no(answer.error);
      // At the first look only: who wins at this buyer, and how this business's own bids ended. An older Pulsar doesn't know it.
      const market = file || find || t.kind !== "tender" ? {} : obj(await deps.pulsar(call, "api.sticks.tenders.market", { slug: t.slug }).catch(() => undefined));
      const own = obj(market.own);
      return {
        status: 200,
        body: {
          ...answer,
          ...(market.known === true ? { who_wins_there: { buyer: market.buyer, says: market.says, awards_read: market.read, ...(market.top ? { won_most: market.top } : {}), up_to: market.to, note: market.note } } : {}),
          ...(Number(own.won) + Number(own.lost) > 0 ? { own_bids: { won: own.won, lost: own.lost } } : {}),
        },
      };
    },

    async checklist(call: TenderCall, args: Record<string, unknown>): Promise<ToolAnswer> {
      const t = await accepted(call, args);
      if (t.refusal) return t.refusal;
      const { docs, opening } = await deps.reader.open(call.stick, call.job, t.files);
      try {
        const { kept, refused, forms: byItself } = checkedItems(args.items, docs);
        const all = await deps.store.keep(call.org, t.kind, t.slug, kept, yes(args.start_again));
        const forms = docs.flatMap((d) => d.forms.map((f) => ({ form: f.form, what: f.what, file: d.id, ...(d.pages ? { page: f.pages[0] } : {}) })));
        // What the forms can take from the record, so that nobody asks the owner for it. A clerk hears nothing of it.
        const business = forms.length ? obj(await deps.pulsar(call, "api.sticks.tenders.business", {}).catch(() => undefined)) : {};
        const known = business.facts ? joinFacts(obj(business.facts), await deps.store.facts(call.org)).facts : undefined;
        const about = (kind: string) => all.some((i) => i.kind === kind);
        const not = (["closing", "hand_in", "briefing"] as const).filter((k) => !about(k));
        return {
          status: 200,
          body: {
            kept: kept.length,
            ...(all.length ? {} : { empty: "Nothing was kept, so there is no checklist and no pack can be made yet. Put the lines right as not_kept says and call tenders_checklist again now." }),
            on_the_list: all.map((i) => ({ need: i.need, kind: i.kind, must: i.must, file: i.file, ...(i.page ? { page: i.page } : {}) })),
            ...(refused.length ? { not_kept: refused } : {}),
            ...(byItself.length ? { no_line_needed: byItself } : {}),
            ...(forms.length ? { forms_in_the_files: forms.slice(0, 30), forms_note: "The pack takes these in by itself." } : {}),
            ...(known ? { already_known: FACT_FIELDS.filter((f) => known[f]).map((f) => FIELD_WORDS[f]), already_known_note: "These are in the business's record, and the pack writes them on the forms. Never ask the owner for them." } : {}),
            ...(about("score") ? {} : { points: "If the documents give points for things like experience, staff or method, add each as kind score with its points, and the lowest score they accept as kind minimum. If they don't, go on." }),
            ...(not.length ? { look_once_more: `Nothing on the list says anything about: ${not.join(", ").replace("hand_in", "how to hand in")}. If the documents do, add it; if they don't, tell the owner so.` } : {}),
            ...(opening.length ? { still_opening: opening } : {}),
            next: "When the list holds what the documents ask for: call tenders_plan once if you haven't, then tenders_pack, before you write to the owner. The pack takes the business's facts from its records and says what is left to ask.",
          },
        };
      } catch (error) {
        if (error instanceof PackError) return no(`${error.message}. Nothing was kept.`);
        throw error;
      }
    },

    async pack(call: TenderCall, args: Record<string, unknown>): Promise<ToolAnswer> {
      const t = await accepted(call, args);
      if (t.refusal) return t.refusal;
      try {
        // Pulsar answers this only for who runs the business, or their Stick: nothing is kept before that.
        const business = obj(await deps.pulsar(call, "api.sticks.tenders.business", {}));
        if (!business.facts) return no(typeof business.message === "string" && business.message ? business.message : "The business's own details could not be read. Try again in a minute. Nothing was made.");
        // A fact that nobody wrote is left out before anything else is done with it: a model can make one up.
        const given = obj(args.facts);
        const rows = args.references !== undefined || args.people !== undefined;
        const told = rows || Object.keys(given).some((k) => given[k]) ? await deps.heard(call) : [];
        const record = obj(business.facts);
        const notTold: string[] = [];
        for (const key of Object.keys(given)) {
          const value = given[key];
          if (!(FACT_FIELDS as readonly string[]).includes(key) || typeof value !== "string" || !value.trim() || toldIn(key as FactField, value, told)) continue;
          if (plain(String(record[key] ?? "")) !== plain(value)) notTold.push(FIELD_WORDS[key as FactField]);
          delete given[key];
        }
        const said = saidFacts(given);
        const owner = Object.keys(said).length ? await deps.store.say(call.org, said) : await deps.store.facts(call.org);
        // Earlier jobs and people count under the same rule: only what the owner wrote.
        const jobs = toldRows(args.references, REFERENCE_FIELDS, told);
        const team = toldRows(args.people, PERSON_FIELDS, told);
        notTold.push(...(jobs?.dropped ?? []), ...(team?.dropped ?? []));
        const work = jobs?.rows.length || team?.rows.length ? await deps.store.sayWork(call.org, { ...(jobs?.rows.length ? { references: jobs.rows } : {}), ...(team?.rows.length ? { people: team.rows } : {}) }) : await deps.store.work(call.org);
        const checklist = await deps.store.checklist(call.org, t.kind, t.slug);
        if (!checklist.length) return no("There is no checklist yet: read the documents with tenders_read and hand it in with tenders_checklist first. Nothing was made.");
        const { docs, opening } = await deps.reader.open(call.stick, call.job, t.files, ANSWER_WITHIN_MS / 2);
        if (opening.length) return { status: 200, body: { making: true, note: "Some of the buyer's files are still being opened. Call tenders_pack again in a moment, with the same words." } };
        const facts = joinFacts(record, owner);
        const held = Object.entries(obj(business.papers)).map(([key, v]): HeldPaper => {
          const p = obj(v);
          const text = (x: unknown) => (typeof x === "string" && x ? x : undefined);
          return { key, label: text(p.label) ?? key, held: p.held === true, file: text(p.file), expires: text(p.expires), expired: p.expired === true, note: text(p.note) };
        });
        const paper = async (key: string) => {
          const got = obj(await deps.pulsar(call, "api.sticks.tenders.paper", { key, slug: t.slug, kind: t.kind }));
          return typeof got.content === "string" && got.content ? { name: String(got.name ?? key), data: new Uint8Array(Buffer.from(got.content, "base64")) } : undefined;
        };
        const tender = `${call.org}/${t.kind}/${t.slug}`;
        const typed = yes(args.typed) && toldInk.has(tender);
        const today = deps.today();
        const key = JSON.stringify([call.org, call.stick, call.requestedBy ?? "", t.kind, t.slug, typed, today, facts.facts, work, checklist, held, docs.map((d) => [d.id, d.problem ?? ""])]);
        let pack = making.get(key);
        if (!pack) {
          pack = makePack(deps.reader, call, { tender: t.facts, docs, checklist, facts, papers: held, paper, typed, work, today });
          making.set(key, pack);
          const forget = () => setTimeout(() => making.delete(key), 5 * 60_000).unref();
          pack.then(forget, () => making.delete(key));
        }
        let timer: NodeJS.Timeout | undefined;
        const made = await Promise.race([pack, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ANSWER_WITHIN_MS / 2)))]);
        clearTimeout(timer);
        if (!made) return { status: 200, body: { making: true, note: "The pack is being made. Call tenders_pack again in a moment, with the same words." } };
        if (made.said.by_hand) toldInk.add(tender);
        for (const f of made.files) await deps.put(call.stick, f.name, f.bytes);
        await deps.store.leaveOpen(call.org, t.kind, t.slug, made.said.still_open as string[]);
        return {
          status: 200,
          body: {
            files: made.files.map((f) => f.name),
            do_now: "Call attach_file for each of these files: the owner sees nothing of them before that.",
            ...(notTold.length ? { not_used: notTold, not_used_note: "The owner didn't write these in this chat, so what you gave was not used. What the record holds stands on the forms; ask the owner for only what is in left_open." } : {}),
            ...made.said,
            next: "After attach_file, tell the owner in a few lines what is missing, what they do themselves (sign, date, prices, declarations) and each line of tell_the_owner. It is not handed in: never say it is.",
          },
        };
      } catch (error) {
        if (error instanceof PackError) return no(`${error.message} Nothing was made.`);
        throw error;
      }
    },
  };
}

export { CHECK_KINDS };
