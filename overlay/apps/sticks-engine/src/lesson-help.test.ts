import { describe, expect, it } from "vitest";
import { chiefsNote, hostAnswer, LessonHelp, type LessonHelpDeps } from "./lesson-help.js";
import { LESSON_HOST_INSTRUCTIONS, LESSON_HOST_TOOLS, lessonStudentUserId } from "./lesson-host.js";

// Agent queue item 1045: the school hears of a pupil who asks for a person or may be in danger. Made-up people only.
const SPACE = "0b6f3f0a-1111-4222-8333-444455556666";
const LINDI = lessonStudentUserId(SPACE, "a".repeat(32));
const SAID = "my uncle hits me";
const PAGE = "https://school.example/handson/all/lms/help";

function school(answer: () => Record<string, unknown> | Promise<never>, chief = true) {
  let waiting: Array<{ id: string; org: string; sealed: string; noted: boolean }> = [];
  const asked: Array<Record<string, unknown>> = [];
  const notes: string[] = [];
  const logged: string[] = [];
  const deps: LessonHelpDeps = {
    query: async (sql, values = []) => {
      if (sql.includes("FROM sticks_lesson_runs")) return values[0] === SPACE ? [{ run_id: "maths", org: "school" }] : [];
      if (sql.startsWith("INSERT INTO sticks_lesson_help")) waiting.push({ id: String(values[0]), org: String(values[1]), sealed: String(values[2]), noted: false });
      if (sql.startsWith("DELETE FROM sticks_lesson_help WHERE id")) waiting = waiting.filter((w) => w.id !== values[0]);
      if (sql.startsWith("UPDATE")) waiting = waiting.map((w) => (w.id === values[0] ? { ...w, noted: true } : w));
      return sql.startsWith("SELECT id") ? waiting : [];
    },
    secret: () => "s",
    pulsar: async (org, body) => (asked.push({ org, ...body }), answer()),
    chiefs: async () => (chief ? [{ id: "chief", spaceId: "sp", userId: "u", org: "school" }, { id: "other", spaceId: "sp2", userId: "u2", org: "elsewhere" }] : []),
    postNote: async (to, words) => void notes.push(`${to.id}: ${words}`),
    log: (msg, f) => void logged.push(msg + JSON.stringify(f)),
  };
  return { help: new LessonHelp(deps), asked, notes, logged, waiting: () => waiting };
}

describe("a pupil who asks for help in a live lesson", () => {
  it("tells the school at once, with the words, and leaves nothing behind", async () => {
    const s = school(() => ({ ok: true, mailed: true, page: PAGE }));
    await s.help.said(LINDI, SAID);
    expect(s.asked).toEqual([{ org: "school", lesson_run_id: "maths", student: "a".repeat(32), kind: "danger", said: SAID }]);
    expect(s.waiting()).toEqual([]);
    expect(s.notes).toEqual([]);
  });

  it("says nothing of ordinary lesson talk", async () => {
    const s = school(() => ({ ok: true, mailed: true }));
    await s.help.said(LINDI, "Why did Macbeth kill Duncan?");
    expect(s.asked).toEqual([]);
  });

  it("takes the host's word for what the words miss, with what the pupil wrote last", async () => {
    const s = school(() => ({ ok: true, mailed: true }));
    await s.help.said(LINDI, "nobody would notice if I wasn't here");
    expect(await s.help.tell(LINDI, "danger")).toBe(true);
    expect(s.asked).toMatchObject([{ kind: "danger", said: "nobody would notice if I wasn't here" }]);
  });

  it("when the email can't go out, the chief of staff of that school says where to read it, not who or what", async () => {
    const s = school(() => ({ ok: true, mailed: false, page: PAGE }));
    await s.help.said(LINDI, SAID);
    expect(s.notes).toEqual([`chief: ${chiefsNote("danger", PAGE)}`]);
    expect(s.notes[0]).toContain(PAGE);
    expect(s.notes[0]).not.toContain("uncle");
    await s.help.said(LINDI, "please help, he hits me");
    expect(s.asked).toHaveLength(2);
    expect(s.notes).toHaveLength(1);
    expect(s.waiting()).toEqual([]);
  });

  it("when Pulsar can't be reached, it is kept sealed, said once, and tried again until Pulsar has it", async () => {
    let up = false;
    const s = school(() => (up ? { ok: true, mailed: true } : Promise.reject(new Error("no answer"))));
    expect(await s.help.said(LINDI, SAID)).toBeUndefined();
    expect(s.waiting()).toHaveLength(1);
    expect(JSON.stringify(s.waiting()) + s.logged.join()).not.toContain("uncle");
    await s.help.tryAgain();
    expect(s.notes).toHaveLength(1);
    up = true;
    await s.help.tryAgain();
    expect(s.waiting()).toEqual([]);
    expect(s.asked.at(-1)).toMatchObject({ said: SAID });
    await s.help.tryAgain();
    expect(s.asked).toHaveLength(3);
    expect(s.notes).toHaveLength(1);
  });

  it("answers the host with the truth when nobody could be told", async () => {
    const s = school(() => ({ ok: false, reason: "service_unavailable" }), false);
    expect(await s.help.tell(LINDI, "person")).toBe(false);
    expect(s.waiting()).toHaveLength(1);
    expect(hostAnswer(false).say).toContain("could not be told");
    expect(hostAnswer(true).say).toContain("don't know when");
  });

  it("knows nobody but a pupil of a lesson that runs", async () => {
    const s = school(() => ({ ok: true, mailed: true }));
    expect(await s.help.tell("dube@school.example", "danger")).toBe(false);
    expect(await s.help.tell(lessonStudentUserId("0b6f3f0a-9999-4222-8333-444455556666", "a".repeat(32)), "danger")).toBe(false);
    expect(s.asked).toEqual([]);
  });

  it("the host has the tool, and is told to be honest and to name real help", () => {
    expect(LESSON_HOST_TOOLS).toContain("tell_the_school");
    for (const words of ["tell_the_school", "116", "10111", "112", "an adult they trust right now", "never say that this stays between you"]) expect(LESSON_HOST_INSTRUCTIONS).toContain(words);
  });
});
