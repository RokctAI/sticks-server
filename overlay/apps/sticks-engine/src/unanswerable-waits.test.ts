import { describe, expect, it } from "vitest";
import { askIsAnswerable, endUnanswerableWaits, pastGrace, UNANSWERABLE_GRACE_MS, waitVerdict } from "./unanswerable-waits.js";

const ask = (extra: Record<string, unknown>) => ({ kind: "ask", text: "", status: "pending", ...extra });

describe("waitVerdict", () => {
  it("a question with buttons is answerable", () => {
    expect(waitVerdict([{ blocks: [ask({ text: "Send it?", actions: [{ id: "yes", label: "Send" }] })] }])).toBe("answerable");
  });

  it("a question with only words is answered by typing in the chat", () => {
    expect(waitVerdict([{ blocks: [ask({ text: "Which branch should I use?" })] }])).toBe("answerable");
  });

  it("a box for a secret, a login or a code is answerable", () => {
    for (const extra of [{ input: "secret" }, { input: "text" }, { loginFields: { username: "Email" } }, { credential: { kind: "x" } }, { oneTimeCode: { site: "a" } }]) {
      expect(waitVerdict([{ blocks: [ask(extra)] }])).toBe("answerable");
    }
  });

  it("an open picker is answerable; one already picked is not a question", () => {
    expect(waitVerdict([{ blocks: [{ kind: "choice", question: "", options: [{ id: "a", letter: "A", label: "One" }] }] }])).toBe("answerable");
    expect(waitVerdict([{ blocks: [{ kind: "choice", question: "Q", answerId: "a", options: [{ id: "a", letter: "A", label: "One" }] }] }])).toBe("no_question");
  });

  it("a question that shows nothing is blank", () => {
    expect(waitVerdict([{ blocks: [ask({ text: "  ", actions: [] })] }])).toBe("blank_question");
  });

  it("no open question: only answered ones, dismissed ones or plain text", () => {
    expect(waitVerdict([])).toBe("no_question");
    expect(
      waitVerdict([
        { blocks: [{ kind: "text", text: "Done." }] },
        { blocks: [ask({ text: "Old", status: "answered", actions: [{ id: "a", label: "A" }] })] },
        { blocks: [ask({ text: "Gone", dismissed: true })] },
        { blocks: [ask({ text: "Kept answer", answer: "yes" })] },
      ]),
    ).toBe("no_question");
  });

  it("the newest open question decides, as upstream reads it", () => {
    expect(waitVerdict([{ blocks: [ask({})] }, { blocks: [ask({ text: "Older and fine" })] }])).toBe("blank_question");
    expect(waitVerdict([{ blocks: [ask({ text: "Newest" })] }, { blocks: [ask({})] }])).toBe("answerable");
  });

  it("a message it cannot read decides nothing", () => {
    expect(waitVerdict([{ blocks: "ciphertext" }, { blocks: [ask({ text: "x" })] }])).toBe("unreadable");
  });
});

describe("askIsAnswerable", () => {
  it("the stuck card and drafts count even without words", () => {
    expect(askIsAnswerable({ kind: "ask", stuck: { tried: "", stopped: "", needs: "", options: [] } })).toBe(true);
    expect(askIsAnswerable({ kind: "ask", detail: "Details here" })).toBe(true);
    expect(askIsAnswerable({ kind: "ask" })).toBe(false);
  });
});

describe("pastGrace", () => {
  it("waits ten minutes before judging", () => {
    const now = new Date("2026-12-18T22:00:00Z");
    expect(pastGrace(new Date(now.getTime() - UNANSWERABLE_GRACE_MS + 1000), now)).toBe(false);
    expect(pastGrace(new Date(now.getTime() - UNANSWERABLE_GRACE_MS), now)).toBe(true);
  });
});

describe("endUnanswerableWaits", () => {
  const now = new Date("2026-12-18T22:00:00Z");
  const old = new Date(now.getTime() - 60 * 60_000);
  const waits = [
    { id: "r-fine", spaceId: "sp", threadId: "t1", updatedAt: old },
    { id: "r-none", spaceId: "sp", threadId: "t2", updatedAt: old },
    { id: "r-blank", spaceId: "sp", threadId: "t3", updatedAt: old },
    { id: "r-moved", spaceId: "sp", threadId: "t4", updatedAt: old },
    { id: "r-unread", spaceId: "sp", threadId: "t5", updatedAt: old },
  ];
  const messages: Record<string, { blocks: unknown }[]> = {
    "r-fine": [{ blocks: [ask({ text: "Which one?" })] }],
    "r-none": [{ blocks: [{ kind: "text", text: "Working on it" }] }],
    "r-blank": [{ blocks: [ask({})] }],
    "r-moved": [],
    "r-unread": [{ blocks: null }],
  };

  function fake() {
    const runQueries: unknown[] = [];
    const expired: string[] = [];
    const notified: string[] = [];
    const prisma = {
      run: { findMany: async (q: unknown) => (runQueries.push(q), waits) },
      message: { findMany: async (q: { where: { runId: string } }) => messages[q.where.runId] ?? [] },
    };
    const realtime = { publish: async (topic: string) => void notified.push(topic) };
    return {
      runQueries,
      expired,
      notified,
      deps: {
        prisma: prisma as never,
        realtime: realtime as never,
        asSystem: <T>(fn: () => Promise<T>) => fn(),
        expire: async (w: { id: string }) => {
          expired.push(w.id);
          return w.id === "r-moved" ? null : { seq: 7 };
        },
      },
    };
  }

  it("ends only the waits with nothing to answer, past the grace", async () => {
    const f = fake();
    const ended = await endUnanswerableWaits(f.deps, now);
    expect(ended).toEqual([
      { runId: "r-none", verdict: "no_question" },
      { runId: "r-blank", verdict: "blank_question" },
    ]);
    // r-moved had no question but was answered meanwhile (expire returned null); r-fine and r-unread are left alone.
    expect(f.expired).toEqual(["r-none", "r-blank", "r-moved"]);
    const where = (f.runQueries[0] as { where: { status: string; updatedAt: { lte: Date } } }).where;
    expect(where.status).toBe("waiting_input");
    expect(where.updatedAt.lte.getTime()).toBe(now.getTime() - UNANSWERABLE_GRACE_MS);
  });

  it("one failing wait does not stop the pass", async () => {
    const f = fake();
    const lines: string[] = [];
    const deps = {
      ...f.deps,
      log: (l: string) => void lines.push(l),
      expire: async (w: { id: string }) => {
        if (w.id === "r-none") throw new Error("lock timeout");
        return { seq: 1 };
      },
    };
    const ended = await endUnanswerableWaits(deps, now);
    expect(ended.map((e) => e.runId)).toEqual(["r-blank", "r-moved"]);
    expect(lines.some((l) => l.includes("could not check waiting run r-none"))).toBe(true);
  });
});
