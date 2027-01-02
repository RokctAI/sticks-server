// Old photos and files in cold storage (patch 0143), with a stand-in for PlatformStack's service. With STICKS_COLD_PY (the
// path of its platform/room/cold.py) and STICKS_COLD_S3 (an S3 service, user "tester") the real mover and a real bucket too.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../../../packages/adapters/src/storage/artifacts.js";

const context = (spaceId: string) => ({
  operationId: "op", traceId: "op", spaceId, userId: "u", signal: new AbortController().signal,
});
const photo = Buffer.alloc(100_000, "photo");

describe("an old photo that moved to cold storage", () => {
  let root: string;
  let store: LocalArtifactStore;
  let service: Server;
  let down = false;
  const kept = new Map<string, Buffer>();

  const put = async (spaceId: string, bytes = photo) =>
    (await store.put({ name: "p.jpg", mimeType: "image/jpeg", bytes }, context(spaceId))).id;
  /** What cold.py leaves behind. */
  const move = (spaceId: string, id: string) => {
    const file = path.join(root, "artifacts", spaceId, id);
    kept.set(id, readFileSync(file));
    mkdirSync(path.join(root, "cold", spaceId), { recursive: true });
    writeFileSync(path.join(root, "cold", spaceId, id), JSON.stringify({ object: id }));
    rmSync(file);
  };

  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "cold-test-"));
    store = new LocalArtifactStore(root);
    kept.clear();
    down = false;
    service = createServer((req, res) => {
      let body = "";
      req.on("data", (part) => (body += part));
      req.on("end", () => {
        const data = down || req.url !== "/read" ? undefined : kept.get(JSON.parse(body).object);
        res.writeHead(data ? 200 : 503).end(data);
      });
    });
    await new Promise<void>((done) => service.listen(0, "127.0.0.1", done));
    process.env.STICKS_COLD_URL = `http://127.0.0.1:${(service.address() as AddressInfo).port}/`;
  });
  afterEach(() => {
    service.close();
    delete process.env.STICKS_COLD_URL;
    rmSync(root, { recursive: true, force: true });
  });

  it("opens as before, in every way the engine reads", async () => {
    const id = await put("one");
    move("one", id);
    expect(Buffer.from(await store.get(id, context("one")))).toEqual(photo);
    expect(Buffer.from(await store.getBounded(id, context("one"), 200_000))).toEqual(photo);
    await expect(store.getBounded(id, context("one"), 10)).rejects.toThrow("bounded read limit");
    const parts: Uint8Array[] = [];
    for await (const part of store.getStream(id, context("one"))) parts.push(part);
    expect(Buffer.concat(parts)).toEqual(photo);
    expect(readdirSync(os.tmpdir()).filter((f) => /^cold-[0-9a-f]{8}-/.test(f))).toEqual([]);
  });

  it("is not available just now when cold storage is away, and never gone", async () => {
    const id = await put("one");
    move("one", id);
    down = true;
    await expect(store.get(id, context("one"))).rejects.toMatchObject({ kind: "SERVICE_UNAVAILABLE" });
    delete process.env.STICKS_COLD_URL;
    await expect(store.get(id, context("one"))).rejects.toMatchObject({ kind: "SERVICE_UNAVAILABLE" });
  });

  it("stays the business's own", async () => {
    const id = await put("one");
    move("one", id);
    await expect(store.get(id, context("two"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("goes for good when it is deleted, without a network", async () => {
    const id = await put("one");
    move("one", id);
    down = true;
    await store.remove(id, context("one"));
    await store.remove(id, context("one"));
    expect(readdirSync(path.join(root, "cold-drop"))).toHaveLength(1);
    await expect(store.get(id, context("one"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a photo that never moved is read and deleted as always", async () => {
    const id = await put("one");
    down = true;
    expect(Buffer.from(await store.get(id, context("one")))).toEqual(photo);
    await store.remove(id, context("one"));
    expect(existsSync(path.join(root, "cold-drop"))).toBe(false);
  });

  it.skipIf(!process.env.STICKS_COLD_PY || !process.env.STICKS_COLD_S3)("with the real mover and a real bucket", async () => {
    const id = await put("one");
    const old = Date.now() / 1000 - 400 * 86_400;
    utimesSync(path.join(root, "artifacts/one", id), old, old);
    const env = {
      ...process.env, COLD_ENGINE_ROOT: root, COLD_HUB_ROOT: path.join(root, "no-hub"), COLD_ENDPOINT: process.env.STICKS_COLD_S3,
      COLD_BUCKET: "sticks-cold", COLD_ACCESS_KEY: "tester", COLD_SECRET_KEY: "tester-secret", COLD_REGION: "us-east-1",
      COLD_PLAIN_HTTP: "for-a-test",
    };
    const cold = process.env.STICKS_COLD_PY as string;
    const said = execFileSync("python3", [cold, "move", "--bytes", "1", "--apply"], { env, encoding: "utf8" });
    expect(JSON.parse(said)).toMatchObject({ moved: 1 });
    expect(existsSync(path.join(root, "artifacts/one", id))).toBe(false);
    const serving = spawn("python3", [cold, "serve"], { env, stdio: "ignore" });
    try {
      process.env.STICKS_COLD_URL = "http://127.0.0.1:8099";
      await expect.poll(async () => fetch("http://127.0.0.1:8099/health").then((r) => r.status, () => 0), { timeout: 10_000 }).toBe(200);
      expect(Buffer.from(await store.get(id, context("one")))).toEqual(photo);
    } finally {
      serving.kill();
    }
  }, 30_000);
});
