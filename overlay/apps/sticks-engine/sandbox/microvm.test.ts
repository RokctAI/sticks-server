import { describe, expect, it } from "vitest";
import { VmQueue, firecrackerConfig, jobsAtOnceForPlan, vmSettingsFromEnv } from "./microvm.js";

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
