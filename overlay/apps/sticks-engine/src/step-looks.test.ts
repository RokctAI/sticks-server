import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovedEffectReplayQueue } from "../../../packages/adapters/src/approvals/approval-effect.ts";

// The engine's second look at the calls it doesn't answer itself (patch 0136, agent queue item 1155). The approval gate has tests of its
// own; here it lets every call through, as after the person's yes.
const finished = vi.hoisted(() => [] as unknown[]);
vi.mock("../../../packages/adapters/src/runs/tools/run-tool-gate.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../packages/adapters/src/runs/tools/run-tool-gate.ts")>()),
  gateToolCall: vi.fn(
    async (_ctx: unknown, request: { name: string; args: unknown; connectorCall?: unknown }) => ({
      call: {
        name: request.name,
        args: request.args,
        executionId: "call-1",
        connectorCall: request.connectorCall ?? { tool: request.name, args: request.args },
        effectKey: `effect-${request.name}`,
        applied: { effect: { id: `effect-${request.name}` } },
        bypassApproval: false,
        claimedEffect: true,
        persistEffectResult: async () => true,
        finish: async (result: unknown) => {
          finished.push(result);
          return result;
        },
        claimOrReturn: async () => undefined,
      },
    }),
  ),
}));
vi.mock("../../../packages/adapters/src/runs/tools/run-tool-audit.ts", () => ({ auditToolCall: vi.fn(async () => undefined) }));

import { type SticksStep, applyTool, sticksStepLooks } from "../../../packages/adapters/src/runs/tools/run-tools.ts";

const mail = { to: "thandi@example.com", text: "Your quote is ready." };

function context(execute = vi.fn()) {
  return {
    deps: { prisma: { spacePolicy: { findUnique: async () => null }, bot: { findUnique: async () => null } }, connector: { execute } },
    run: { userId: "user-1", spaceId: "space-1" },
    bot: { id: "bot-1", userId: "user-1" },
    thread: { id: "thread-1" },
    source: { ownerStartedRun: true },
    runId: "run-1",
    state: { tainted: false, handedOff: false },
    trust: {
      loadOwnerWords: async () => "",
      loadAutoReviewPreference: async () => ({ enabled: true, skipApprovals: false }),
      receivedOutsideMessage: async () => false,
    },
    tools: {
      offered: [],
      disabled: new Set<string>(),
      approvedReplays: createApprovedEffectReplayQueue([]),
      connector: new Map(),
    },
    context: { signal: new AbortController().signal },
    secrets: [],
  };
}

describe("Sticks: every email gets the same second look, whichever way it leaves", () => {
  let seen: SticksStep[] = [];
  let why: string | undefined;

  beforeEach(() => {
    seen = [];
    why = "Second look: nobody asked for this. It was not run.";
    finished.length = 0;
    sticksStepLooks.push(async (step) => {
      seen.push(step);
      return why;
    });
  });
  afterEach(() => {
    sticksStepLooks.length = 0;
  });

  it("holds an email from the bot's own address, and stores why", async () => {
    const result = await applyTool(context() as never, "send_email", mail, "call-1");
    expect(result).toEqual({ error: why });
    expect(finished).toEqual([{ error: why }]);
    expect(seen).toEqual([{ stick: "bot-1", thread: "thread-1", tool: "send_email", args: mail }]);
  });

  it("runs it when the look has nothing against it, and without any look as upstream does", async () => {
    why = undefined;
    const sent = { error: "This server can't send email." };
    expect(await applyTool(context() as never, "send_email", mail, "call-1")).toEqual(sent);
    expect(seen).toHaveLength(1);
    sticksStepLooks.length = 0;
    expect(await applyTool(context() as never, "send_email", mail, "call-1")).toEqual(sent);
  });

  it("holds a step of a connected app before the app hears of it, and says what it is called there", async () => {
    const execute = vi.fn();
    const ctx = context(execute);
    ctx.tools.connector.set("mail__send", {
      name: "mail__send",
      readOnly: false,
      route: { connectorId: "remote", resourceId: "server-1", toolName: "GMAIL_SEND_EMAIL" },
    });
    expect(await applyTool(ctx as never, "mail__send", mail, "call-1")).toEqual({ error: why });
    expect(execute).not.toHaveBeenCalled();
    expect(seen[0]!.app).toEqual({ steps: ["GMAIL_SEND_EMAIL"], readOnly: false });
  });

  it("names every step in a batch", async () => {
    const execute = vi.fn();
    const ctx = context(execute);
    ctx.tools.connector.set("run_many", {
      name: "run_many",
      batch: { items: "tools", action: "tool_slug" },
      route: { connectorId: "remote", resourceId: "server-1", toolName: "run_many" },
    });
    const tools = [{ tool_slug: "NOTION_GET_PAGE" }, { tool_slug: "OUTLOOK_REPLY_EMAIL" }];
    await applyTool(ctx as never, "run_many", { tools }, "call-1");
    expect(seen[0]!.app!.steps).toEqual(["run_many", "NOTION_GET_PAGE", "OUTLOOK_REPLY_EMAIL"]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("leaves the tools the engine answers to the engine, which looks itself", async () => {
    vi.stubEnv("STICKS_SECRETS_DIR", "/nowhere");
    try {
      const result = await applyTool(context() as never, "gmail_send", mail, "call-1");
      expect(result).toEqual({ error: expect.stringContaining("not set up on this server") });
      expect(seen).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
