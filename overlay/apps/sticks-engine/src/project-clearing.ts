// A person tells a Stick to put projects away, to bring them back or to delete them (Ray 2027-01-01: "I told a stick to
// delete or archive project and it couldn't do it. I had to manually do it"). Until then a Stick had no tool for it: the
// Pulsar tools read, make and change records, and only the chief of staff's own cards about a project whose date has passed
// (project-offers.ts) could delete one.
//   - archive_project puts projects away, or brings them back. The person's word is enough: nothing is lost by it.
//   - delete_project asks the person on a card each time, in every approval mode and never as a rule (patch 0157). The card
//     names each project and what goes with it (ask-words.ts).
//   - Both need the person who asked. A run that nobody asked for, or that the engine itself gave a Stick, is offered
//     neither (mailbox-check.ts NEW_WORK_TOOLS).
//   - Pulsar looks for itself whether that person may change projects in this business, and keeps a project that an
//     invoice, a payment or a time sheet names: that one can only be archived (productivity projects, /projects/asked).

export const PROJECT_CLEARING_PLUGIN = "project-clearing";
export const ARCHIVE_PROJECT_TOOL = "archive_project";
export const DELETE_PROJECT_TOOL = "delete_project";
export const ARCHIVE_PROJECT_PATH = "/internal/projects/archive";
export const DELETE_PROJECT_PATH = "/internal/projects/delete";
/** Pulsar takes no more in one go (ASKED_AT_ONCE). */
export const PROJECTS_AT_ONCE = 10;

const NOTHING = "Nothing was changed.";
export const NO_WORD = `Projects are archived or deleted only when a person of the business tells you to, in your own chat. ${NOTHING}`;

const projects = {
  type: "array",
  items: { type: "string" },
  minItems: 1,
  maxItems: PROJECTS_AT_ONCE,
  description: "Each project's title or number, as the person or the record has it",
};

export function projectClearingPluginDocument(engineUrl: string): unknown {
  const post = (operationId: string, summary: string, properties: Record<string, unknown>) => ({
    post: {
      operationId,
      summary,
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["projects"], properties } } } },
      responses: { "200": { description: "What became of each project" } },
    },
  });
  return {
    openapi: "3.0.3",
    info: { title: "Put projects away", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [ARCHIVE_PROJECT_PATH]: post(ARCHIVE_PROJECT_TOOL, "Put projects away on a person's word, or bring them back", {
        projects,
        bring_back: { type: "boolean", description: "true: bring archived projects back" },
      }),
      [DELETE_PROJECT_PATH]: post(DELETE_PROJECT_TOOL, "Delete projects for good on a person's word, after their yes on a card", { projects }),
    },
  };
}

export type Cleared = { name: string; title: string; archived: boolean; tasks: number; files: number; in_books: number; done?: string };
export type ClearingAnswer = { ok: boolean; reason?: string; projects: Cleared[]; not_found: string[]; more_than_one: string[] };
export type ClearingAction = "archive" | "bring_back" | "delete";
export type ClearingDeps = {
  /** One call to the engine's side door of this Stick's business. Undefined: its Pulsar isn't known. */
  pulsar: (stick: string, body: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
};
export type ClearingReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const count = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : 0);
const texts = (v: unknown) => (Array.isArray(v) ? v.map(text).filter(Boolean) : []);

/** What the call names, or undefined when it names none, too many or something that isn't a name. */
export function namedProjects(v: unknown): string[] | undefined {
  const all = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  if (!all.length || all.length > PROJECTS_AT_ONCE || !all.every((x) => text(x) && text(x).length <= 200)) return undefined;
  return [...new Set(all.map(text))];
}

/** Pulsar's answer, checked. */
export function readClearing(answer: Record<string, unknown> | undefined): ClearingAnswer | undefined {
  if (!answer) return undefined;
  const rows = Array.isArray(answer.projects) ? (answer.projects as Array<Record<string, unknown>>) : [];
  return {
    ok: answer.ok === true,
    ...(text(answer.reason) ? { reason: text(answer.reason) } : {}),
    projects: rows.flatMap((r) => (text(r?.name) ? [{ name: text(r.name), title: text(r.title) || text(r.name), archived: r.archived === true, tasks: count(r.tasks), files: count(r.files), in_books: count(r.in_books), ...(text(r.done) ? { done: text(r.done) } : {}) }] : [])),
    not_found: texts(answer.not_found),
    more_than_one: texts(answer.more_than_one),
  };
}

const REFUSED: Record<string, string> = {
  not_allowed: `The person who asked may not archive or delete projects here. Somebody who runs the business can. ${NOTHING}`,
  read_only: `Nothing can be changed while the business's plan is stopped. ${NOTHING}`,
  not_set_up: `This business has no projects yet. ${NOTHING}`,
};

const quoted = (names: string[]) => names.map((n) => `"${n}"`).join(", ");
/** Names that fit no project or more than one, in words for the Stick and for the card. "" when each fits one. */
export const unfound = (a: Pick<ClearingAnswer, "not_found" | "more_than_one">): string =>
  [
    a.not_found.length ? `I found no project called ${quoted(a.not_found)}` : "",
    a.more_than_one.length ? `more than one project is called ${quoted(a.more_than_one)}` : "",
  ].filter(Boolean).join(", and ");

/** One archive_project or delete_project call from a Stick's run. Pure apart from deps; tested. */
export async function clearProjects(deps: ClearingDeps, stick: string, requestedBy: string | undefined, tool: string, body: Record<string, unknown>): Promise<ClearingReply> {
  const who = (requestedBy ?? "").trim();
  if (!who) return { status: 403, body: { error: NO_WORD } };
  const names = namedProjects(body.projects);
  if (!names) return { status: 400, body: { error: `Name them in "projects", a list of titles or numbers, ${PROJECTS_AT_ONCE} at most in one go. ${NOTHING}` } };
  const action: ClearingAction = tool === DELETE_PROJECT_TOOL ? "delete" : body.bring_back === true ? "bring_back" : "archive";
  const a = readClearing(await deps.pulsar(stick, { projects: names, action, asked_by: who }).catch(() => undefined));
  if (!a) return { status: 503, body: { error: `The projects could not be reached just now. ${NOTHING} Try again in a while.` } };
  if (!a.ok) return { status: a.reason === "not_allowed" ? 403 : 400, body: { error: REFUSED[a.reason ?? ""] ?? `The projects could not be changed just now. ${NOTHING}` } };
  const wrong = unfound(a);
  if (wrong) return { status: 400, body: { error: `${wrong}. ${NOTHING} Ask the person which project they mean; its number is never taken for another one.` } };
  const titles = (done: string) => a.projects.filter((p) => p.done === done).map((p) => p.title);
  const kept = titles("in_books");
  return {
    status: 200,
    body: {
      ...Object.fromEntries((["archived", "back", "deleted"] as const).flatMap((done) => (titles(done).length ? [[done, titles(done)]] : []))),
      ...(kept.length ? { not_deleted: kept, why: "An invoice, a payment or a time sheet names it, so it stays. archive_project can put it away." } : {}),
    },
  };
}

/** What a card about a delete has to say: read only, as the person who asked. */
export async function lookAtProjects(deps: ClearingDeps, stick: string, requestedBy: string | undefined, wanted: unknown): Promise<ClearingAnswer | undefined> {
  const names = namedProjects(wanted);
  const who = (requestedBy ?? "").trim();
  if (!names || !who) return undefined;
  const a = readClearing(await deps.pulsar(stick, { projects: names, action: "delete", asked_by: who, look: 1 }));
  return a?.ok ? a : undefined;
}
