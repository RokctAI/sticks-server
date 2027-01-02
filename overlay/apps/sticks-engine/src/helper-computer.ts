// The in-container computer provider (spec 4.6, 11.1 "Docker computers"; brief task 16). It is built from the
// desktop provider, but every command goes to the sandbox helper (task 15) over the helper's unix socket. The
// helper runs it as user `sticks`, inside the Stick's own folder, with its minimal environment. No Docker
// socket and no supervisor are involved. It reports graphical: false (inherited).
import { createConnection } from "node:net";
import { liveScripts } from "./activity.js";
import { DesktopSandboxProvider } from "../../../packages/adapters/src/providers/computer/desktop/desktop-sandbox.ts";
import type {
  AdapterContext,
  CommandRequest,
  ComputerFileEntry,
  ComputerRef,
  PortableFile,
  ProcessEvent,
} from "../../../packages/adapter-kit/src/index.ts";
import type { CommandResult, SandboxRequest } from "../sandbox/helper.js";
import { COMMAND_LIMITS } from "../sandbox/policy.js";

/** A request without its id: the client adds one. Distributes over the union. */
type Body<T> = T extends { id: string } ? Omit<T, "id"> : never;
export type SandboxBody = Body<SandboxRequest>;

let counter = 0;

/** Sends one request to the helper and resolves with its result. Rejects on an error reply or a timeout. */
export function sendToHelper(socketPath: string, body: SandboxBody, timeoutMs = 130_000): Promise<unknown> {
  // Each command the engine waits on counts as a live script for idle (spec 7.6).
  return liveScripts.track(() => sendOnce(socketPath, body, timeoutMs));
}

function sendOnce(socketPath: string, body: SandboxBody, timeoutMs: number): Promise<unknown> {
  const id = `${Date.now()}-${++counter}`;
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("the sandbox helper did not answer in time"));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ ...body, id })}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      socket.end();
      let reply: { id: string; ok: boolean; result?: unknown; error?: string };
      try {
        reply = JSON.parse(buffer.slice(0, newline)) as typeof reply;
      } catch {
        reject(new Error("the sandbox helper sent a reply that is not JSON"));
        return;
      }
      if (reply.id !== id) {
        reject(new Error("the sandbox helper's reply does not match the request"));
        return;
      }
      if (!reply.ok) {
        reject(new Error(reply.error ?? "the sandbox helper refused the request"));
        return;
      }
      resolve(reply.result);
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * How long the client waits for an exec reply: the helper's own limit for this command plus a 10 s grace,
 * so a long command is never cut off by the client before the helper answers.
 */
export function clientTimeoutFor(requestedMs: number | undefined): number {
  const helperMs = Math.min(Math.max(requestedMs ?? COMMAND_LIMITS.timeoutMs, 1), COMMAND_LIMITS.maxTimeoutMs);
  return helperMs + 10_000;
}

/** POSIX single-quote form of one argument: safe for `sh -c`, whatever the argument holds. */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Who a job belongs to, for the VM queue: the tenant's site and whether its plan is Team/Ultra (10 jobs at once), and
 * the websites the Stick's jobs may reach (job-sites.ts). No allowSites = any public site, as before.
 */
export type JobInfo = { tenant?: string; plan?: string; allowSites?: string[] };

/** The line a refused job's output ends with, so the Stick can tell its owner what happened (queue item 66). */
export function refusedSitesNote(sites: readonly string[]): string {
  const these = sites.length === 1 ? "it" : "them";
  return `Blocked: ${sites.join(", ")} ${sites.length === 1 ? "is" : "are"} not on this Stick's allowed websites, so the job could not reach ${these}. Only your owner can allow a website (a card in your chat asks them); do not try another way around it.\n`;
}

/** The names a Stick's own folder has inside its jobs (platform sticks-init), on the server and in upstream's wording. */
const homeNames = (stickId: string): string[] => ["mnt/job/work", `data/home/sticks/${stickId}`, "home/rakazo"];

/**
 * Where a path of a computer really is: the folder (by Stick id) and the path in it. Sticks of one space are given one
 * shared ("team") computer, and upstream names a Stick's files there `bots/<stick id>/...`. Here every Stick has a folder
 * and a uid of its own, so that prefix picks the folder, and a Stick never opens another Stick's. Only `shared/` is one
 * folder for all of them. `caller` is the Stick the call is for. Pure; tested.
 */
export function placeOf(homeKey: string, stored: string, caller?: string): { stickId: string; path: string } {
  let parts = stored.replace(/\\/g, "/").split("/").filter((part) => part && part !== ".");
  let stickId = homeKey;
  if (homeKey.startsWith("team-") && parts[0] !== "shared") {
    const named = parts[0] === "bots" ? parts[1] : undefined;
    if (named && caller && named !== caller) throw new Error("that folder belongs to another Stick");
    stickId = named ?? caller ?? homeKey;
    if (named) parts = parts.slice(2);
  }
  const path = parts.join("/");
  const home = homeNames(stickId).find((name) => path === name || path.startsWith(`${name}/`));
  return { stickId, path: home ? path.slice(home.length + 1) : path };
}

export class HelperComputerProvider extends DesktopSandboxProvider {
  /** Set by the engine once its database is up; without it jobs queue per Stick with the lower-plan limit. */
  jobInfo?: (stickId: string) => Promise<JobInfo>;
  /** Set by the engine: told the sites a job was refused, to log them and ask the owner (job-sites.ts). */
  onRefusedSites?: (stickId: string, sites: string[]) => Promise<unknown>;

  constructor(
    private readonly socketPath: string,
    opts: { root?: string; hostRoots?: string[]; maxFileBytes?: number } = {},
  ) {
    super(opts);
  }

  override async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    if (context.signal.aborted) {
      yield { type: "stderr", data: "command cancelled\n" };
      yield { type: "exit", code: 1 };
      return;
    }
    // A command runs as the Stick, in the Stick's own folder; cwd names a folder inside it.
    let place: ReturnType<typeof placeOf>;
    try {
      const cwd = request.cwd ?? "";
      place = placeOf(computer.botId, cwd, context.botId);
      const outside = cwd.startsWith("/") && /[^/.]/.test(cwd) && !homeNames(place.stickId).some((name) => `${cwd}/`.startsWith(`/${name}/`));
      if (outside || place.path.split("/").includes("..")) throw new Error("cwd must be a folder in your own home, such as work. Without cwd a command starts in your home");
    } catch (error) {
      yield { type: "stderr", data: `${error instanceof Error ? error.message : String(error)}\n` };
      yield { type: "exit", code: 1 };
      return;
    }
    if (request.argv.some((arg) => arg.includes("\0"))) {
      yield { type: "stderr", data: "command rejected\n" };
      yield { type: "exit", code: 1 };
      return;
    }
    const words = request.argv.length ? request.argv.map(shellQuote).join(" ") : "echo ready";
    const command = place.path ? `cd ${shellQuote(`./${place.path}`)} && ${words}` : words;
    let result: CommandResult;
    try {
      const info = this.jobInfo ? await this.jobInfo(place.stickId).catch(() => ({})) : {};
      result = (await sendToHelper(this.socketPath, {
        op: "exec",
        stickId: place.stickId,
        command,
        timeoutMs: request.timeoutMs,
        ...info,
      }, clientTimeoutFor(request.timeoutMs))) as CommandResult;
    } catch (error) {
      yield { type: "stderr", data: `${error instanceof Error ? error.message : String(error)}\n` };
      yield { type: "exit", code: 1 };
      return;
    }
    if (result.stdout) yield { type: "stdout", data: result.stdout };
    if (result.stderr) yield { type: "stderr", data: result.stderr };
    if (result.timedOut) yield { type: "stderr", data: "command timed out\n" };
    const refused = Array.isArray(result.refusedSites) ? result.refusedSites.filter((s) => typeof s === "string") : [];
    if (refused.length) {
      await this.onRefusedSites?.(place.stickId, refused).catch(() => undefined);
      yield { type: "stderr", data: refusedSitesNote(refused) };
    }
    yield { type: "exit", code: result.code ?? 1 };
  }

  // File operations go through the helper too, so they run in the Stick's folder under the helper's checks.
  // Bytes travel as base64, so binary files come back and go in unchanged.

  override async listFiles(
    computer: ComputerRef,
    directory: string,
    context: AdapterContext,
  ): Promise<ComputerFileEntry[]> {
    const relative = directory.replace(/^\/+|\/+$/g, "");
    const place = placeOf(computer.botId, relative, context?.botId);
    const result = (await sendToHelper(this.socketPath, {
      op: "list",
      stickId: place.stickId,
      path: place.path || undefined,
    })) as { entries: { name: string; dir: boolean; size: number }[] };
    return result.entries.map((entry) => ({
      path: relative ? `${relative}/${entry.name}` : entry.name,
      kind: entry.dir ? "dir" : "file",
      size: entry.size,
    }));
  }

  override async readFile(
    computer: ComputerRef,
    filePath: string,
    context?: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    const result = (await sendToHelper(this.socketPath, {
      op: "readBytes",
      ...placeOf(computer.botId, filePath, context?.botId),
    })) as { base64: string };
    const bytes = new Uint8Array(Buffer.from(result.base64, "base64"));
    if (options?.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
      throw new Error(`computer file exceeds ${options.maxBytes} bytes`);
    }
    return bytes;
  }

  override async writeFile(computer: ComputerRef, file: PortableFile, context?: AdapterContext): Promise<void> {
    // The helper cannot set an executable bit; refuse rather than write a file that is not executable.
    if (file.executable) {
      throw new Error("executable files cannot be written through the sandbox helper yet");
    }
    await sendToHelper(this.socketPath, {
      op: "writeBytes",
      ...placeOf(computer.botId, file.path, context?.botId),
      base64: Buffer.from(file.content).toString("base64"),
    });
  }
}
/**
 * The helper provider when the engine is configured for it: STICKS_COMPUTER=helper, with the helper's socket in
 * STICKS_SANDBOX_SOCKET (default /run/sticks/sandbox.sock, the same path the helper listens on). Undefined otherwise.
 * It is a separate switch from SANDBOX_PROVIDER: upstream rejects unknown SANDBOX_PROVIDER values at startup.
 */
export function helperSandboxFromEnv(env: NodeJS.ProcessEnv): HelperComputerProvider | undefined {
  if ((env.STICKS_COMPUTER ?? "").trim() !== "helper") return undefined;
  const socket = (env.STICKS_SANDBOX_SOCKET ?? "").trim() || "/run/sticks/sandbox.sock";
  return new HelperComputerProvider(socket);
}
