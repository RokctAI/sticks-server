// The same allowed websites for jobs that do not run in a microVM (queue item 84; rest of item 66). A job falls back to
// the per-uid sandbox when the server has no KVM, the probe VM did not boot, or VM networking broke on this host.
// Before this, such a job got no proxy at all: it could reach any address, the engine on localhost included, whatever
// its Stick's list said. Now the fallback holds it to the same list as a VM job (Ray 2026-12-18: a blocked site stays
// blocked until the owner taps Allow; no answer is never a yes):
//
// - The list has "*" (no list was sent: STICKS_JOB_SITES=any, or an older engine): nothing changes, the job reaches
//   any site as before. This is the only way the list is turned off.
// - The helper runs as root (production): the job's own proxy (vm-proxy.ts, the same one VM jobs use) listens on
//   127.0.0.1, and a firewall chain for the Stick's uid lets that uid reach only that proxy's port. Everything else
//   the uid sends is rejected: other sites, other local ports, IPv6. The proxy lets through only listed hosts on
//   80/443 and never a private address, and it reports each refused host, so the owner gets the same card.
// - The helper does not run as root (a developer machine, CI): there is no uid to hold to a list, so the job runs in a
//   network namespace of its own with no network at all. Listed sites are not reachable either; the job is told so.
// - Neither can be set up: the job does not run. It is never run with an open network instead.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { startVmProxy } from "./vm-proxy.js";

export type WallRun = (argv: string[]) => Promise<{ code: number | null }>;

/** Runs a firewall or probe command as the helper, with a plain PATH. Never throws: a missing tool is code null. */
export const runQuiet: WallRun = (argv) =>
  new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      stdio: "ignore",
      env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
  });

/** How a fallback job reaches the web. */
export type JobWall =
  /** No list: any site, as before the lists. */
  | { kind: "open" }
  /** Held to its list through its own proxy; `env` points the job's tools at it. */
  | { kind: "proxy"; env: Record<string, string>; refused: Set<string>; close: () => Promise<void> }
  /** No network at all: the command runs behind `prefix`. */
  | { kind: "offline"; prefix: string[]; note: string; close: () => Promise<void> }
  /** The job cannot be held to its list here, so it does not run. */
  | { kind: "refused"; note: string };

/** The note a job that ran with no network ends with. */
export const OFFLINE_NOTE =
  "Note: this computer cannot hold a job to its allowed websites, so the job ran with no network. Websites on the list were not reachable either.\n";
/** Why a job did not run at all. */
export const REFUSED_NOTE =
  "This computer cannot hold a job to its allowed websites right now, so the job did not run. Tell your owner; do not try another way around it.\n";

/** The firewall chain for one Stick's uid. Names stay under iptables' 28-character limit. */
export function chainFor(uid: number): string {
  return `STICKS-JOB-${uid}`;
}

/** True when the host has IPv6 addresses: then the uid's IPv6 traffic must be rejected too, or the wall has a hole. */
export function ipv6Up(read: (path: string) => string = (path) => readFileSync(path, "utf8")): boolean {
  try {
    return read("/proc/net/if_inet6").trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * The firewall steps that hold `uid` to the proxy on 127.0.0.1:`port`. With no port the uid reaches nothing. The jump
 * from OUTPUT is added once and stays; the chain's contents change per job (a Stick's jobs run one at a time).
 */
export function wallSteps(uid: number, port: number | undefined, v6: boolean): { argv: string[]; mayFail?: true }[] {
  const chain = chainFor(uid);
  const steps: { argv: string[]; mayFail?: true }[] = [];
  for (const tool of v6 ? ["iptables", "ip6tables"] : ["iptables"]) {
    steps.push({ argv: [tool, "-w", "-N", chain], mayFail: true });
    steps.push({ argv: [tool, "-w", "-F", chain] });
    if (tool === "iptables" && port !== undefined) {
      steps.push({ argv: [tool, "-w", "-A", chain, "-o", "lo", "-p", "tcp", "-d", "127.0.0.1", "--dport", String(port), "-j", "ACCEPT"] });
    }
    steps.push({ argv: [tool, "-w", "-A", chain, "-j", "REJECT"] });
  }
  return steps;
}

/** The OUTPUT jump for the uid's chain, as check (-C) and insert (-I) commands. */
function jumpArgs(tool: string, flag: "-C" | "-I", uid: number): string[] {
  return [tool, "-w", flag, "OUTPUT", ...(flag === "-I" ? ["1"] : []), "-m", "owner", "--uid-owner", String(uid), "-j", chainFor(uid)];
}

/** Sets the uid's chain to the given steps and makes sure OUTPUT jumps to it. False if any required step failed. */
async function applyWall(uid: number, port: number | undefined, run: WallRun, v6: boolean): Promise<boolean> {
  for (const step of wallSteps(uid, port, v6)) {
    const { code } = await run(step.argv);
    if (code !== 0 && !step.mayFail) return false;
  }
  for (const tool of v6 ? ["iptables", "ip6tables"] : ["iptables"]) {
    if ((await run(jumpArgs(tool, "-C", uid))).code === 0) continue;
    if ((await run(jumpArgs(tool, "-I", uid))).code !== 0) return false;
  }
  return true;
}

/** After a job: the uid reaches nothing until its next job sets its proxy port again. */
async function closeWall(uid: number, run: WallRun, v6: boolean): Promise<void> {
  await applyWall(uid, undefined, run, v6).catch(() => false);
}

/**
 * Lifts the uid's wall for a job with no list (STICKS_JOB_SITES=any): an empty chain lets everything through, as
 * before the lists. Errors are ignored: a host without the firewall never had a wall for this uid.
 */
async function openWall(uid: number, run: WallRun, v6: boolean): Promise<void> {
  for (const tool of v6 ? ["iptables", "ip6tables"] : ["iptables"]) await run([tool, "-w", "-F", chainFor(uid)]);
}

let offlineWorks: Promise<boolean> | undefined;
/** Whether this user can start a command in a network namespace of its own (unshare -r -n). Probed once. */
function canGoOffline(run: WallRun): Promise<boolean> {
  offlineWorks ??= run(["unshare", "-r", "-n", "/bin/true"]).then(({ code }) => code === 0);
  return offlineWorks;
}

/** For tests: probe again. */
export function resetWallProbe(): void {
  offlineWorks = undefined;
}

export type WallOptions = {
  /** The Stick's uid, when the helper runs as root. */
  uid: number | undefined;
  /** The job's sites, as sitesFrom in helper.ts cleaned them: "*" = any site, [] = no network. */
  sites: readonly string[];
  run?: WallRun;
  v6?: boolean;
};

/** Sets up the wall for one fallback job. The caller runs the job, then calls `close` (proxy and offline kinds). */
export async function wallFor(options: WallOptions): Promise<JobWall> {
  const run = options.run ?? runQuiet;
  const v6 = options.v6 ?? ipv6Up();
  if (options.sites.includes("*")) {
    if (options.uid !== undefined) await openWall(options.uid, run, v6);
    return { kind: "open" };
  }
  if (options.uid === undefined) {
    if (!(await canGoOffline(run))) return { kind: "refused", note: REFUSED_NOTE };
    return { kind: "offline", prefix: ["unshare", "-r", "-n", "--"], note: OFFLINE_NOTE, close: async () => undefined };
  }
  const uid = options.uid;
  const refused = new Set<string>();
  let proxy: Server | undefined;
  if (options.sites.length > 0) {
    proxy = await startVmProxy({ listenHost: "127.0.0.1", port: 0, allow: options.sites, onRefuse: (host) => refused.add(host) });
  }
  const port = proxy ? (proxy.address() as AddressInfo).port : undefined;
  const stopProxy = () => new Promise<void>((resolve) => (proxy ? proxy.close(() => resolve()) : resolve()));
  if (!(await applyWall(uid, port, run, v6))) {
    await stopProxy();
    await closeWall(uid, run, v6);
    console.error(JSON.stringify({ msg: "job wall could not be set up: jobs with a site list do not run outside VMs", uid }));
    return { kind: "refused", note: REFUSED_NOTE };
  }
  const address = port === undefined ? undefined : `http://127.0.0.1:${port}`;
  const env: Record<string, string> = address
    ? { HTTPS_PROXY: address, HTTP_PROXY: address, https_proxy: address, http_proxy: address, ALL_PROXY: address, all_proxy: address }
    : {};
  return {
    kind: "proxy",
    env,
    refused,
    close: async () => {
      await closeWall(uid, run, v6);
      await stopProxy();
    },
  };
}
