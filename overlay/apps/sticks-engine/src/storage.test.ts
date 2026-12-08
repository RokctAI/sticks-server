import { describe, expect, it } from "vitest";
import { storageItems, storageView, type StorageTransport } from "./storage.js";

const GB = 1024 ** 3;
const db = (photos: number, files: number) => async (_sql: string, v: unknown[] = []) =>
  v[0] === "org1" ? [{ photos: String(photos), files: String(files) }] : [{ photos: "0", files: "0" }];
const pulsar = (answer: Record<string, unknown>): StorageTransport => ({ call: async () => ({ ok: true, ...answer }) as never });

describe("storage view", () => {
  it("adds photos and files and warns at the plan's percent", async () => {
    const v = await storageView(db(360_000_000, 102_000_000), "org1", pulsar({ quota_gb: 0.5, warn_percent: 80 }));
    expect([v.photos_bytes, v.files_bytes, v.used_bytes]).toEqual([360_000_000, 102_000_000, 462_000_000]);
    expect(v.percent).toBe(86);
    expect(v.state).toBe("warn");
  });
  it("is ok under the warning and full at the quota", async () => {
    expect((await storageView(db(GB, 0), "org1", pulsar({ quota_gb: 50 }))).state).toBe("ok");
    const full = await storageView(db(GB, GB), "org1", pulsar({ quota_gb: 1 }));
    expect([full.percent, full.state]).toEqual([100, "full"]);
  });
  it("defaults the warning to 80 percent", async () => {
    const v = await storageView(db(0.8 * GB, 0), "org1", pulsar({ quota_gb: 1, warn_percent: "x" }));
    expect([v.warn_percent, v.state]).toEqual([80, "warn"]);
  });
  it("shows no warning when Pulsar does not answer", async () => {
    const down: StorageTransport = { call: async () => { throw new Error("no socket"); } };
    const v = await storageView(db(GB, 0), "org1", down);
    expect(v.state).toBe("unknown");
    expect(v.quota_bytes).toBeUndefined();
    expect((await storageView(db(GB, 0), "org1")).state).toBe("unknown");
  });
  it("counts only the person's organization", async () => {
    expect((await storageView(db(GB, GB), "org2", pulsar({ quota_gb: 1 }))).used_bytes).toBe(0);
  });
  it("lists photos or files largest first, only visible kinds", async () => {
    const seen: Array<{ sql: string; v: unknown[] }> = [];
    const q = async (sql: string, v: unknown[] = []) => {
      seen.push({ sql, v });
      return [{ id: "f1", bytes: "6200000", name: "shop-front.jpg", mime: "image/jpeg", at: new Date("2026-10-12T00:00:00Z"), bot: "b1", bot_name: "Thandi", made: false }];
    };
    const items = await storageItems(q, "org1", "photos");
    expect(items).toEqual([{ id: "f1", name: "shop-front.jpg", mime_type: "image/jpeg", bytes: 6_200_000, created_at: "2026-10-12T00:00:00.000Z", stick_id: "b1", stick_name: "Thandi", made_by_stick: false }]);
    expect(seen[0]!.v).toEqual(["org1", true, 200]);
    expect(seen[0]!.sql).toContain("ORDER BY fam.bytes DESC");
    expect(seen[0]!.sql).toContain("NOT LIKE '%;profile=%'");
    await storageItems(q, "org1", "files", 9999);
    expect(seen[1]!.v).toEqual(["org1", false, 500]);
  });
});
