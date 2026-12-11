// Isolation between Sticks, and the end of a command's processes. Two groups:
// - "any user": runs in CI as a normal user. It covers the uid registry, and that a command's jobs end with it.
// - "as root": needs real uids (the helper runs as root in the container). It proves one Stick cannot read,
//   write or list another Stick's folder, cannot signal the helper or replace its socket, and that the kernel
//   limits apply. Skipped where the test process is not root.
import { chmod, mkdtemp, readdir, rm, stat, symlink, writeFile, mkdir } from "node:fs/promises";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleRequest, processesOwnedBy, type SandboxReply } from "./helper.js";
import { StickUids, registryFor, stickUidBase } from "./uids.js";
import { stickHome, STICK_PROCESS_LIMITS } from "./policy.js";

// This file and sandbox.test.ts run in parallel; each gets its own uid range so their uid-wide kills never meet.
process.env.STICKS_SANDBOX_UID_BASE = "400000";

const POSIX = process.platform !== "win32";
const IS_ROOT = POSIX && process.getuid?.() === 0;

/** Sleeps started by the tests carry a marker argument, so a test looks only for its own. */
function sleepersWithMarker(marker: string): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const argv = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
      if (argv[0] === "sleep" && argv[1] === marker) pids.push(Number(entry));
    } catch {
      // Ended while it was read.
    }
  }
  return pids;
}

async function run(root: string, stickId: string, command: string, timeoutMs?: number) {
  const reply = await handleRequest(root, { id: `${stickId}-${Date.now()}`, op: "exec", stickId, command, timeoutMs });
  expect(reply.ok).toBe(true);
  return (reply as { result: { code: number | null; stdout: string; stderr: string; timedOut: boolean } }).result;
}

describe("Stick uids (any user)", () => {
  let file: string;
  beforeEach(async () => {
    file = join(await mkdtemp(join(tmpdir(), "sticks-uids-")), "uids.json");
  });
  afterEach(async () => {
    await rm(join(file, ".."), { recursive: true, force: true });
  });

  it("gives each Stick its own uid, the same one every time, starting at the base", () => {
    const uids = new StickUids(file);
    const a = uids.uidFor("stick-a");
    const b = uids.uidFor("stick-b");
    expect(a).toBe(stickUidBase());
    expect(b).not.toBe(a);
    expect(uids.uidFor("stick-a")).toBe(a);
  });

  it("keeps the uids across a restart and never hands one out twice", () => {
    const first = new StickUids(file);
    const a = first.uidFor("stick-a");
    const reopened = new StickUids(file);
    expect(reopened.uidFor("stick-a")).toBe(a);
    const b = reopened.uidFor("stick-b");
    expect(b).toBe(a + 1);
    expect(new StickUids(file).uidFor("stick-b")).toBe(b);
  });

  it("refuses a uid base that is not a usable number", () => {
    expect(() => stickUidBase({ STICKS_SANDBOX_UID_BASE: "12x" } as NodeJS.ProcessEnv)).toThrow("not a usable");
    expect(stickUidBase({} as NodeJS.ProcessEnv)).toBe(200_000);
  });

  it("refuses a registry file it cannot read as a registry", () => {
    writeFileSync(file, "[1,2,3]");
    expect(() => new StickUids(file)).toThrow("not valid");
  });

  it("registryFor shares one registry per file", () => {
    expect(registryFor(file)).toBe(registryFor(file));
  });

  it("a command's background job ends with the command (process group)", async () => {
    const marker = "7654321";
    const result = await run(join(file, "..", "root"), "bg1", `sleep ${marker} & echo started`);
    expect(result.stdout).toContain("started");
    expect(sleepersWithMarker(marker)).toEqual([]);
  });

  it("a command that runs past its time limit leaves no job behind", async () => {
    const marker = "7654322";
    const started = Date.now();
    const result = await run(join(file, "..", "root"), "bg2", `sleep ${marker} & sleep 30`, 300);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.timedOut).toBe(true);
    expect(sleepersWithMarker(marker)).toEqual([]);
  });
});

describe.skipIf(!IS_ROOT)("one Stick cannot reach another (as root)", () => {
  let root: string;
  const registry = () => registryFor(`${root}.uids.json`);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sticks-isolation-"));
    await chmod(root, 0o755);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}.uids.json`, { force: true });
  });

  it("each Stick's folder is owned by its own uid and private (0700); the root above it is not listable", async () => {
    await handleRequest(root, { id: "1", op: "write", stickId: "alpha", path: "a.txt", content: "a" });
    await handleRequest(root, { id: "2", op: "write", stickId: "beta", path: "b.txt", content: "b" });
    const alpha = await stat(stickHome(root, "alpha"));
    const beta = await stat(stickHome(root, "beta"));
    expect(alpha.uid).toBe(registry().uidFor("alpha"));
    expect(beta.uid).toBe(registry().uidFor("beta"));
    expect(alpha.uid).not.toBe(beta.uid);
    expect(alpha.mode & 0o777).toBe(0o700);
    expect((await stat(root)).mode & 0o777).toBe(0o711);
  });

  it("a Stick's command runs under the Stick's uid, with the process limits applied", async () => {
    const uid = registry().uidFor("alpha");
    const result = await run(root, "alpha", "id -u; grep 'Max processes' /proc/self/limits");
    const [idLine, limitLine] = result.stdout.split("\n");
    expect(Number(idLine)).toBe(uid);
    expect(limitLine).toMatch(new RegExp(`Max processes\\s+${STICK_PROCESS_LIMITS.processes}\\s+${STICK_PROCESS_LIMITS.processes}`));
  });

  it("a command cannot read another Stick's file", async () => {
    await handleRequest(root, { id: "1", op: "write", stickId: "beta", path: "secret.txt", content: "beta-secret" });
    const secret = join(stickHome(root, "beta"), "secret.txt");
    const result = await run(root, "alpha", `cat '${secret}'; echo done`);
    expect(result.stdout).not.toContain("beta-secret");
    expect(result.stderr).toContain("Permission denied");
  });

  it("a command cannot list another Stick's folder, or the folder that holds them all", async () => {
    await handleRequest(root, { id: "1", op: "write", stickId: "beta", path: "secret.txt", content: "x" });
    const result = await run(root, "alpha", `ls '${stickHome(root, "beta")}'; ls '${root}'; echo done`);
    expect(result.stdout).not.toContain("secret.txt");
    expect(result.stdout).not.toContain("beta");
    expect(result.stderr).toContain("Permission denied");
  });

  it("a command cannot write into or delete from another Stick's folder", async () => {
    await handleRequest(root, { id: "1", op: "write", stickId: "beta", path: "keep.txt", content: "keep" });
    const keep = join(stickHome(root, "beta"), "keep.txt");
    await run(root, "alpha", `echo planted > '${join(stickHome(root, "beta"), "planted.txt")}'; rm -f '${keep}'; echo done`);
    expect(await readdir(stickHome(root, "beta"))).toEqual(["keep.txt"]);
    expect(readFileSync(keep, "utf8")).toBe("keep");
  });

  it("a file operation cannot follow a link from one Stick's folder into another's", async () => {
    await handleRequest(root, { id: "1", op: "write", stickId: "beta", path: "secret.txt", content: "beta-secret" });
    await run(root, "alpha", `ln -s '${join(stickHome(root, "beta"), "secret.txt")}' link.txt; echo done`);
    const reply: SandboxReply = await handleRequest(root, { id: "2", op: "read", stickId: "alpha", path: "link.txt" });
    expect(reply.ok).toBe(false);
  });

  it("a command cannot signal the helper, and cannot delete or replace the socket in its root-owned folder", async () => {
    const socketDir = join(root, "run");
    await mkdir(socketDir, { mode: 0o755 });
    const socket = join(socketDir, "sandbox.sock");
    await writeFile(socket, "placeholder");
    const result = await run(
      root,
      "alpha",
      `kill -0 ${process.pid}; echo signal=$?; rm -f '${socket}'; echo removed=$?; test -e '${socket}' && echo still-there`,
    );
    expect(result.stdout).toContain("signal=1");
    expect(result.stdout).toContain("removed=1");
    expect(result.stdout).toContain("still-there");
    expect((await stat(socket)).isFile()).toBe(true);
  });

  it("a background job started with setsid is killed when its command ends", async () => {
    const marker = "7654323";
    const uid = registry().uidFor("alpha");
    const result = await run(root, "alpha", `setsid sleep ${marker} & echo started`);
    expect(result.stdout).toContain("started");
    expect(sleepersWithMarker(marker)).toEqual([]);
    expect(processesOwnedBy(uid)).toEqual([]);
  });

  it("a command that times out leaves none of its processes behind, setsid or not", async () => {
    const marker = "7654324";
    const uid = registry().uidFor("alpha");
    const result = await run(root, "alpha", `setsid sleep ${marker} & sleep 30`, 300);
    expect(result.timedOut).toBe(true);
    expect(sleepersWithMarker(marker)).toEqual([]);
    expect(processesOwnedBy(uid)).toEqual([]);
  });

  it("a folder made before the Stick had its own uid is handed to that uid on first use", async () => {
    const home = stickHome(root, "legacy");
    await mkdir(join(home, "notes"), { recursive: true });
    await writeFile(join(home, "notes", "old.txt"), "old");
    const uid = registry().uidFor("legacy");
    await handleRequest(root, { id: "1", op: "list", stickId: "legacy" });
    expect((await stat(home)).uid).toBe(uid);
    expect((await stat(join(home, "notes", "old.txt"))).uid).toBe(uid);
  });
});
