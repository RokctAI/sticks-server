import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sticksTools } from "../../../packages/adapters/src/runs/tools/run-tools-sticks.ts";

// A file a person attached reaches the Stick's computer only when a tool needs the computer (patch 0120). The tools whose
// files the engine reads there wait for it; the others start no computer.
describe("a Stick's tool that names files on its own computer", () => {
  let secrets: string;
  let order: string[];
  let sent: Record<string, unknown> | undefined;

  const use = async (tool: string, args: Record<string, unknown>, computer: Record<string, unknown> = {}) => {
    const ctx = {
      bot: { id: "stick_1" },
      thread: { id: "thread_1" },
      runId: "run_1",
      source: { messagingChannelRun: false },
      computer: { available: true, mode: "dedicated", modelSeesImages: false, get: async () => void order.push("computer"), ...computer },
    };
    let answer: unknown;
    await sticksTools[tool]!(ctx as never, { args, finish: async (result: unknown) => void (answer = result) } as never);
    return answer;
  };

  beforeEach(async () => {
    order = [];
    sent = undefined;
    secrets = await mkdtemp(join(tmpdir(), "sticks-files-"));
    await writeFile(join(secrets, "engine_secret"), "made-up-for-tests");
    vi.stubEnv("STICKS_SECRETS_DIR", secrets);
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      order.push("engine");
      sent = (JSON.parse(init.body) as { args: Record<string, unknown> }).args;
      return Response.json({ result: { ok: true } });
    });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(secrets, { recursive: true, force: true });
  });

  it("the computer comes first, then the engine reads the file", async () => {
    await use("documents_parse", { type: "receipt", file: "attachments/r1.pdf" });
    expect(order).toEqual(["computer", "engine"]);
    expect(sent).toEqual({ type: "receipt", file: "attachments/r1.pdf" });
    order = [];
    await use("email_send", { to: "a@b.co", subject: "s", body: "b", attachments: ["work/quote.pdf"] });
    expect(order).toEqual(["computer", "engine"]);
    expect(sent!.attachments).toEqual(["work/quote.pdf"]);
  });

  it("on a computer that Sticks share, the path is the Stick's own folder", async () => {
    await use("documents_parse", { type: "receipt", file: "attachments/r1.pdf" }, { mode: "team" });
    expect(sent!.file).toBe("bots/stick_1/attachments/r1.pdf");
  });

  it("files of a job from another business go in the Stick's own folder, on its computer (patch 0098)", async () => {
    await use("business_job", { do: "files", job: "J-1", into: "elsewhere" }, { mode: "team" });
    expect(order).toEqual(["computer", "engine"]);
    expect(sent).toEqual({ do: "files", job: "J-1", into: "bots/stick_1/from-other-businesses" });
    order = [];
    await use("business_job", { do: "hand_in", job: "J-1", text: "x", files: ["work/a.png"] }, { mode: "team" });
    expect(order).toEqual(["computer", "engine"]);
    expect(sent!.files).toEqual(["bots/stick_1/work/a.png"]);
    order = [];
    await use("business_job", { do: "hand_in", job: "J-1", text: "x" });
    expect(order).toEqual(["engine"]);
    expect(await use("business_job", { do: "files", job: "J-1" }, { available: false })).toMatchObject({ error: expect.stringContaining("no computer") });
  });

  it("a list from the business's old system is read there too (patch 0145)", async () => {
    await use("bring_lists_over", { do: "file", list: "customers", file: "attachments/customers.xlsx" }, { mode: "team" });
    expect(order).toEqual(["computer", "engine"]);
    expect(sent!.file).toBe("bots/stick_1/attachments/customers.xlsx");
    order = [];
    await use("bring_lists_over", { do: "answer", answer: "no" });
    expect(order).toEqual(["engine"]);
  });

  it("a call without a file starts no computer, and without a computer a file is refused", async () => {
    await use("documents_parse", { type: "receipt", text: "Total R 10" });
    await use("email_send", { to: "a@b.co", subject: "s", body: "b" });
    await use("email_read", { uid: "7" });
    expect(order).toEqual(["engine", "engine", "engine"]);
    order = [];
    expect(await use("documents_parse", { type: "receipt", file: "attachments/r1.pdf" }, { available: false })).toMatchObject({ error: expect.stringContaining("no computer") });
    expect(order).toEqual([]);
  });
});
