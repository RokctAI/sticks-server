import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VmQueue, firecrackerConfig, runInMicroVm, jobsAtOnceForPlan, vmSettingsFromEnv } from "./microvm.js";

describe("Firecracker jobs", () => {
  it("is off unless STICKS_VM=firecracker", () => {
    expect(vmSettingsFromEnv({})).toBeUndefined();
    expect(vmSettingsFromEnv({ STICKS_VM: "firecracker" })?.memMib).toBe(512);
  });

  it("gives Team/Ultra 10 jobs at once and every other plan 2", () => {
    expect(jobsAtOnceForPlan("Ultra")).toBe(10);
    expect(jobsAtOnceForPlan("Team")).toBe(10);
    expect(jobsAtOnceForPlan("Pro")).toBe(2);
    expect(jobsAtOnceForPlan(undefined)).toBe(2);
  });

  it("boots with no network, a read-only root and capped CPU and RAM", () => {
    const settings = vmSettingsFromEnv({ STICKS_VM: "firecracker" })!;
    const config = firecrackerConfig(settings, "/run/sticks/vm/job-x/job.ext4");
    expect(config["network-interfaces"]).toEqual([]);
    expect(config.drives[0]).toMatchObject({ is_root_device: true, is_read_only: true });
    expect(config["machine-config"]).toMatchObject({ vcpu_count: 1, mem_size_mib: 512 });
  });

  it("queues jobs over the tenant limit and starts them as others end", async () => {
    const queue = new VmQueue({ maxVms: 10, ramPerJobMib: 512 }, () => 8000);
    const releases: (() => void)[] = [];
    const started: number[] = [];
    const jobs = [0, 1, 2].map((n) =>
      queue.run("tenant-a", 2, () => {
        started.push(n);
        return new Promise<void>((resolve) => releases.push(resolve));
      }),
    );
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    expect(queue.stats.waiting).toBe(1);
    releases[0]!();
    await jobs[0];
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual([0, 1, 2]);
    releases[1]!();
    releases[2]!();
    await Promise.all(jobs);
  });

  it("holds new VMs when spare RAM is under one VM's share", async () => {
    let spare = 100;
    const queue = new VmQueue({ maxVms: 10, ramPerJobMib: 512 }, () => spare);
    let release!: () => void;
    const first = queue.run("a", 10, () => new Promise<void>((r) => (release = r)));
    let secondStarted = false;
    const second = queue.run("b", 10, async () => {
      secondStarted = true;
    });
    await Promise.resolve();
    expect(secondStarted).toBe(false);
    spare = 4000;
    release();
    await first;
    await second;
    expect(secondStarted).toBe(true);
  });
});

import { hostAllowed, privateAddress } from "./vm-proxy.js";
import { tapAddresses } from "./microvm.js";

describe("Job network", () => {
  it("allows only listed sites and their subdomains", () => {
    expect(hostAllowed("api.github.com", ["github.com"])).toBe(true);
    expect(hostAllowed("github.com.evil.io", ["github.com"])).toBe(false);
    expect(hostAllowed("10.0.0.1", ["10.0.0.1"])).toBe(false);
    expect(hostAllowed("x.com", [])).toBe(false);
  });
  it("refuses private, loopback, link-local and metadata addresses", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
      expect(privateAddress(a)).toBe(true);
    }
    expect(privateAddress("140.82.112.3")).toBe(false);
  });
  it("gives each job its own /30 on the tap", () => {
    expect(tapAddresses(1)).toEqual({ host: "169.254.200.5", guest: "169.254.200.6", dev: "sticksvm1" });
  });
  it("adds a network device only when the job has sites", () => {
    const settings = vmSettingsFromEnv({ STICKS_VM: "firecracker" })!;
    const config = firecrackerConfig(settings, "/d", tapAddresses(1));
    expect(config["network-interfaces"]).toEqual([{ iface_id: "eth0", host_dev_name: "sticksvm1" }]);
    expect(config["boot-source"].boot_args).toContain("ip=169.254.200.6::169.254.200.5");
  });
});

describe("Firecracker's group", () => {
  it("runs Firecracker in the kvm group, not a group named after its uid", () => {
    expect(vmSettingsFromEnv({ STICKS_VM: "firecracker", STICKS_VM_UID: "199999" })?.vmGid).toBe(990);
    expect(vmSettingsFromEnv({ STICKS_VM: "firecracker", STICKS_VM_UID: "199999", STICKS_VM_GID: "107" })?.vmGid).toBe(107);
  });
});

describe("Default reach", () => {
  it("'*' allows any public host name but never a bare IP", () => {
    expect(hostAllowed("pypi.org", ["*"])).toBe(true);
    expect(hostAllowed("10.0.0.1", ["*"])).toBe(false);
  });
});

describe("the Stick's folder after a job", () => {
  it("is written back from a job that ended, and left as it was when the VM was killed", async () => {
    const work = await mkdtemp(join(tmpdir(), "sticks-vm-test-"));
    const home = join(work, "home");
    await mkdir(home);
    await writeFile(join(home, "a.txt"), "before");
    const { execFileSync } = await import("node:child_process");
    const settings = { ...vmSettingsFromEnv({ STICKS_VM: "firecracker", STICKS_VM_WORK: join(work, "vm") })! };
    /** Stands in for the VM and its drive: what debugfs would bring out of it. */
    const ending = (code: string | undefined, file: string) => async (argv: string[]) => {
      const out = argv[2]?.split(" ")[2];
      if (argv[0] === "debugfs" && argv[2]!.startsWith("rdump /job ")) {
        await mkdir(join(out!, "job"), { recursive: true });
        if (code !== undefined) await writeFile(join(out!, "job", "code"), code);
      } else if (argv[0] === "debugfs") {
        await mkdir(join(out!, "work"), { recursive: true });
        await writeFile(join(out!, "work", file), "after");
      } else if (argv[0] === "find" || argv[0] === "cp") execFileSync(argv[0], argv.slice(1));
      return { code: 0, timedOut: code === undefined };
    };
    try {
      expect(await runInMicroVm(settings, home, "true", 1000, undefined, ending(undefined, "half.txt"))).toMatchObject({ code: null, timedOut: true });
      expect(await readFile(join(home, "a.txt"), "utf8")).toBe("before");
      await runInMicroVm(settings, home, "true", 1000, undefined, ending("0", "b.txt"));
      expect(await readFile(join(home, "b.txt"), "utf8")).toBe("after");
      await expect(readFile(join(home, "a.txt"))).rejects.toThrow();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});
