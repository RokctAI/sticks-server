import { describe, expect, it } from "vitest";
import { draftTaughtSkill, lessonPrompt, mintTeachLink, ownerOfTeachToken, readLesson, saveLesson, TeachError } from "./teach-link.js";

function fakeDb() {
  const tokens: Array<{ token_hash: string; bot_id: string; user_id: string; expires_at: Date }> = [];
  const lessons: Array<unknown[]> = [];
  const skills: Array<unknown[]> = [];
  const query = async (sql: string, v: unknown[] = []) => {
    if (sql.startsWith("DELETE FROM sticks_teach_tokens")) {
      for (let i = tokens.length - 1; i >= 0; i--) if (tokens[i]!.bot_id === v[0] && tokens[i]!.user_id === v[1]) tokens.splice(i, 1);
      return [];
    }
    if (sql.startsWith("INSERT INTO sticks_teach_tokens")) tokens.push({ token_hash: v[0] as string, bot_id: v[1] as string, user_id: v[2] as string, expires_at: v[3] as Date });
    if (sql.startsWith("SELECT user_id FROM sticks_teach_tokens")) return tokens.filter((t) => t.token_hash === v[0] && t.bot_id === v[1] && t.expires_at > (v[2] as Date));
    if (sql.startsWith("INSERT INTO sticks_teach_lessons")) lessons.push(v);
    if (sql.startsWith("INSERT INTO taught_skills")) skills.push(v);
    return [];
  };
  return { query, tokens, lessons, skills };
}

const tokenOf = (url: string) => new URL(url).searchParams.get("t")!;

describe("teach links", () => {
  it("makes an https link whose token reaches only its own Stick", async () => {
    const db = fakeDb();
    const { url } = await mintTeachLink(db.query, "https://abc.usesticks.com/sticks-engine/", "bot1", "u1", () => "aaa");
    expect(url).toBe("https://abc.usesticks.com/sticks-engine/teach/bot1?t=stt_aaa");
    expect(db.tokens[0]!.token_hash).not.toContain("aaa");
    expect(await ownerOfTeachToken(db.query, "bot1", `Bearer ${tokenOf(url)}`)).toBe("u1");
    await expect(ownerOfTeachToken(db.query, "bot2", `Bearer ${tokenOf(url)}`)).rejects.toThrow(TeachError);
    await expect(ownerOfTeachToken(db.query, "bot1", undefined)).rejects.toThrow("teach link required");
  });

  it("retires the old link when a new one is made", async () => {
    const db = fakeDb();
    const a = await mintTeachLink(db.query, "https://x.test", "bot1", "u1", () => "one");
    await mintTeachLink(db.query, "https://x.test", "bot1", "u1", () => "two");
    await expect(ownerOfTeachToken(db.query, "bot1", `Bearer ${tokenOf(a.url)}`)).rejects.toThrow("expired");
  });

  it("a teach link stops working after its expiry", async () => {
    const db = fakeDb();
    const made = new Date("2026-12-01T10:00:00Z");
    const { url, expiresAt } = await mintTeachLink(db.query, "https://x.test", "bot1", "u1", () => "exp", made);
    expect(expiresAt).toBe("2026-12-08T10:00:00.000Z");
    const auth = `Bearer ${tokenOf(url)}`;
    expect(await ownerOfTeachToken(db.query, "bot1", auth, new Date("2026-12-08T09:59:00Z"))).toBe("u1");
    await expect(ownerOfTeachToken(db.query, "bot1", auth, new Date("2026-12-08T10:00:01Z"))).rejects.toThrow("expired");
  });

  it("refuses a plain http engine address", async () => {
    await expect(mintTeachLink(fakeDb().query, "http://x.test", "b", "u")).rejects.toThrow("https");
  });
});

describe("lessons", () => {
  const body = {
    version: 1,
    startedAt: "2026-12-08T08:00:00Z",
    endedAt: "2026-12-08T08:02:00Z",
    steps: [
      { text: 'Click "Sign in"', target: { rect: {} } },
      { text: "Type your private value (not recorded) in Password", redacted: true },
      { text: "Submit the form", image: "data:image/jpeg;base64,AAAA" },
      { text: "Odd picture", image: "javascript:alert(1)" },
    ],
  };

  it("keeps the text, the private-value mark and safe pictures only", () => {
    const l = readLesson(body);
    expect(l.steps).toHaveLength(4);
    expect(l.steps[1]!.redacted).toBe(true);
    expect(l.steps[2]!.image).toBe("data:image/jpeg;base64,AAAA");
    expect(l.steps[3]!.image).toBeUndefined();
    expect(JSON.stringify(l)).not.toContain("rect");
  });

  it("refuses empty, unknown or oversized lessons", () => {
    expect(() => readLesson({ version: 2, steps: [{ text: "a" }] })).toThrow("version");
    expect(() => readLesson({ version: 1, steps: [] })).toThrow("at least one");
    expect(() => readLesson({ version: 1, steps: [{ text: " " }] })).toThrow("no text");
    expect(() => readLesson({ version: 1, steps: Array.from({ length: 301 }, () => ({ text: "a" })) })).toThrow("at most");
  });

  it("stores the lesson and asks the Stick for a checklist skill without pictures in the prompt", async () => {
    const db = fakeDb();
    const l = readLesson(body);
    const id = await saveLesson(db.query, "bot1", "u1", l, "L1");
    expect(id).toBe("L1");
    expect(db.lessons).toHaveLength(1);
    const p = lessonPrompt(l, id);
    expect(p).toContain("1. Click \"Sign in\"");
    expect(p).toContain("3. Submit the form (picture saved)");
    expect(p).toContain("checklist skill");
    expect(p).not.toContain("base64");
  });

  it("puts the lesson in the taught-skills list as a draft to check", async () => {
    const db = fakeDb();
    const l = readLesson(body);
    const id = await draftTaughtSkill(db.query, { spaceId: "s1", botId: "bot1", userId: "u1" }, l, "tch1");
    const row = db.skills[0]!;
    expect(row.slice(0, 5)).toEqual(["tch1", "s1", "bot1", "u1", "Shown in Chrome on 2026-12-08"]);
    const pb = JSON.parse(row[5] as string);
    expect(pb.steps[0]).toBe('Click "Sign in"');
    expect(pb.approvalBoundaries).toContain("private value");
    expect(lessonPrompt(l, "L1", id)).toContain("draft tch1");
  });
});
