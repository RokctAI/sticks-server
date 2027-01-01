// Firecracker microVM jobs (Ray 2026-12-12: "do it"; shared-engine rulings 2026-12-07). With STICKS_VM=firecracker
// the helper runs each `exec` in its own throwaway microVM instead of under the Stick's uid on the shared kernel:
//
//   1. The Stick's folder is copied into a fresh ext4 job drive (mkfs.ext4 -d, no root needed), with the command.
//   2. Firecracker boots a small kernel with a shared read-only root drive and that job drive. No network device,
//      no engine volume, no secrets: the VM sees only the job drive. Hard caps: 1 vCPU, 512 MiB RAM, drive size.
//   3. The guest's init (platform image: /sbin/sticks-init) runs the command as an unprivileged user under a time
//      limit, writes stdout/stderr/exit code next to the work folder, syncs and powers off.
//   4. The helper reads the drive back with debugfs (no mount, no root), replaces the Stick's folder with the work
//      folder as the Stick's own uid, and deletes the drive. The VM is gone; nothing it did outlives the job.
//
// Reads, writes and listings of the Stick's folder stay on the host under the Stick's uid (fileop-child.ts): no
// Stick code runs for them, so they need no VM.
//
// Capacity: one VM per 0.5 GB spare RAM (STICKS_VM_RAM_PER_JOB_MB), never more than STICKS_VM_MAX at once, and at
// most `jobsAtOnce` per tenant (lower plans 2, Team/Ultra 10). Extra jobs wait in a queue.
import { spawn } from "node:child_process";
import { freemem } from "node:os";
import { lstat, mkdtemp, mkdir, readFile, rm, writeFile, cp } from "node:fs/promises";
import { join } from "node:path";
import { capOutput } from "./policy.js";
import type { CommandResult } from "./helper.js";
import { startVmProxy } from "./vm-proxy.js";

/** The job's network could not be set up on this host (no tun device, no NET_ADMIN...). No VM was started. */
export class VmNetworkError extends Error {
  constructor(detail: string) {
    super(`could not set up the job's network: ${detail}`);
  }
}

/** Port of each job's proxy on the host side of its tap. */
export const VM_PROXY_PORT = 3128;
const usedSlots = new Set<number>();
function takeSlot(): number {
  for (let n = 1; n < 255; n += 1) {
    if (!usedSlots.has(n)) {
      usedSlots.add(n);
      return n;
    }
  }
  throw new Error("no free VM network slot");
}

/** Addresses of a job's tap: host 169.254.200+ side .1, guest .2, a /30 per job. */
export function tapAddresses(slot: number) {
  const base = slot * 4;
  const third = 200 + Math.floor(base / 256);
  const fourth = base % 256;
  return { host: `169.254.${third}.${fourth + 1}`, guest: `169.254.${third}.${fourth + 2}`, dev: `sticksvm${slot}` };
}

export type VmSettings = {
  firecracker: string;
  kernel: string;
  rootfs: string;
  workDir: string;
  vcpus: number;
  memMib: number;
  driveMib: number;
  maxVms: number;
  ramPerJobMib: number;
  /** The uid Firecracker itself runs as (has /dev/kvm through its group). Never a Stick uid, never root. */
  vmUid: number | undefined;
  /** Firecracker's group: the group that owns /dev/kvm in the engine image (kvm, 990). */
  vmGid: number | undefined;
};

export function vmSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): VmSettings | undefined {
  if (env.STICKS_VM !== "firecracker") return undefined;
  const num = (name: string, fallback: number) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    firecracker: env.STICKS_VM_FIRECRACKER ?? "/usr/local/bin/firecracker",
    kernel: env.STICKS_VM_KERNEL ?? "/opt/sticks-vm/vmlinux",
    rootfs: env.STICKS_VM_ROOTFS ?? "/opt/sticks-vm/rootfs.ext4",
    workDir: env.STICKS_VM_WORK ?? "/run/sticks/vm",
    vcpus: num("STICKS_VM_VCPUS", 1),
    memMib: num("STICKS_VM_MEM_MIB", 512),
    driveMib: num("STICKS_VM_DRIVE_MIB", 1024),
    maxVms: num("STICKS_VM_MAX", 6),
    ramPerJobMib: num("STICKS_VM_RAM_PER_JOB_MB", 512),
    vmUid: env.STICKS_VM_UID ? Number(env.STICKS_VM_UID) : undefined,
    vmGid: env.STICKS_VM_UID ? Number(env.STICKS_VM_GID ?? 990) : undefined,
  };
}

/** Jobs at once per tenant (Ray 2026-12-07): lower plans 2, Team/Ultra 10. */
export function jobsAtOnceForPlan(plan: string | undefined): number {
  const name = (plan ?? "").toLowerCase();
  return name.includes("team") || name.includes("ultra") ? 10 : 2;
}

/** A FIFO gate: a job starts when the server has room and its tenant is under its limit. */
export class VmQueue {
  private running = 0;
  private perTenant = new Map<string, number>();
  private waiting: { tenant: string; limit: number; start: () => void }[] = [];
  constructor(
    private readonly settings: Pick<VmSettings, "maxVms" | "ramPerJobMib">,
    private readonly spareMib: () => number = () => Math.floor(freemem() / (1024 * 1024)),
  ) {}

  private fits(tenant: string, limit: number): boolean {
    if (this.running >= this.settings.maxVms) return false;
    if ((this.perTenant.get(tenant) ?? 0) >= limit) return false;
    // The first VM always may start; after that each one needs its share of spare RAM.
    return this.running === 0 || this.spareMib() >= this.settings.ramPerJobMib;
  }

  private pump() {
    for (let i = 0; i < this.waiting.length; ) {
      const next = this.waiting[i]!;
      if (this.fits(next.tenant, next.limit)) {
        this.waiting.splice(i, 1);
        next.start();
      } else i += 1;
    }
  }

  async run<T>(tenant: string, limit: number, job: () => Promise<T>): Promise<T> {
    await new Promise<void>((resolve) => {
      const start = () => {
        this.running += 1;
        this.perTenant.set(tenant, (this.perTenant.get(tenant) ?? 0) + 1);
        resolve();
      };
      if (this.waiting.length === 0 && this.fits(tenant, limit)) start();
      else this.waiting.push({ tenant, limit, start });
    });
    try {
      return await job();
    } finally {
      this.running -= 1;
      const left = (this.perTenant.get(tenant) ?? 1) - 1;
      if (left <= 0) this.perTenant.delete(tenant);
      else this.perTenant.set(tenant, left);
      this.pump();
    }
  }

  get stats() {
    return { running: this.running, waiting: this.waiting.length };
  }
}

/** The VM's Firecracker config: no network interface, read-only shared root, one job drive. */
export function firecrackerConfig(settings: VmSettings, jobDrive: string, tap?: ReturnType<typeof tapAddresses>) {
  const ip = tap ? ` ip=${tap.guest}::${tap.host}:255.255.255.252::eth0:off` : "";
  return {
    "boot-source": {
      kernel_image_path: settings.kernel,
      boot_args: `console=ttyS0 reboot=k panic=1 pci=off quiet init=/sbin/sticks-init${ip}`,
    },
    drives: [
      { drive_id: "root", path_on_host: settings.rootfs, is_root_device: true, is_read_only: true },
      { drive_id: "job", path_on_host: jobDrive, is_root_device: false, is_read_only: false },
    ],
    "machine-config": { vcpu_count: settings.vcpus, mem_size_mib: settings.memMib, smt: false },
    // No network unless the job has allowed sites; then one tap that reaches only the job's proxy.
    "network-interfaces": tap ? [{ iface_id: "eth0", host_dev_name: tap.dev }] : [],
  };
}

type Run = (argv: string[], options?: { uid?: number; gid?: number; timeoutMs?: number }) => Promise<{ code: number | null; timedOut: boolean }>;

const run: Run = (argv, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      stdio: "ignore",
      env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
      ...(options.uid === undefined ? {} : { uid: options.uid, gid: options.gid ?? options.uid }),
    });
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, options.timeoutMs)
      : undefined;
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut });
    });
  });

/** Boot + shutdown allowance on top of the command's own limit. */
export const VM_OVERHEAD_MS = 20_000;

/**
 * Runs one command in a throwaway microVM over a copy of the Stick's folder, then writes the folder back.
 * `stickUid` is the Stick's host uid (undefined when the helper is not root, e.g. tests).
 */
export async function runInMicroVm(
  settings: VmSettings,
  home: string,
  command: string,
  timeoutMs: number,
  stickUid: number | undefined,
  runner: Run = run,
  allowSites: readonly string[] = [],
): Promise<CommandResult> {
  await mkdir(settings.workDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(settings.workDir, "job-"));
  const slot = allowSites.length > 0 ? takeSlot() : undefined;
  const tap = slot === undefined ? undefined : tapAddresses(slot);
  let proxy: Awaited<ReturnType<typeof startVmProxy>> | undefined;
  /** Hosts the proxy refused because they are not on the job's list (queue item 66). */
  const refused = new Set<string>();
  try {
    if (tap) {
      const owner = settings.vmUid === undefined ? [] : ["user", String(settings.vmUid)];
      const steps = [
        ["ip", "tuntap", "add", "dev", tap.dev, "mode", "tap", ...owner],
        ["ip", "addr", "add", `${tap.host}/30`, "dev", tap.dev],
        ["ip", "link", "set", tap.dev, "up"],
        // The guest reaches the proxy port on its tap and nothing else: no forwarding, no other host port.
        ["iptables", "-I", "INPUT", "-i", tap.dev, "-j", "DROP"],
        ["iptables", "-I", "INPUT", "-i", tap.dev, "-p", "tcp", "-d", tap.host, "--dport", String(VM_PROXY_PORT), "-j", "ACCEPT"],
        ["iptables", "-I", "FORWARD", "-i", tap.dev, "-j", "DROP"],
      ];
      for (const step of steps) {
        if ((await runner(step)).code !== 0) throw new VmNetworkError(step.slice(0, 3).join(" "));
      }
      proxy = await startVmProxy({ listenHost: tap.host, port: VM_PROXY_PORT, allow: allowSites, onRefuse: (host) => refused.add(host) });
    }
    const stage = join(dir, "stage");
    await mkdir(join(stage, "job"), { recursive: true });
    await cp(home, join(stage, "work"), { recursive: true, verbatimSymlinks: true, filter: (src) => !src.endsWith("/.browser") });
    await writeFile(join(stage, "job", "command"), command);
    await writeFile(join(stage, "job", "timeout"), String(Math.ceil(timeoutMs / 1000)));
    if (tap) await writeFile(join(stage, "job", "proxy"), `http://${tap.host}:${VM_PROXY_PORT}`);
    const drive = join(dir, "job.ext4");
    const made = await runner(["mkfs.ext4", "-q", "-F", "-E", "root_owner=0:0", "-d", stage, drive, `${settings.driveMib}M`]);
    if (made.code !== 0) throw new Error("could not make the job drive (the Stick's folder may be over the size cap)");
    await rm(stage, { recursive: true, force: true });
    const config = join(dir, "vm.json");
    await writeFile(config, JSON.stringify(firecrackerConfig(settings, drive, tap)));
    if (settings.vmUid !== undefined) await run(["chown", "-R", `${settings.vmUid}:${settings.vmGid ?? settings.vmUid}`, dir]);

    const vm = await runner([settings.firecracker, "--no-api", "--config-file", config, "--id", dir.split("-").pop()!], {
      uid: settings.vmUid,
      // Firecracker must run in the kvm group: /dev/kvm is root:kvm 0660 (the first live probe failed with gid=uid).
      gid: settings.vmGid,
      timeoutMs: timeoutMs + VM_OVERHEAD_MS,
    });

    const out = join(dir, "out");
    await mkdir(out);
    await runner(["debugfs", "-R", `rdump /job ${out}`, drive]);
    await runner(["debugfs", "-R", `rdump /work ${out}`, drive]);
    const read = async (name: string) => readFile(join(out, "job", name), "utf8").catch(() => "");
    const codeText = (await read("code")).trim();
    const stdout = capOutput(await read("stdout"));
    const stderr = capOutput(await read("stderr"));
    const timedOut = vm.timedOut || codeText === "137" || codeText === "124";

    // Write the work folder back as the Stick itself: it can only touch its own folder. Only from a VM that came to its
    // end: one that was killed left its drive half written, and the Stick's files must not be replaced by less than all.
    const whole = codeText !== "" && (await lstat(join(out, "work")).catch(() => undefined))?.isDirectory() === true;
    if (whole) {
      const back = (argv: string[]) => runner(argv, { uid: stickUid });
      if (stickUid !== undefined) {
        // Only this Stick may read the copy: the job folder is passable (0711), the work copy is the Stick's own.
        await run(["chmod", "711", dir, out]);
        await run(["chown", "-R", `${stickUid}:${stickUid}`, join(out, "work")]);
      }
      await back(["find", home, "-mindepth", "1", "-maxdepth", "1", "!", "-name", ".browser", "-exec", "rm", "-rf", "{}", "+"]);
      await back(["cp", "-a", "--no-preserve=ownership", `${join(out, "work")}/.`, home]);
    }

    return {
      code: codeText === "" ? null : Number(codeText),
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: stdout.truncated || stderr.truncated,
      timedOut,
      ...(refused.size ? { refusedSites: [...refused].slice(0, 20) } : {}),
    };
  } finally {
    proxy?.close();
    if (tap) {
      await runner(["iptables", "-D", "INPUT", "-i", tap.dev, "-p", "tcp", "-d", tap.host, "--dport", String(VM_PROXY_PORT), "-j", "ACCEPT"]).catch(() => undefined);
      await runner(["iptables", "-D", "INPUT", "-i", tap.dev, "-j", "DROP"]).catch(() => undefined);
      await runner(["iptables", "-D", "FORWARD", "-i", tap.dev, "-j", "DROP"]).catch(() => undefined);
      await runner(["ip", "link", "del", tap.dev]).catch(() => undefined);
    }
    if (slot !== undefined) usedSlots.delete(slot);
    await rm(dir, { recursive: true, force: true });
  }
}

/** Boots one VM with `echo ok` in a scratch folder. The helper uses VMs only when this passes. */
export async function vmWorks(settings: VmSettings, runner: Run = run): Promise<boolean> {
  const home = await mkdtemp(join(settings.workDir.replace(/\/$/, "") + "-probe-"));
  try {
    const result = await runInMicroVm(settings, home, "echo ok", 30_000, undefined, runner);
    return result.code === 0 && result.stdout.trim() === "ok";
  } catch {
    return false;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
