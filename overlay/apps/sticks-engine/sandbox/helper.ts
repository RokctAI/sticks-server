// The sandbox helper (spec 4.6, 8.1; brief task 15). A small process that the engine talks to over a unix socket.
// It runs a Stick's shell commands and file operations inside that Stick's own folder, /data/home/sticks/<stick id>,
// with a minimal environment.
//
// Isolation. Run as root (the container entrypoint does this), every Stick gets a uid of its own (uids.ts). Its
// folder is owned by that uid with mode 0700, its commands run under that uid with kernel limits (policy.ts), and
// its file operations run in a child process under that uid (fileop-child.ts). When a command ends, every process
// that uid still has is killed, so a background job cannot outlive the command. Run without root (tests, a
// developer machine) the helper runs everything as its own user and only kills the command's process group.
//
// Protocol: one JSON request per line, one JSON reply per line, matched by `id`.
// Upstream's 0.9.0 fixes this keeps: it never loads code from a Stick's home (it has no import or require
// of anything there), and it never passes on a control token (commands get only policy.minimalEnv).
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, lchown, lstat, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { FILEOP_CHILD_SOURCE } from "./fileop-child.js";
import { OPEN_FILE_SCRIPT } from "./open-file-script.js";
import {
  COMMAND_LIMITS,
  assertNotHidden,
  capOutput,
  commandTouchesSecrets,
  hiddenStatus,
  insideHome,
  minimalEnv,
  safeHiddenRead,
  stickHome,
  stickLimitArgs,
} from "./policy.js";
import { registryFor, type StickUids } from "./uids.js";
import { VmNetworkError, VmQueue, jobsAtOnceForPlan, runInMicroVm, vmSettingsFromEnv, vmWorks } from "./microvm.js";
import { wallFor, type WallRun } from "./job-wall.js";
import { bringHomesApart } from "./own-homes.js";

/** Set once VM networking fails on this host: from then on, jobs that need the network use the per-uid sandbox. */
let vmNetworkBroken = false;

/**
 * Firecracker jobs (microvm.ts) when STICKS_VM=firecracker and a probe VM boots at start; otherwise commands run
 * under the Stick's uid. Set by startHelper.
 */
let vmSettings: ReturnType<typeof vmSettingsFromEnv>;
let vmQueue: VmQueue | undefined;

export type SandboxRequest =
  | { id: string; op: "exec"; stickId: string; command: string; timeoutMs?: number; tenant?: string; plan?: string; allowSites?: string[] }
  | { id: string; op: "read"; stickId: string; path: string }
  | { id: string; op: "write"; stickId: string; path: string; content: string }
  /** Binary-safe: the file's bytes, base64 encoded. */
  | { id: string; op: "readBytes"; stickId: string; path: string }
  | { id: string; op: "writeBytes"; stickId: string; path: string; base64: string }
  | { id: string; op: "list"; stickId: string; path?: string }
  /** Reads a file that came with an email (open-file-script.ts). `page`: show that page of a PDF as a picture. */
  | { id: string; op: "openFile"; stickId: string; base64: string; page?: number; archive?: boolean; entry?: number; first?: number; sheets?: number[]; tenant?: string; plan?: string };

export type SandboxReply = { id: string; ok: true; result: unknown } | { id: string; ok: false; error: string };

export type CommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** True when the time limit ended the command. Its output is what was read by then. */
  timedOut: boolean;
  /** Sites the job asked for that are not on its list, so the proxy refused them (VM jobs and walled fallback jobs). */
  refusedSites?: string[];
};

/** Who a Stick runs as. Undefined when the helper is not root: everything runs as the helper's own user. */
export type Isolation = { uids: StickUids } | undefined;

const MAX_COMMAND_CHARS = 10_000;

/** A job's allowed sites: plain host names only, at most 50. Anything else is dropped. */
function sitesFrom(value: unknown): string[] {
  // No list sent (STICKS_JOB_SITES=any on the engine, or an older engine): any public site, the same reach Stick
  // commands had in the per-uid sandbox. Private networks stay blocked by the proxy. An empty list = no network.
  if (value === undefined) return ["*"];
  if (!Array.isArray(value)) return [];
  return value.filter((s): s is string => typeof s === "string" && (s === "*" || /^(\*\.)?[a-z0-9.-]{1,253}$/i.test(s))).slice(0, 50);
}
/** After a command ends or is killed, the reply goes out after this long even if a job still holds the pipes. */
export const KILL_GRACE_MS = 200;
/** A file operation child that takes longer than this is killed. */
const FILE_OP_TIMEOUT_MS = 30_000;

/** The default isolation for a helper root: per-Stick uids when the helper runs as root, none otherwise. */
export function defaultIsolation(root: string): Isolation {
  if (process.getuid?.() !== 0) return undefined;
  return { uids: registryFor(`${root}.uids.json`) };
}

/** Kills the process group a command was started in. Its leader is the shell, so this reaches every job in it. */
function killGroup(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

/** Every pid whose real uid is `uid`, zombies left out. Reads /proc, so it is Linux-only. */
export function processesOwnedBy(uid: number): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = readFileSync(`/proc/${entry}/status`, "utf8");
      if (/^State:\s+Z/m.test(status)) continue;
      const match = /^Uid:\s+(\d+)/m.exec(status);
      if (match && Number(match[1]) === uid) pids.push(Number(entry));
    } catch {
      // The process ended while it was being read.
    }
  }
  return pids;
}

/** File operation children in flight. A command ending must not kill another request's file operation. */
const fileOpPids = new Set<number>();

/** Kills every process the uid has, whatever session or group it is in. Never the helper: it runs as root. */
export function killProcessesOwnedBy(uid: number): number {
  let killed = 0;
  for (const pid of processesOwnedBy(uid)) {
    if (pid === process.pid || fileOpPids.has(pid)) continue;
    try {
      process.kill(pid, "SIGKILL");
      killed += 1;
    } catch {
      // Gone already.
    }
  }
  return killed;
}

/** What a fallback job's network wall adds to its command (job-wall.ts): proxy settings, or a no-network prefix. */
type CommandWall = { env?: Record<string, string>; prefix?: string[] };

/** Runs one shell command in the Stick's folder with the minimal environment, under a wall-clock limit. */
function runCommand(home: string, command: string, timeoutMs: number, uid: number | undefined, wall: CommandWall = {}) {
  return new Promise<CommandResult>((resolve, reject) => {
    const argv = [
      ...(wall.prefix ?? []),
      ...(uid === undefined
        ? ["/bin/sh", "-c", command]
        : ["/usr/bin/prlimit", ...stickLimitArgs(), "--", "/bin/sh", "-c", command]),
    ];
    // detached: the shell leads its own process group, so the group can be killed as a whole.
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: home,
      env: { ...minimalEnv(home), ...(wall.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      ...(uid === undefined ? {} : { uid, gid: uid }),
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let total = 0;
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      total += chunk.length;
      if (total <= COMMAND_LIMITS.outputBytes * 2) into.push(chunk);
    };
    child.stdout?.on("data", collect(out));
    child.stderr?.on("data", collect(err));

    let settled = false;
    let timedOut = false;
    let exitCode: number | null = null;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = capOutput(Buffer.concat(out).toString("utf8"));
      const stderr = capOutput(Buffer.concat(err).toString("utf8"));
      resolve({
        code: exitCode,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated || stderr.truncated,
        timedOut,
      });
    };
    // Gives the pipes a moment to drain after everything is killed, then replies with what was read.
    const finishSoon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, KILL_GRACE_MS);
    };
    const stopEverything = () => {
      killGroup(child);
      if (uid !== undefined) killProcessesOwnedBy(uid);
    };

    timer = setTimeout(() => {
      timedOut = true;
      stopEverything();
      finishSoon();
    }, timeoutMs);

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    // The shell has exited. Jobs it left behind (background, setsid, or in its group) end now, not later.
    child.on("exit", (code) => {
      exitCode = code;
      stopEverything();
      finishSoon();
    });
    child.on("close", (code) => {
      exitCode = exitCode ?? code;
      finish();
    });
  });
}

/** For tests: the firewall and probe commands the fallback wall runs. Undefined = the real ones. */
let wallRun: WallRun | undefined;
export function setWallRunForTests(run: WallRun | undefined): void {
  wallRun = run;
}

/**
 * Runs a job in the per-uid sandbox, held to its sites (queue item 84, job-wall.ts). Every fallback path goes through
 * here: no VM on this server, VM networking broken, or a VM that could not set up its network.
 */
async function runFallback(home: string, command: string, timeoutMs: number, uid: number | undefined, sites: readonly string[]) {
  const wall = await wallFor({ uid, sites, run: wallRun });
  if (wall.kind === "open") return runCommand(home, command, timeoutMs, uid);
  if (wall.kind === "refused") {
    return { code: 1, stdout: "", stderr: wall.note, truncated: false, timedOut: false } satisfies CommandResult;
  }
  try {
    if (wall.kind === "offline") {
      const result = await runCommand(home, command, timeoutMs, uid, { prefix: wall.prefix });
      return { ...result, stderr: `${result.stderr}${wall.note}` };
    }
    const result = await runCommand(home, command, timeoutMs, uid, { env: wall.env });
    return wall.refused.size ? { ...result, refusedSites: [...wall.refused] } : result;
  } finally {
    await wall.close();
  }
}

/** Runs a file operation in a child process: as the Stick's uid when isolated, otherwise as the helper's user. */
function runFileOp(
  home: string,
  uid: number | undefined,
  body: { op: "read" | "write" | "list"; path?: string; base64?: string; whole?: boolean },
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", FILEOP_CHILD_SOURCE], {
      cwd: home,
      env: minimalEnv(home),
      stdio: ["pipe", "pipe", "pipe"],
      ...(uid === undefined ? {} : { uid, gid: uid }),
    });
    const out: Buffer[] = [];
    if (child.pid !== undefined) fileOpPids.add(child.pid);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.resume();
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("the file operation took too long"));
    }, FILE_OP_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      if (child.pid !== undefined) fileOpPids.delete(child.pid);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (child.pid !== undefined) fileOpPids.delete(child.pid);
      let reply: { ok: boolean; result?: unknown; error?: string };
      try {
        reply = JSON.parse(Buffer.concat(out).toString("utf8")) as typeof reply;
      } catch {
        reject(new Error("file operation failed"));
        return;
      }
      if (!reply.ok) reject(new Error(reply.error ?? "file operation failed"));
      else resolve(reply.result);
    });
    child.stdin.end(JSON.stringify({ ...body, home }));
  });
}

/** Makes the Stick's folder (and the root above it) exist, owned by the Stick's uid when isolated. */
async function ensureHome(root: string, home: string, uid: number | undefined): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  if (uid === undefined) return;
  // Traversable by others but not listable: no Stick can see the names of the other Sticks' folders.
  await chmod(root, 0o711);
  const info = await lstat(home);
  if (info.uid !== uid) await ownTree(home, uid);
  await chmod(home, 0o700);
}

/** Gives a folder tree to a uid. Used once, for folders made before the Stick had its own uid. */
async function ownTree(dir: string, uid: number): Promise<void> {
  await lchown(dir, uid, uid);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await ownTree(path, uid);
    else await lchown(path, uid, uid);
  }
}

/** Commands of one Stick run one at a time, so a timeout can kill the Stick's processes without touching another run. */
const stickQueues = new Map<string, Promise<unknown>>();
function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = stickQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  const tail = next.catch(() => undefined);
  stickQueues.set(key, tail);
  void tail.then(() => {
    if (stickQueues.get(key) === tail) stickQueues.delete(key);
  });
  return next;
}

/** Reads a file inside the Stick's folder, with the limits and checks every read uses. */
async function readInside(home: string, uid: number | undefined, requested: string, whole = false): Promise<Buffer> {
  assertNotHidden(requested, "read");
  insideHome(home, requested);
  const reply = (await runFileOp(home, uid, { op: "read", path: requested, whole })) as { base64: string };
  return Buffer.from(reply.base64, "base64");
}

/** Writes a file inside the Stick's folder. Refuses symlinks and any path that leaves the folder. */
async function writeInside(home: string, uid: number | undefined, requested: string, data: Buffer, whole = false): Promise<void> {
  assertNotHidden(requested, "write");
  insideHome(home, requested);
  await runFileOp(home, uid, { op: "write", path: requested, base64: data.toString("base64"), whole });
}

/** The largest file the helper opens. The engine checks first (src/open-file.ts); a request over it is dropped. */
export const OPEN_FILE_BYTES = 20 * 1024 * 1024;
const OPEN_FILE_TIMEOUT_MS = 30_000;
/** Address space for reading one file: a file made to fill the memory ends its own reader and nothing else. */
const OPEN_FILE_COMMAND = "ulimit -v 1572864; exec python3 -I open.py";

/** What the reader is asked for: whole numbers from 1 on, and nothing else of the request. */
function openFileAsk(request: Extract<SandboxRequest, { op: "openFile" }>): Record<string, unknown> {
  const number = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;
  const sheets = Array.isArray(request.sheets) ? request.sheets.filter(number).slice(0, 3) : [];
  return {
    ...(number(request.page) ? { page: request.page } : {}),
    ...(request.archive === true ? { archive: true } : {}),
    ...(number(request.entry) ? { entry: request.entry } : {}),
    ...(number(request.first) ? { first: request.first } : {}),
    ...(sheets.length ? { sheets } : {}),
  };
}

/**
 * Reads a stranger's file in a scratch folder of its own, never in the Stick's: as a uid that owns nothing else, with no
 * network, and gone afterwards, whatever came of it. Nothing of the file stays on the Stick's computer, because another
 * person who works with the same Stick may not read that mailbox.
 */
async function openFile(root: string, request: Extract<SandboxRequest, { op: "openFile" }>, isolation: Isolation | null): Promise<unknown> {
  stickHome(root, request.stickId);
  const data = Buffer.from(request.base64, "base64");
  if (!data.byteLength || data.byteLength > OPEN_FILE_BYTES) throw new Error("the file is empty or too large");
  // ":" can't stand in a Stick's id, so no Stick ever gets this uid.
  const reader = `${request.stickId}:files`;
  const uid = isolation?.uids.uidFor(reader);
  const place = `${root}.open`;
  await mkdir(place, { recursive: true, mode: 0o711 });
  await chmod(place, 0o711);
  return oneAtATime(`${root}\0${reader}`, async () => {
    const dir = await mkdtemp(join(place, "file-"));
    try {
      await writeFile(join(dir, "file"), data, { mode: 0o600 });
      await writeFile(join(dir, "open.py"), OPEN_FILE_SCRIPT, { mode: 0o600 });
      await writeFile(join(dir, "ask.json"), JSON.stringify(openFileAsk(request)), { mode: 0o600 });
      if (uid !== undefined) await ownTree(dir, uid);
      const result: CommandResult =
        vmSettings && vmQueue
          ? await vmQueue.run(request.tenant ?? request.stickId, jobsAtOnceForPlan(request.plan), () => runInMicroVm(vmSettings!, dir, OPEN_FILE_COMMAND, OPEN_FILE_TIMEOUT_MS, uid, undefined, []))
          : await runFallback(dir, OPEN_FILE_COMMAND, OPEN_FILE_TIMEOUT_MS, uid, []);
      if (result.timedOut) return { answer: { problem: "too_big" }, pictures: [] };
      // Read back as that uid, so a link left in the folder reaches nothing.
      const made = (name: string) => runFileOp(dir, uid, { op: "read", path: name }) as Promise<{ base64: string }>;
      let answer: { pictures?: unknown };
      try {
        answer = JSON.parse(Buffer.from((await made("answer.json")).base64, "base64").toString("utf8")) as typeof answer;
      } catch {
        // Killed at a cap (memory, time) gives no answer. A missing tool does neither: say so in the log.
        if (result.code === 127 || /No such file|not found|ModuleNotFound/.test(result.stderr)) throw new Error(`files can't be opened here: ${result.stderr.trim().slice(-200)}`);
        if (result.code === 1 && result.stderr.startsWith("This computer cannot hold")) throw new Error("files can't be opened here: no network wall");
        return { answer: { problem: "too_big" }, pictures: [] };
      }
      const names = Array.isArray(answer.pictures) ? answer.pictures.filter((n): n is string => typeof n === "string" && /^(page|picture)-\d+\.[a-z]{3,4}$/.test(n)).slice(0, 3) : [];
      const pictures: string[] = [];
      for (const name of names) pictures.push((await made(name)).base64);
      return { answer, pictures };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

/** Runs one request. Every failure becomes an error reply; nothing is thrown to the socket. */
export async function handleRequest(
  root: string,
  request: SandboxRequest,
  /** null: no per-Stick uids, as when the helper is not root (tests pass it to try that path as root). */
  isolation: Isolation | null = defaultIsolation(root),
): Promise<SandboxReply> {
  try {
    if (request.op === "openFile") return { id: request.id, ok: true, result: await openFile(root, request, isolation) };
    const home = stickHome(root, request.stickId);
    const uid = isolation?.uids.uidFor(request.stickId);
    await ensureHome(root, home, uid);
    switch (request.op) {
      case "exec": {
        if (typeof request.command !== "string" || request.command.length === 0 || request.command.length > MAX_COMMAND_CHARS) {
          throw new Error("bad command");
        }
        if (commandTouchesSecrets(request.command)) throw new Error("hidden files are not available to a Stick");
        const requested = request.timeoutMs ?? COMMAND_LIMITS.timeoutMs;
        const timeoutMs = Math.min(Math.max(requested, 1), COMMAND_LIMITS.maxTimeoutMs);
        const key = `${root}\0${request.stickId}`;
        const vm = vmSettings;
        const queue = vmQueue;
        const sites = sitesFrom(request.allowSites);
        const result = await oneAtATime(key, () =>
          vm && queue && !(vmNetworkBroken && sites.length > 0)
            ? queue
                .run(request.tenant ?? request.stickId, jobsAtOnceForPlan(request.plan), () =>
                  runInMicroVm(vm, home, request.command, timeoutMs, uid, undefined, sites),
                )
                .catch((error: unknown) => {
                  // A job must never fail because VM networking is broken: run it in the per-uid sandbox instead,
                  // held to the same sites (queue item 84).
                  if (!(error instanceof VmNetworkError)) throw error;
                  vmNetworkBroken = true;
                  console.error(JSON.stringify({ msg: "VM network setup failed; network jobs use the per-uid sandbox", error: error.message }));
                  return runFallback(home, request.command, timeoutMs, uid, sites);
                })
            : runFallback(home, request.command, timeoutMs, uid, sites),
        );
        if ((result as CommandResult).refusedSites?.length) {
          console.log(JSON.stringify({ msg: "job sites refused", stick: request.stickId, sites: (result as CommandResult).refusedSites }));
        }
        return { id: request.id, ok: true, result };
      }
      case "read": {
        const bytes = await readInside(home, uid, request.path);
        const content =
          hiddenStatus(request.path) === "allowed"
            ? safeHiddenRead(request.path.split("/").pop() ?? "", bytes)
            : bytes.toString("utf8");
        return { id: request.id, ok: true, result: { content } };
      }
      case "readBytes": {
        if (hiddenStatus(request.path) === "allowed") throw new Error("read this hidden file as text");
        const bytes = await readInside(home, uid, request.path, true);
        return { id: request.id, ok: true, result: { base64: bytes.toString("base64") } };
      }
      case "write": {
        await writeInside(home, uid, request.path, Buffer.from(request.content, "utf8"));
        return { id: request.id, ok: true, result: { bytes: Buffer.byteLength(request.content, "utf8") } };
      }
      case "writeBytes": {
        const data = Buffer.from(request.base64, "base64");
        await writeInside(home, uid, request.path, data, true);
        return { id: request.id, ok: true, result: { bytes: data.byteLength } };
      }
      case "list": {
        if (request.path) {
          assertNotHidden(request.path, "read");
          insideHome(home, request.path);
        }
        const reply = (await runFileOp(home, uid, { op: "list", path: request.path })) as {
          entries: { name: string; dir: boolean; size: number }[];
        };
        // Hidden entries are left out, except allowed files.
        const entries = reply.entries.filter(
          (entry) => !entry.name.startsWith(".") || (!entry.dir && hiddenStatus(entry.name) === "allowed"),
        );
        return { id: request.id, ok: true, result: { entries } };
      }
      default:
        throw new Error("unknown operation");
    }
  } catch (error) {
    return { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const MAX_LINE_BYTES = 2 * 1024 * 1024;
/** A file to open may be longer: its bytes in base64, and room for the rest of the request. */
const MAX_OPEN_FILE_LINE = Math.ceil(OPEN_FILE_BYTES / 3) * 4 + 4096;
/** And a whole file to write on a Stick's computer (fileop-child.ts, MAX_WHOLE_BYTES). */
const MAX_WRITE_LINE = Math.ceil((10 * 1024 * 1024) / 3) * 4 + 4096;
const longestLine = (start: string): number => (start.startsWith('{"op":"openFile"') ? MAX_OPEN_FILE_LINE : start.startsWith('{"op":"writeBytes"') ? MAX_WRITE_LINE : MAX_LINE_BYTES);

function serveConnection(root: string, socket: Socket) {
  // Kept in the pieces it came in: a long line isn't copied or searched again with every piece.
  let parts: string[] = [];
  let length = 0;
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    let newline = chunk.indexOf("\n");
    if (newline < 0) {
      parts.push(chunk);
      length += chunk.length;
    }
    if (length > MAX_LINE_BYTES && length > longestLine(parts[0]!)) {
      socket.destroy();
      return;
    }
    while (newline >= 0) {
      const line = parts.join("") + chunk.slice(0, newline);
      parts = [];
      chunk = chunk.slice(newline + 1);
      length = chunk.length;
      newline = chunk.indexOf("\n");
      if (newline < 0 && chunk) parts.push(chunk);
      void (async () => {
        let reply: SandboxReply;
        try {
          const request = JSON.parse(line) as SandboxRequest;
          reply = await handleRequest(root, request);
        } catch {
          reply = { id: "", ok: false, error: "malformed request" };
        }
        if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
      })();
    }
  });
  socket.on("error", () => socket.destroy());
}

/**
 * Listens on a unix socket. Owner only: the socket is created with umask 0177, so it is 0600 from the start, and
 * chmod 0600 is applied after. The socket's directory must be owned by root (the entrypoint does this), so no
 * Stick's uid can delete the socket or put another one in its place.
 */
export async function startHelper(options: { root: string; socketPath: string }): Promise<Server> {
  const wanted = vmSettingsFromEnv();
  if (wanted && (await vmWorks(wanted))) {
    vmSettings = wanted;
    vmQueue = new VmQueue(wanted);
    console.log(JSON.stringify({ msg: "Stick jobs run in Firecracker microVMs", max: wanted.maxVms }));
  } else if (wanted) {
    console.error(JSON.stringify({ msg: "Firecracker probe VM did not boot: Stick jobs stay in the per-uid sandbox" }));
  }
  // A file that was being opened when the helper last stopped.
  await rm(`${options.root}.open`, { recursive: true, force: true });
  const uids = defaultIsolation(options.root)?.uids;
  const moved = await bringHomesApart(options.root, async (home, stickId) => {
    if (uids) await ownTree(home, uids.uidFor(stickId));
  });
  if (moved) console.log(JSON.stringify({ msg: "files moved from shared homes to the Sticks' own folders", moved }));
  await mkdir(dirname(options.socketPath), { recursive: true });
  await unlink(options.socketPath).catch(() => undefined);
  const server = createServer((socket) => serveConnection(options.root, socket));
  const previousUmask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.socketPath, () => resolve());
    });
  } finally {
    process.umask(previousUmask);
  }
  await chmod(options.socketPath, 0o600);
  return server;
}
