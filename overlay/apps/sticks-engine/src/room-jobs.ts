// Work between two businesses of one owner (agent queue item 1004; Ray 2026-12-25: "We plan to have cortex as agency for
// digital marketing for our businesses"). Pulsar (core pulsar/business_jobs.py) holds the room, the brief and the work.
// This is the Sticks' part:
//
//   1. POST /internal/rooms/job {site, job, try, user, task}. The owner sent this business a brief, or asked for a change to
//      the work it handed in. The chief of staff that belongs to that person gets one run with that task, once for each job
//      and try: {status: "woken" | "later" | "nobody"}.
//   2. The chiefs of staff use business_job (patch 0098): to write a brief that the owner reads and sends, to hand work in,
//      and, on the owner's word, to read what came back. It publishes nothing and wakes nobody.
import type { GatewayCall } from "./plugin-tools.js";
import { ensureCalls, kindOf, lead, NAME, once, teamOf, type HandInReply, type QuestionAnswer, type RoomDeps } from "./rooms.js";
import { cleanOutgoing } from "./swear-filter.js";

export const BUSINESS_JOBS_PLUGIN = "business-jobs";
export const ROOM_JOB_PATH = "/internal/rooms/job";
export const BUSINESS_JOB_PATH = "/internal/rooms/business-job";

/** The brief, the last work and the change asked for, in full (pulsar.business_jobs' own limits). */
const MAX_TASK = 20_000;

export type RoomJob = { job: string; try: number; user: string; task: string };

/** Pulsar's job, checked; undefined when it is not one. Pure; tested. */
export function readJob(body: Record<string, unknown>): RoomJob | undefined {
  const { job, user, task } = body;
  const attempt = body.try;
  if (typeof job !== "string" || !NAME.test(job)) return undefined;
  if (typeof user !== "string" || !user.trim()) return undefined;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 100) return undefined;
  if (typeof task !== "string" || !task.trim() || task.length > MAX_TASK) return undefined;
  return { job, user: user.trim().toLowerCase(), try: attempt, task: task.trim() };
}

/** The chief of staff's whole task. Pure; tested. */
export function jobPrompt(j: RoomJob): string {
  return [
    j.task,
    "Do this job with your team: give each part to the Stick whose work it is, wait for what they make, and check it against the " +
      "brief before it goes back. Use only facts from the brief and make up none. If something you need is missing, hand in your " +
      "question instead of guessing.",
    "It is a draft: nobody posts, publishes, sends or pays for anything on this job. Pictures and files can't go along yet, so " +
      "say in the work which are ready and where the owner finds them.",
    `Then call business_job once with do "hand_in", job "${j.job}" and the whole work as text, because the other business sees only ` +
      "what you pass there. The owner reads it there and says yes or asks for a change; a change comes to you as a new task.",
    "End with one short line to the owner that the work went back, without repeating it.",
  ].join("\n\n");
}

/** Starts the chief of staff of that person in this business, once for each job and try. */
export async function askChief(deps: RoomDeps, org: string, j: RoomJob): Promise<QuestionAnswer> {
  const { query } = deps;
  await ensureCalls(query);
  const call = `job ${j.job} ${j.try}`;
  if (((await query(`SELECT bot_id FROM sticks_room_calls WHERE org_id = $1 AND call = $2`, [org, call])) as unknown[]).length) return { status: "woken" };
  for (const stick of await teamOf(query, org)) {
    if (kindOf(stick) !== "chief" || (await deps.personName(stick.id, stick.userId))?.trim().toLowerCase() !== j.user) continue;
    if (deps.held(org) || !(await deps.hasAccount(stick.id)) || !(await deps.duty(stick.id)).on_duty) return { status: "later" };
    await once(query, org, call, stick.id, () => deps.startStick(lead(stick), jobPrompt(j)));
    return { status: "woken" };
  }
  return { status: "nobody" };
}

// ---- the tool -----------------------------------------------------------------------------------------

export function businessJobsPluginDocument(engineUrl: string): unknown {
  const text = (description: string) => ({ type: "string", description });
  return {
    openapi: "3.0.3",
    info: { title: "Work between businesses of one owner", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: { [BUSINESS_JOB_PATH]: {
      post: {
        operationId: "business_job",
        summary: "Chief of staff only: write a brief for another business of the same owner, hand work in, or read what came back.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["do"],
                properties: {
                  do: { type: "string", enum: ["list", "read", "brief", "hand_in"] },
                  job: text("read and hand_in: the job's name"),
                  to: text("brief: the other business's name"),
                  title: text("brief: a few words that say what it is"),
                  text: text("brief and hand_in: the whole brief, or the whole work"),
                  needed: text("brief: the day it is needed by, YYYY-MM-DD"),
                },
              },
            },
          },
        },
        responses: { "200": { description: "Done" } },
      },
    } },
  };
}

type Row = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const no = (status: HandInReply["status"], error: string): HandInReply => ({ status, body: { error } });

export const NOT_THE_CHIEF = "Only the chief of staff Stick passes work between the owner's businesses. Give it to the chief of staff. Nothing was done.";
export const ONLY_WHEN_ASKED = "What came back is read when the owner asks you about it. Nothing was read.";

export type BusinessJobDeps = {
  isChief: (stick: string) => Promise<boolean>;
  gateway: (stick: string, requestedBy: string | undefined) => Promise<GatewayCall | undefined>;
};

/** business_job. Pulsar holds every rule on whose businesses these are; what it refuses is passed on in its own words. */
export async function businessJob(deps: BusinessJobDeps, stick: string, requestedBy: string | undefined, body: Row): Promise<HandInReply> {
  const what = str(body.do);
  const words = cleanOutgoing({ title: str(body.title), text: str(body.text) }, ["title", "text"]);
  const job = str(body.job);
  const who = (requestedBy ?? "").trim();
  let cmd: string;
  let payload: Row = {};
  if (what === "list" || what === "read") {
    if (what === "read" && !job) return no(400, "Which job? Pass its name from do \"list\".");
    if (!who) return no(403, ONLY_WHEN_ASKED);
    [cmd, payload] = ["api.rooms.read_jobs", job && what === "read" ? { job } : {}];
  } else if (what === "brief") {
    if (!str(body.to) || !words.title || !words.text) return no(400, "Pass the other business's name, a title and the whole brief. Nothing was written.");
    [cmd, payload] = ["api.rooms.write_brief", { to: str(body.to), title: words.title, text: words.text, ...(str(body.needed) ? { needed: str(body.needed) } : {}) }];
  } else if (what === "hand_in") {
    if (!job || !words.text) return no(400, "Pass the job from your task and the whole work. Nothing was handed in.");
    [cmd, payload] = ["api.rooms.hand_in_work", { job, text: words.text }];
  } else return no(400, 'Pass do as "list", "read", "brief" or "hand_in".');
  if (!(await deps.isChief(stick))) return no(403, NOT_THE_CHIEF);
  const call = await deps.gateway(stick, who || undefined);
  if (!call) return no(503, "This Stick has no Pulsar account yet. Nothing was done.");
  const got = (await call(cmd, payload).catch(() => undefined)) as Row | null | undefined;
  const said = got && typeof got === "object" ? got : {};
  if (what === "brief" && str(said.draft)) {
    return { status: 200, body: { written: true, note: "The owner reads it in the app, under Other businesses, and sends it from there. Tell them in one line that it waits. Nothing went over yet." } };
  }
  if (what === "hand_in" && str(said.job)) {
    return { status: 200, body: { handed_in: true, note: "The owner now reads it on the other business's side. You do nothing more for it until a change comes." } };
  }
  if ((what === "list" && Array.isArray(said.jobs)) || (what === "read" && Array.isArray(said.said))) return { status: 200, body: said };
  return no(400, str(said.message) || "The business's system did not answer. Try again in a minute.");
}
