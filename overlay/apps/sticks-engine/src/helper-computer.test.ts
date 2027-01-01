import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdapterContext, CommandRequest, ComputerRef, ProcessEvent } from "../../../packages/adapter-kit/src/index.ts";
import { HelperComputerProvider, clientTimeoutFor, helperSandboxFromEnv, placeOf, sendToHelper, shellQuote } from "./helper-computer.js";
import { startHelper } from "../sandbox/helper.js";
import { bringHomesApart } from "../sandbox/own-homes.js";
import { teamComputerKeys } from "./stick-setup.js";
import { BACKGROUND_WORK_LAUNCH } from "../../../packages/adapters/src/computers/computer-idle.ts";
import { resolveBotWorkspaceCwd, resolveBotWorkspacePath } from "../../../packages/adapters/src/computers/screens/computer-support.ts";

let root: string;
let server: Server;
let socketPath: string;
let provider: HelperComputerProvider;

const computer = { id: "desktop-stick-1", botId: "stick-1", kind: "desktop", providerRef: "", fresh: false } as ComputerRef;
const context = { signal: new AbortController().signal, runId: "run-1" } as unknown as AdapterContext;

async function run(request: CommandRequest): Promise<ProcessEvent[]> {
  const events: ProcessEvent[] = [];
  for await (const event of provider.execute(computer, request, context)) events.push(event);
  return events;
}

const stdoutOf = (events: ProcessEvent[]) =>
  events.flatMap((event) => (event.type === "stdout" ? [event.data] : [])).join("");
const exitOf = (events: ProcessEvent[]) => events.find((event) => event.type === "exit");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sticks-helper-computer-"));
  // Stick uids (when the test runs as root) must be able to reach their folders, as /data/home/sticks is in production.
  await chmod(root, 0o755);
  socketPath = join(root, "sandbox.sock");
  server = await startHelper({ root: join(root, "home"), socketPath });
  provider = new HelperComputerProvider(socketPath);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

describe("the in-container computer provider (brief task 16)", () => {
  it("reports no graphical display (inherited from the desktop provider)", () => {
    expect(provider.describe().capabilities.graphical).toBe(false);
  });

  it("runs a command through the helper and returns its output and exit code", async () => {
    const events = await run({ argv: ["echo", "hi"] } as CommandRequest);
    expect(stdoutOf(events)).toBe("hi\n");
    expect(exitOf(events)).toEqual({ type: "exit", code: 0 });
  });

  it("quotes each argument, so spaces and quotes reach the command unchanged", async () => {
    const events = await run({ argv: ["printf", "%s", "a b'c"] } as CommandRequest);
    expect(stdoutOf(events)).toBe("a b'c");
  });

  it("passes the command's exit code through", async () => {
    const events = await run({ argv: ["sh", "-c", "exit 3"] } as CommandRequest);
    expect(exitOf(events)).toEqual({ type: "exit", code: 3 });
  });

  it("the engine's secrets are not in the command's environment", async () => {
    process.env.ENCRYPTION_KEY = "must-not-leak";
    try {
      const events = await run({ argv: ["sh", "-c", 'echo "${ENCRYPTION_KEY:-unset}"'] } as CommandRequest);
      expect(stdoutOf(events)).toBe("unset\n");
    } finally {
      delete process.env.ENCRYPTION_KEY;
    }
  });

  it("a working directory outside the home is refused, not silently ignored", async () => {
    for (const cwd of ["/etc", "../other", "/data/home/sticks/stick-2"]) {
      const events = await run({ argv: ["echo", "x"], cwd } as CommandRequest);
      expect(events[0]).toMatchObject({ type: "stderr", data: expect.stringContaining("your own home") });
      expect(exitOf(events)).toEqual({ type: "exit", code: 1 });
    }
  });

  it("a folder in the home is where the command starts", async () => {
    await provider.writeFile(computer, { path: "my work/a.txt", content: new TextEncoder().encode("a") });
    for (const cwd of ["my work", "/mnt/job/work/my work", "/data/home/sticks/stick-1/my work"]) {
      const events = await run({ argv: ["ls"], cwd } as CommandRequest);
      expect([stdoutOf(events), exitOf(events)]).toEqual(["a.txt\n", { type: "exit", code: 0 }]);
    }
    expect(exitOf(await run({ argv: ["ls"], cwd: "/" } as CommandRequest))).toEqual({ type: "exit", code: 0 });
  });

  it("an argument with a NUL byte is rejected before it reaches the helper", async () => {
    const events = await run({ argv: ["echo", "a\0b"] } as CommandRequest);
    expect(exitOf(events)).toEqual({ type: "exit", code: 1 });
  });

  it("the quoting helper produces a single shell word for any input", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe("file operations through the helper (brief task 16)", () => {
  const bytes = new Uint8Array([0, 255, 1, 128, 10, 13]);

  it("a binary file written through the provider reads back byte for byte", async () => {
    await provider.writeFile(computer, { path: "docs/blob.bin", content: bytes });
    const back = await provider.readFile(computer, "docs/blob.bin");
    expect(Array.from(back)).toEqual(Array.from(bytes));
  });

  it("listing shows the entry, its kind and its size", async () => {
    await provider.writeFile(computer, { path: "listed/three.txt", content: new TextEncoder().encode("abc") });
    const entries = await provider.listFiles(computer, "listed", context);
    expect(entries).toEqual([{ path: "listed/three.txt", kind: "file", size: 3 }]);
  });

  it("an executable file is refused rather than written without its executable bit", async () => {
    await expect(
      provider.writeFile(computer, { path: "run.sh", content: new TextEncoder().encode("echo"), executable: true }),
    ).rejects.toThrow("cannot be written through the sandbox helper");
  });

  it("a read over the byte limit is refused", async () => {
    await provider.writeFile(computer, { path: "big.bin", content: new Uint8Array(100) });
    await expect(provider.readFile(computer, "big.bin", context, { maxBytes: 10 })).rejects.toThrow("exceeds 10 bytes");
  });

  it("a path that leaves the Stick's folder is refused by the helper", async () => {
    await expect(provider.readFile(computer, "../../etc/passwd")).rejects.toThrow();
    await expect(provider.writeFile(computer, { path: "../escape.txt", content: bytes })).rejects.toThrow();
  });
});
// Every Stick that the app or our code makes is put on its space's shared ("team") computer (stick-setup.ts). Shell, List
// files and Attach file all failed there for Cortex's chief of staff (Ray's screenshots of 2026-12-31).
describe("Sticks on their space's shared computer", () => {
  const { homeKey } = teamComputerKeys("space-1", "ray");
  const team = { id: `desktop-${homeKey}`, botId: homeKey, kind: "desktop", providerRef: "", fresh: false } as ComputerRef;
  const as = (stick: string) => ({ ...context, botId: stick }) as AdapterContext;
  const text = (s: string) => new TextEncoder().encode(s);
  /** What upstream's shell tool sends (run-tools-computer.ts). */
  const shell = async (stick: string, command: string, cwd?: string) => {
    const events: ProcessEvent[] = [];
    const argv = ["bash", "-c", BACKGROUND_WORK_LAUNCH, "rakazo-background-launch", "computer", "run", `${Date.now()}-${Math.random()}`, command];
    for await (const event of provider.execute(team, { argv, cwd: resolveBotWorkspaceCwd("team", stick, cwd) } as CommandRequest, as(stick))) events.push(event);
    return { out: stdoutOf(events), err: events.flatMap((e) => (e.type === "stderr" ? [e.data] : [])).join(""), code: (exitOf(events) as { code: number }).code };
  };
  const at = (stick: string, path: string) => resolveBotWorkspacePath("team", stick, path);

  it("a new Stick lists its home, and a folder that isn't there yet, without a failure", async () => {
    expect(await provider.listFiles(team, at("ethan", ""), as("ethan"))).toEqual([]);
    expect(await provider.listFiles(team, at("ethan", "attachments"), as("ethan"))).toEqual([]);
  });

  it("the shell runs, in the Stick's own folder", async () => {
    expect(await shell("ethan", "echo made > note.txt && cat note.txt")).toMatchObject({ out: "made\n", code: 0 });
    expect(await provider.listFiles(team, at("ethan", ""), as("ethan"))).toEqual([{ path: "bots/ethan/note.txt", kind: "file", size: 5 }]);
    await provider.writeFile(team, { path: at("ethan", "work/a.txt"), content: text("a") }, as("ethan"));
    expect(await shell("ethan", "ls", "work")).toMatchObject({ out: "a.txt\n", code: 0 });
  });

  it("a file that the engine puts there (a bid pack) is the one that Attach file and the shell find, and the other way round", async () => {
    const put = placeOf(homeKey, "bid-pack.pdf", "ethan");
    await sendToHelper(socketPath, { op: "writeBytes", ...put, base64: Buffer.from("the pack").toString("base64") });
    expect(new TextDecoder().decode(await provider.readFile(team, at("ethan", "bid-pack.pdf"), as("ethan")))).toBe("the pack");
    expect(new TextDecoder().decode(await provider.readFile(team, at("ethan", "/mnt/job/work/bid-pack.pdf"), as("ethan")))).toBe("the pack");
    expect((await shell("ethan", "cat bid-pack.pdf")).out).toBe("the pack");
    await provider.writeFile(team, { path: at("ethan", "attachments/slip.txt"), content: text("slip") }, as("ethan"));
    // A tool that names a file sends it with the folder in front (patch 0120).
    const read = (await sendToHelper(socketPath, { op: "readBytes", ...placeOf(homeKey, at("ethan", "attachments/slip.txt"), "ethan") })) as { base64: string };
    expect(Buffer.from(read.base64, "base64").toString()).toBe("slip");
  });

  it("another Stick of the same space can't open them: not by its tools and not by a command", async () => {
    await provider.writeFile(team, { path: at("hr", "pay.txt"), content: text("R 1") }, as("hr"));
    for (const path of ["bots/hr/pay.txt", "bots/hr/../hr/pay.txt", "../hr/pay.txt"]) await expect(provider.readFile(team, path, as("ethan"))).rejects.toThrow();
    await expect(provider.listFiles(team, "bots/hr", as("ethan"))).rejects.toThrow("another Stick");
    await expect(provider.writeFile(team, { path: "bots/hr/x.txt", content: text("x") }, as("ethan"))).rejects.toThrow("another Stick");
    if (process.getuid?.() === 0) expect(await shell("ethan", "cat ../hr/pay.txt")).toMatchObject({ out: "", code: 1 });
    expect((await shell("ethan", "ls", "/data/home/sticks/hr")).code).toBe(1);
  });

  it("shared/ is one folder for all of them", async () => {
    await provider.writeFile(team, { path: at("hr", "shared/plan.txt"), content: text("plan") }, as("hr"));
    expect(new TextDecoder().decode(await provider.readFile(team, at("ethan", "shared/plan.txt"), as("ethan")))).toBe("plan");
    expect(placeOf(homeKey, "shared/plan.txt", "ethan")).toEqual({ stickId: homeKey, path: "shared/plan.txt" });
  });

  it("a command is told the websites and the queue of its own Stick", async () => {
    const asked: string[] = [];
    provider.jobInfo = async (stick) => (asked.push(stick), {});
    await shell("ethan", "true");
    provider.jobInfo = undefined;
    expect(asked).toEqual(["ethan"]);
  });

  it("a Stick with a computer of its own keeps its paths", () => {
    expect(placeOf("stick-1", "bots/x.txt", "stick-1")).toEqual({ stickId: "stick-1", path: "bots/x.txt" });
    expect(placeOf("stick-1", "/work//a.txt")).toEqual({ stickId: "stick-1", path: "work/a.txt" });
  });
});

describe("files that were written in the shared home before", () => {
  it("move to the Stick's own folder once; a newer file there stays, and nothing is deleted", async () => {
    const homes = await mkdtemp(join(tmpdir(), "sticks-homes-"));
    try {
      await mkdir(join(homes, "team-1/bots/ethan/attachments"), { recursive: true });
      await mkdir(join(homes, "team-1/shared"), { recursive: true });
      await mkdir(join(homes, "ethan/attachments"), { recursive: true });
      await mkdir(join(homes, "stick-9"), { recursive: true });
      for (const [path, words] of [["team-1/bots/ethan/note.txt", "old note"], ["team-1/bots/ethan/attachments/a.pdf", "a"], ["team-1/bots/ethan/pack.pdf", "old pack"], ["ethan/pack.pdf", "new pack"], ["team-1/shared/plan.txt", "plan"], ["stick-9/own.txt", "own"]] as const) await writeFile(join(homes, path), words);
      const given: string[] = [];
      const move = () => bringHomesApart(homes, async (_home, stick) => void given.push(stick));
      expect([await move(), given]).toEqual([2, ["ethan"]]);
      const has = (path: string) => readFile(join(homes, path), "utf8");
      expect([await has("ethan/note.txt"), await has("ethan/attachments/a.pdf"), await has("ethan/pack.pdf"), await has("team-1/bots/ethan/pack.pdf")]).toEqual(["old note", "a", "new pack", "old pack"]);
      expect([await has("team-1/shared/plan.txt"), await has("stick-9/own.txt")]).toEqual(["plan", "own"]);
      expect(await move()).toBe(0);
    } finally {
      await rm(homes, { recursive: true, force: true });
    }
  });
});

describe("selecting the helper computer provider (brief task 16)", () => {
  it("not selected unless STICKS_COMPUTER=helper", () => {
    expect(helperSandboxFromEnv({})).toBeUndefined();
    expect(helperSandboxFromEnv({ STICKS_COMPUTER: "docker" })).toBeUndefined();
  });

  it("selected with STICKS_COMPUTER=helper, on the default socket path", () => {
    const selected = helperSandboxFromEnv({ STICKS_COMPUTER: "helper" });
    expect(selected).toBeInstanceOf(HelperComputerProvider);
    expect(selected?.describe().capabilities.graphical).toBe(false);
  });

  it("the socket path can be set", async () => {
    const selected = helperSandboxFromEnv({ STICKS_COMPUTER: "helper", STICKS_SANDBOX_SOCKET: socketPath });
    const events: ProcessEvent[] = [];
    for await (const event of selected!.execute(computer, { argv: ["echo", "via-env"] } as CommandRequest, context)) {
      events.push(event);
    }
    expect(stdoutOf(events)).toBe("via-env\n");
  });
});

describe("clientTimeoutFor", () => {
  it("waits the helper's limit plus a 10 s grace", () => {
    expect(clientTimeoutFor(undefined)).toBe(70_000);
    expect(clientTimeoutFor(300_000)).toBe(310_000);
    expect(clientTimeoutFor(60 * 60_000)).toBe(610_000);
    expect(clientTimeoutFor(0)).toBe(10_001);
  });
});
