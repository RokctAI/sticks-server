// A business that ran on another system brings its lists over (agent queue item 1082; Ray 2026-12-26: "you need to ask if it was
// running somewhere and if it wants to bring those data here"). The work and the rules are Pulsar's (core pulsar/bring_over.py,
// api.bring_over.*); this is the Sticks' part of it:
//   - The chief of staff asks once, beside the working hours. The question goes away for good with the answer, and with a file
//     that somebody handed in on their own.
//   - bring_lists_over (patch 0145) saves that answer, and hands in a file that a person gave the Stick. The engine reads the file
//     on the Stick's computer and passes it on whole; the Stick hears how many lines there are, never what they say. So what
//     stands in a customer list can't talk to a Stick.
//   - Nothing is added by a Stick. The person looks the list over in the app or on usesticks.com and says yes there.
// A server that doesn't know the calls has nothing to ask.
import type { GatewayCall } from "./plugin-tools.js";

export const BRING_OVER_PLUGIN = "bring-over";
export const BRING_OVER_PATH = "/internal/bring-over";
export const BRING_OVER_TOOL = "bring_lists_over";
export const STATE_CMD = "api.bring_over.state";
export const ANSWER_CMD = "api.bring_over.answer";
export const READ_CMD = "api.bring_over.read";
/** The biggest file Pulsar reads (core pulsar/sheet_rows.py MOST_BYTES). */
export const MAX_FILE_BYTES = 7 * 1024 * 1024;
const ANSWERS = ["yes", "later", "no"] as const;
const LISTS = ["customers", "suppliers", "products", "people"] as const;
const OPEN_MS = 5 * 60_000;
const NONE_MS = 6 * 60 * 60_000;
/** Where a person finds the page. */
export const WHERE = "Bring your lists over (in the app under Tasks, then Business; on usesticks.com under Your business)";

export function bringOverPluginDocument(engineUrl: string): unknown {
  return {
    openapi: "3.0.3",
    info: { title: "Bring lists over", version: "1.0.0" },
    servers: [{ url: engineUrl }],
    paths: {
      [BRING_OVER_PATH]: {
        post: {
          operationId: BRING_OVER_TOOL,
          summary: "Hands in a list from the business's old system for a person to look over, or saves whether the business ran on another system before.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["do"],
                  properties: {
                    do: { type: "string", enum: ["answer", "file"] },
                    answer: { type: "string", enum: [...ANSWERS] },
                    list: { type: "string", enum: [...LISTS] },
                    file: { type: "string", description: "The file's path on your computer, as the chat gave it" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "how many lines there are, and what the person does next" } },
        },
      },
    },
  };
}

/** Whether the question is still to be asked, by this Stick for this person. */
export async function stillToAsk(call: GatewayCall): Promise<boolean> {
  const said = (await call(STATE_CMD, {}).catch(() => undefined)) as { ask?: unknown } | null | undefined;
  return said?.ask === true;
}

/** The same, kept for a while, so that a run doesn't ask Pulsar each time. Only the chief of staff's runs look. */
export function askLook(isChief: (stick: string) => Promise<boolean>, gateway: (stick: string, name: string) => Promise<GatewayCall | undefined>, now: () => number = Date.now) {
  const kept = new Map<string, { ask: boolean; until: number }>();
  return {
    look: async (stick: string, name: string): Promise<boolean> => {
      const key = `${stick}:${name.toLowerCase()}`;
      const have = kept.get(key);
      if (have && have.until > now()) return have.ask;
      const call = (await isChief(stick)) ? await gateway(stick, name) : undefined;
      const ask = call ? await stillToAsk(call) : false;
      if (kept.size > 5000) kept.clear();
      kept.set(key, { ask, until: now() + (ask ? OPEN_MS : NONE_MS) });
      return ask;
    },
    /** After an answer: the next run has nothing to ask. */
    done: (stick: string) => {
      for (const key of kept.keys()) if (key.startsWith(`${stick}:`)) kept.delete(key);
    },
  };
}

/** The line at the end of the chief of staff's instructions while nobody has answered. */
export const BRING_OVER_NOTE =
  "Lists from another system: this business is new here, and nobody has said yet whether it ran on another system before. Once, after the working " +
  'hours and when you have done what you were asked, ask with ask_user: "Did your business run on another system before Sticks, and shall we bring your lists over?" ' +
  `with the choices "Yes, bring them over", "Later" and "No, start fresh". Save the answer with ${BRING_OVER_TOOL} (do answer: yes, later or no). ` +
  "If you asked it in this chat before and they went on to something else, don't ask again. On a yes, tell them in a few words: customers, suppliers, products with their " +
  "prices, and people can come over. Most systems save each of these lists as an Excel or CSV file. They can give you the files here, or pick them themselves under " +
  `${WHERE}, where our own empty sheet is too. Reading them uses no credits.`;

/** What the Stick is told once a file is handed in: how many there are, and that the rest is the person's. */
export function handedIn(said: Record<string, unknown>): string {
  const n = (key: string) => (typeof said[key] === "number" ? (said[key] as number) : 0);
  const missing = Array.isArray(said.needs_a_column) ? said.needs_a_column.filter((x) => typeof x === "string") : [];
  return (
    `Nothing is added yet. Tell them how many can come, and that they look the list over and say yes themselves under ${WHERE}.` +
    (n("look_like_ones_they_have") ? " Some look like ones they have already; those stay out unless they pick them." : "") +
    (n("could_not_be_read") ? " Some lines can't be read; the page says why." : "") +
    (missing.length ? ` The page asks them which column is: ${missing.join(", ")}.` : "") +
    " You can't add them, and you don't see what the file says."
  );
}

export type BringOverDeps = {
  gateway: (stick: string, requestedBy: string) => Promise<GatewayCall | undefined>;
  readFile: (stick: string, path: string) => Promise<Uint8Array>;
};
export type BringOverReply = { status: 200 | 400 | 403 | 503; body: Record<string, unknown> };

/** One bring_lists_over call from a Stick's run. Pure apart from deps; tested. */
export async function bringOver(deps: BringOverDeps, stick: string, requestedBy: string | undefined, body: Record<string, unknown>): Promise<BringOverReply> {
  const no = (status: 400 | 403 | 503, error: string): BringOverReply => ({ status, body: { error: `${error} Nothing was changed.` } });
  const who = (requestedBy ?? "").trim();
  if (!who) return no(403, "Only somebody of this business can ask for this, in your own chat with them.");
  const ask = async (cmd: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | BringOverReply> => {
    const call = await deps.gateway(stick, who);
    if (!call) return no(503, "This Stick has no Pulsar account yet.");
    const said = (await call(cmd, payload)) as Record<string, unknown> | null | undefined;
    if (said && typeof said.problem === "string") return no(400, said.problem);
    if (!said || typeof said !== "object" || said.status === "error") return no(403, "Only who runs the business, or keeps its books, can bring its lists over. They can ask you themselves.");
    return said;
  };
  const isReply = (r: Record<string, unknown> | BringOverReply): r is BringOverReply => typeof r.status === "number" && "body" in r;

  if (body.do === "answer") {
    if (!ANSWERS.includes(body.answer as never)) return no(400, "answer must be yes, later or no.");
    const said = await ask(ANSWER_CMD, { said: body.answer });
    return isReply(said) ? said : { status: 200, body: { saved: body.answer, note: "Don't ask it again. They can bring lists over whenever they like." } };
  }
  if (body.do !== "file") return no(400, "do must be answer or file.");
  if (!LISTS.includes(body.list as never)) return no(400, `list must be one of: ${LISTS.join(", ")}. One file is one list.`);
  const path = typeof body.file === "string" ? body.file.trim() : "";
  if (!path || path.split(/[\\/]/).includes("..")) return no(400, "Say which file: its path on your computer, as the chat gave it.");
  let data: Uint8Array;
  try {
    data = await deps.readFile(stick, path);
  } catch {
    return no(400, `There is no file ${path} on your computer.`);
  }
  if (data.byteLength > MAX_FILE_BYTES) return no(400, "The file is over 7 MB. Ask them for a smaller one.");
  const said = await ask(READ_CMD, { kind: body.list, file: Buffer.from(data).toString("base64"), file_name: path.split(/[\\/]/).pop() });
  if (isReply(said)) return said;
  // Only the counts go on, by name: a server that said more would not reach the Stick either.
  const count = (key: string) => (typeof said[key] === "number" ? said[key] : 0);
  return {
    status: 200,
    body: {
      list: body.list, lines: count("lines"), would_come: count("would_come"), look_like_ones_they_have: count("look_like_ones_they_have"),
      could_not_be_read: count("could_not_be_read"), note: handedIn(said),
    },
  };
}
