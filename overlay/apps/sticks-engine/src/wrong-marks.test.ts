import { describe, expect, it } from "vitest";
import { handoff, markWrong, WrongMarkError } from "./wrong-marks.js";

function fakeDb() {
  const events = new Map([["a1", "t1"], ["a2", "t1"], ["a3", "t1"], ["b1", "t2"]]);
  const threads = new Map([["t1", "s1"], ["t2", "s1"], ["t3", "s2"]]);
  const marks: Array<{ event_id: string; thread_id: string; bot_id: string }> = [];
  const query = async (sql: string, v: unknown[] = []) => {
    if (sql.includes("FROM events e JOIN threads")) {
      const t = events.get(v[0] as string);
      return t ? [{ id: v[0], threadId: t, botId: threads.get(t) }] : [];
    }
    if (sql.startsWith("INSERT")) {
      if (!marks.some((m) => m.event_id === v[0])) marks.push({ event_id: v[0] as string, thread_id: v[1] as string, bot_id: v[2] as string });
      return [];
    }
    if (sql.includes("FROM threads t WHERE")) {
      const bot = threads.get(v[0] as string);
      if (!bot) return [];
      return [{ bot_id: bot, in_chat: String(marks.filter((m) => m.thread_id === v[0]).length), for_stick: String(marks.filter((m) => m.bot_id === bot).length) }];
    }
    return [];
  };
  return { query, marks };
}

describe("wrong marks and hand-off", () => {
  it("counts per chat and per Stick, offers the hand-off at three in one chat", async () => {
    const db = fakeDb();
    expect(await markWrong(db.query, "a1")).toMatchObject({ wrongInChat: 1, offer: false });
    expect(await markWrong(db.query, "b1")).toMatchObject({ threadId: "t2", wrongInChat: 1, wrongForStick: 2, offer: false });
    await markWrong(db.query, "a2");
    expect(await markWrong(db.query, "a3")).toEqual({ threadId: "t1", stickId: "s1", wrongInChat: 3, wrongForStick: 4, offer: true });
  });

  it("counts the same answer once", async () => {
    const db = fakeDb();
    await markWrong(db.query, "a1");
    expect(await markWrong(db.query, "a1")).toMatchObject({ wrongInChat: 1 });
    expect(db.marks).toHaveLength(1);
  });

  it("refuses a missing or unknown message", async () => {
    await expect(markWrong(fakeDb().query, "")).rejects.toBeInstanceOf(WrongMarkError);
    await expect(markWrong(fakeDb().query, "nope")).rejects.toMatchObject({ status: 404 });
  });

  it("a chat with no marks offers nothing", async () => {
    expect(await handoff(fakeDb().query, "t3")).toEqual({ threadId: "t3", stickId: "s2", wrongInChat: 0, wrongForStick: 0, offer: false });
  });
});
