// The Linux uid each Stick's commands run under. The helper runs as root and hands every Stick its own uid, so one
// Stick's shell cannot read or write another Stick's folder, cannot signal the helper, and cannot touch the socket.
// A uid is allocated the first time a Stick needs one, written to a registry file and never reused, so a Stick's
// folder stays owned by the same uid for good. No passwd entry is needed: the kernel only checks numbers.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** The first uid handed to a Stick, and how many there are. Entrypoints use the same range for their firewall rules. */
export const STICK_UID_BASE = 200_000;
export const STICK_UID_SPAN = 100_000;

/**
 * The base for a new registry. STICKS_SANDBOX_UID_BASE is for tests only: every uid-wide kill is by number, so two
 * helpers on one host must not hand out the same range.
 */
export function stickUidBase(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STICKS_SANDBOX_UID_BASE;
  if (raw === undefined || raw === "") return STICK_UID_BASE;
  const base = Number(raw);
  if (!Number.isInteger(base) || base < 1_000 || base > 2_000_000_000) {
    throw new Error("STICKS_SANDBOX_UID_BASE is not a usable uid base");
  }
  return base;
}

type Registry = { base: number; next: number; uids: Record<string, number> };

export class StickUids {
  private data: Registry;

  constructor(private readonly file: string) {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Registry>;
      if (
        typeof parsed.base !== "number" ||
        typeof parsed.next !== "number" ||
        typeof parsed.uids !== "object" ||
        parsed.uids === null
      ) {
        throw new Error("the Stick uid registry is not valid");
      }
      this.data = parsed as Registry;
    } else {
      const base = stickUidBase();
      this.data = { base, next: base, uids: {} };
    }
  }

  /** The uid for a Stick, allocated and saved on first use. Callers check the Stick id first. */
  uidFor(stickId: string): number {
    const known = this.data.uids[stickId];
    if (known !== undefined) return known;
    if (this.data.next >= this.data.base + STICK_UID_SPAN) throw new Error("no Stick uids are left");
    const uid = this.data.next;
    const next: Registry = { base: this.data.base, next: uid + 1, uids: { ...this.data.uids, [stickId]: uid } };
    // Saved before it is returned: a uid is never handed out twice, even after a restart.
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    renameSync(temp, this.file);
    this.data = next;
    return uid;
  }
}

const registries = new Map<string, StickUids>();

/** The shared registry for a sandbox root. One helper process per file. */
export function registryFor(file: string): StickUids {
  let registry = registries.get(file);
  if (!registry) {
    registry = new StickUids(file);
    registries.set(file, registry);
  }
  return registry;
}
