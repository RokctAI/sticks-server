// Opening a stranger's file in the sandbox (helper.ts, op openFile). What the reader makes of each kind of file is tried in
// tests/test_open_file.py; here it is what the helper does around it: a folder and a uid of its own, nothing left behind.
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleRequest, OPEN_FILE_BYTES, setWallRunForTests, startHelper, type SandboxReply } from "./helper.js";

process.env.STICKS_SANDBOX_UID_BASE = "500000";
const POSIX = process.platform !== "win32";
const IS_ROOT = POSIX && process.getuid?.() === 0;
const PYTHON = POSIX && spawnSync("python3", ["--version"]).status === 0;
/** As a normal user the reader has no network only where that user may make a network namespace. */
const WALLED = IS_ROOT || (POSIX && spawnSync("unshare", ["-r", "-n", "/bin/true"]).status === 0);
const base64 = (text: string) => Buffer.from(text).toString("base64");

describe.skipIf(!PYTHON || !WALLED)("a file from an email, opened in the sandbox", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sticks-open-"));
    await chmod(root, 0o755);
    // The firewall that holds a uid off the network is the platform's: job-wall.test.ts tries it.
    if (IS_ROOT) setWallRunForTests(async () => ({ code: 0 }));
  });
  afterEach(async () => {
    setWallRunForTests(undefined);
    await rm(root, { recursive: true, force: true });
    await rm(`${root}.open`, { recursive: true, force: true });
    await rm(`${root}.uids.json`, { force: true });
  });
  const open = (data: string, more: Record<string, unknown> = {}) => handleRequest(root, { id: "1", op: "openFile", stickId: "s1", base64: data, ...more } as never);
  const result = (reply: SandboxReply) => (reply as { result: unknown }).result;

  it("gives what the file says, and leaves nothing of it behind, also not with the Stick", async () => {
    expect(result(await open(base64("Item;Price\nPaint;R 100")))).toEqual({ answer: { kind: "text", text: "Item;Price\nPaint;R 100" }, pictures: [] });
    expect(await readdir(`${root}.open`)).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  it("says what is wrong with a file and leaves nothing of that one either", async () => {
    expect(result(await open(base64("<html>hi</html>")))).toEqual({ answer: { problem: "kind" }, pictures: [] });
    expect(result(await open(base64("PK\x03\x04 cut off")))).toEqual({ answer: { problem: "damaged" }, pictures: [] });
    expect(await readdir(`${root}.open`)).toEqual([]);
  });

  it("refuses an empty one, one that is too large, and a Stick's id that isn't one", async () => {
    for (const reply of [await open(""), await open(Buffer.alloc(OPEN_FILE_BYTES + 1).toString("base64")), await open(base64("x"), { stickId: "../s2" }), await open(base64("x"), { stickId: "s1:files" })]) expect(reply.ok).toBe(false);
  });

  it("does not open it at all when it can't be kept off the network", async () => {
    setWallRunForTests(async () => ({ code: 1 }));
    const reply = await handleRequest(root, { id: "1", op: "openFile", stickId: "s1", base64: base64("x") }, IS_ROOT ? undefined : null);
    if (IS_ROOT) expect(reply).toMatchObject({ ok: false, error: expect.stringContaining("no network wall") });
  });

  it.skipIf(!IS_ROOT)("reads it as a user that is not the Stick, so a file that breaks its reader reaches no Stick's folder", async () => {
    await handleRequest(root, { id: "0", op: "write", stickId: "s1", path: "mine.txt", content: "mine" });
    const stick = (await lstat(join(root, "s1"))).uid;
    await open(base64("a, b"));
    const uids = (JSON.parse(await (await import("node:fs/promises")).readFile(`${root}.uids.json`, "utf8")) as { uids: Record<string, number> }).uids;
    expect(uids["s1:files"]).toBeGreaterThan(0);
    expect(uids["s1:files"]).not.toBe(stick);
    expect((await lstat(join(root, "s1"))).mode & 0o777).toBe(0o700);
  });

  it("takes a file of several megabytes over the socket, and still no other long line", async () => {
    const socketPath = join(root, "run", "sandbox.sock");
    await mkdir(`${root}.open`, { recursive: true });
    await writeFile(join(`${root}.open`, "left-over"), "from before a restart");
    const server = await startHelper({ root, socketPath });
    const send = (body: Record<string, unknown>) =>
      new Promise<SandboxReply | undefined>((done) => {
        const socket = createConnection(socketPath);
        let got = "";
        socket.setEncoding("utf8");
        socket.on("connect", () => socket.write(`${JSON.stringify(body)}\n`));
        socket.on("data", (chunk: string) => {
          got += chunk;
          if (got.includes("\n")) { socket.end(); done(JSON.parse(got) as SandboxReply); }
        });
        socket.on("error", () => done(undefined));
        socket.on("close", () => done(undefined));
      });
    try {
      expect(await readdir(root)).toEqual(["run"]);
      const big = `${"Paint;R 100.00;in stock\n".repeat(260_000)}`;
      const reply = await send({ op: "openFile", stickId: "s1", base64: base64(big), id: "9" });
      expect(reply).toMatchObject({ id: "9", ok: true, result: { answer: { kind: "text", cut: true } } });
      // A whole file goes to the Stick's computer and back up to 10 MB, as a chat takes it: a pack for a tender is several.
      const whole = Buffer.alloc(6 * 1024 * 1024, 7).toString("base64");
      expect(await send({ op: "writeBytes", stickId: "s1", path: "pack.pdf", base64: whole, id: "3" })).toMatchObject({ ok: true, result: { bytes: 6 * 1024 * 1024 } });
      expect(((await send({ op: "readBytes", stickId: "s1", path: "pack.pdf", id: "4" })) as { result: { base64: string } }).result.base64 === whole).toBe(true);
      expect(await send({ op: "read", stickId: "s1", path: "pack.pdf", id: "5" })).toMatchObject({ ok: false });
      expect(await send({ op: "writeBytes", stickId: "s1", path: "b", base64: "A".repeat(15 * 1024 * 1024), id: "6" })).toBeUndefined();
      expect(await send({ op: "write", stickId: "s1", path: "a", content: "x".repeat(3 * 1024 * 1024), id: "1" })).toBeUndefined();
      expect(await send({ op: "list", stickId: "s1", id: "2" })).toMatchObject({ id: "2", ok: true });
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
});
