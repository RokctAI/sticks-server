import { describe, expect, it } from "vitest";
import type { SqlQuery } from "./plugin-draft-store.js";
import { allowedPrompt, answerAndGoOn, createRecordRequest, listRecordRequests, type RecordChat, validRecord } from "./record-requests.js";

/** One chat with one Stick; `gone`: that Stick was let go. */
function fakeDb(gone = false): SqlQuery {
  const rows: Record<string, unknown>[] = [];
  const q: SqlQuery = async (sql, values) => {
    const p = values ?? [];
    const row = rows.find((x) => x.request_id === p[0]);
    if (sql.startsWith("CREATE")) return [];
    if (sql.startsWith("INSERT")) {
      const r = { request_id: p[0], thread_id: p[1], message_id: p[2], module: p[3], action: p[4], record: JSON.parse(p[5] as string), bot_id: p[6], decision: null, created_at: new Date().toISOString(), answered_at: null, run_id: null };
      rows.push(r);
      return [r];
    }
    if (sql.includes("SET decision = $2")) {
      if (!row || row.decision !== null) return [];
      Object.assign(row, { decision: p[1], answered_by: p[2], answered_at: new Date().toISOString() });
      return [{ request_id: p[0] }];
    }
    if (sql.includes("SET decision = NULL")) return void Object.assign(row!, { decision: null, answered_by: null, answered_at: null }), [];
    if (sql.includes("SET run_id")) return void Object.assign(row!, { run_id: p[1] }), [];
    if (sql.includes("JOIN runs r")) return gone ? [] : [{ id: "run1", bot: row!.bot_id, space: "s1", thread: row!.thread_id, user: "owner1" }];
    if (sql.includes("WHERE request_id")) return rows.filter((x) => x.request_id === p[0]);
    return rows.filter((x) => x.thread_id === p[0]);
  };
  return q;
}
const record = { type: "Sales Invoice", id: "SINV-1", title: "Invoice for Thabo", fields: [{ label: "Customer", value: "Thabo Dube" }], lines: [{ item: "Water", qty: "2", amount: "R 100.00" }], total: "R 115.00", tax: "R 15.00" };

/** A card a Stick put in the chat, with what an answer starts. */
async function asked(q: SqlQuery) {
  const started: Array<{ chat: RecordChat; prompt: string }> = [];
  const r = await createRecordRequest(q, { thread_id: "t1", stick_id: "stick1", module: "selling", action: "submit", record }, () => "req1");
  const answer = (decision: "allow" | "decline", by = "u1") =>
    answerAndGoOn(q, async (chat, prompt) => `new${started.push({ chat, prompt })}`, r.requestId, decision, by);
  return { r, answer, started };
}

describe("record requests", () => {
  it("refuses numeric amounts so totals are never computed outside Pulsar", () => {
    expect(validRecord({ ...record, total: 115 })).toBe(false);
    expect(validRecord(record)).toBe(true);
  });
  it("answers once; a repeat answer changes nothing", async () => {
    const q = fakeDb();
    const { r, answer, started } = await asked(q);
    expect((await answer("allow")).decision).toBe("allow");
    expect((await answer("decline")).decision).toBe("allow");
    // The first answerer is who signed it off (Ray 2026-12-12).
    expect((await answer("allow", "u2")).answeredBy).toBe("u1");
    expect((await listRecordRequests(q, "t1"))[0]!.decision).toBe("allow");
    // One yes, one start, in the chat of the Stick that asked.
    expect(started).toEqual([{ chat: { bot: "stick1", space: "s1", thread: "t1", user: "owner1", fromRun: "run1" }, prompt: allowedPrompt(r) }]);
  });
  it("a decline starts nothing", async () => {
    const { answer, started } = await asked(fakeDb());
    expect((await answer("decline")).decision).toBe("decline");
    expect(started).toEqual([]);
  });
  it("when nothing can start, the card keeps its buttons and a second press works", async () => {
    const q = fakeDb();
    const { r, answer, started } = await asked(q);
    for (const start of [async () => undefined, async () => Promise.reject(new Error("no database"))]) {
      await expect(answerAndGoOn(q, start, r.requestId, "allow", "u1")).rejects.toMatchObject({ status: 503 });
      expect((await listRecordRequests(q, "t1"))[0]).toMatchObject({ decision: null, answeredBy: null, answeredAt: null });
    }
    expect((await answer("allow")).decision).toBe("allow");
    expect(started).toHaveLength(1);
  });
  it("the answer stands when the Stick that asked is gone", async () => {
    const { answer, started } = await asked(fakeDb(true));
    expect((await answer("allow")).decision).toBe("allow");
    expect(started).toEqual([]);
  });
  it("the Stick is told which record, and not to do it twice", () => {
    const words = allowedPrompt({ requestId: "req1", action: "submit", record: { ...record, title: "Invoice\n\nfor Thabo" } });
    expect(words).toContain('to submit this record: Sales Invoice "Invoice for Thabo" (SINV-1)');
    expect(words).toContain("If you already did it, don't do it again");
    expect(words).toContain("req1");
  });
  it("reads never ask", async () => {
    await expect(createRecordRequest(fakeDb(), { thread_id: "t1", module: "crm", action: "find", record })).rejects.toThrow();
  });
});
