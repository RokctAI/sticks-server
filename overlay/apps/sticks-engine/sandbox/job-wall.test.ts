// The allowed-sites list for jobs outside a microVM (queue item 84). Two groups:
// - the wall's steps, with a fake firewall: what is set up for each kind of list, and that a failed step never leaves
//   the job with an open network;
// - real jobs through the helper (as root, with iptables): a job is held to its list through its own proxy, cannot
//   go around the proxy, and nobody's silence ever opens a site. Skipped where the test is not root or has no iptables.
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo, type Server } from "node:net";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleRequest, setWallRunForTests, type CommandResult } from "./helper.js";
import { OFFLINE_NOTE, REFUSED_NOTE, chainFor, ipv6Up, resetWallProbe, wallFor, wallSteps, type WallRun } from "./job-wall.js";

// Each sandbox test file gets its own uid range so their uid-wide kills never meet (see isolation.test.ts).
process.env.STICKS_SANDBOX_UID_BASE = "450000";

/** A fake firewall that records every command and fails the ones `fails` matches. */
function fakeFirewall(fails: (argv: string[]) => boolean = () => false) {
  const ran: string[][] = [];
  const run: WallRun = async (argv) => {
    ran.push(argv);
    return { code: fails(argv) ? 1 : 0 };
  };
  return { ran, run };
}

afterEach(() => {
  resetWallProbe();
  setWallRunForTests(undefined);
});

describe("the fallback wall's steps", () => {
  it("leaves a job with no list (STICKS_JOB_SITES=any) open, as before the lists, and lifts an earlier wall", async () => {
    const f = fakeFirewall();
    const wall = await wallFor({ uid: 1234, sites: ["*"], run: f.run, v6: false });
    expect(wall.kind).toBe("open");
    expect(f.ran).toEqual([["iptables", "-w", "-F", chainFor(1234)]]);
  });

  it("holds a root job to its own proxy port and rejects everything else, IPv6 too", async () => {
    const f = fakeFirewall((argv) => argv.includes("-C"));
    const wall = await wallFor({ uid: 1234, sites: ["github.com"], run: f.run, v6: true });
    expect(wall.kind).toBe("proxy");
    if (wall.kind !== "proxy") return;
    const port = Number(new URL(wall.env.HTTPS_PROXY!).port);
    expect(wall.env.HTTPS_PROXY).toBe(`http://127.0.0.1:${port}`);
    expect(wall.env.http_proxy).toBe(wall.env.HTTPS_PROXY);
    const accept = f.ran.find((argv) => argv.includes("ACCEPT"));
    expect(accept).toEqual(["iptables", "-w", "-A", chainFor(1234), "-o", "lo", "-p", "tcp", "-d", "127.0.0.1", "--dport", String(port), "-j", "ACCEPT"]);
    expect(f.ran.filter((argv) => argv.includes("REJECT")).map((argv) => argv[0])).toEqual(["iptables", "ip6tables"]);
    // The uid's traffic goes to its chain first: the jump is put at the top of OUTPUT.
    expect(f.ran).toContainEqual(["iptables", "-w", "-I", "OUTPUT", "1", "-m", "owner", "--uid-owner", "1234", "-j", chainFor(1234)]);
    expect(f.ran).toContainEqual(["ip6tables", "-w", "-I", "OUTPUT", "1", "-m", "owner", "--uid-owner", "1234", "-j", chainFor(1234)]);
    // After the job the port is shut again: the chain only rejects.
    f.ran.length = 0;
    await wall.close();
    expect(f.ran.some((argv) => argv.includes("ACCEPT"))).toBe(false);
    expect(f.ran.filter((argv) => argv.includes("REJECT"))).toHaveLength(2);
  });

  it("gives a job with an empty list no network at all: no proxy, no port", async () => {
    const f = fakeFirewall();
    const wall = await wallFor({ uid: 1234, sites: [], run: f.run, v6: false });
    expect(wall.kind).toBe("proxy");
    if (wall.kind === "proxy") expect(wall.env).toEqual({});
    expect(f.ran.some((argv) => argv.includes("ACCEPT"))).toBe(false);
    expect(wallSteps(1234, undefined, false).map((s) => s.argv.at(-1))).toEqual([chainFor(1234), chainFor(1234), "REJECT"]);
  });

  it("does not run the job when the firewall cannot be set up: never an open network instead", async () => {
    const f = fakeFirewall((argv) => argv.includes("-A"));
    const wall = await wallFor({ uid: 1234, sites: ["github.com"], run: f.run, v6: false });
    expect(wall).toEqual({ kind: "refused", note: REFUSED_NOTE });
  });

  it("without root, runs the job with no network, and says so", async () => {
    const f = fakeFirewall();
    const wall = await wallFor({ uid: undefined, sites: ["github.com"], run: f.run, v6: false });
    expect(wall.kind).toBe("offline");
    if (wall.kind === "offline") {
      expect(wall.prefix).toEqual(["unshare", "-r", "-n", "--"]);
      expect(wall.note).toBe(OFFLINE_NOTE);
    }
    expect(f.ran).toEqual([["unshare", "-r", "-n", "/bin/true"]]);
  });

  it("without root and without network namespaces, does not run the job", async () => {
    const f = fakeFirewall(() => true);
    expect(await wallFor({ uid: undefined, sites: ["github.com"], run: f.run, v6: false })).toEqual({ kind: "refused", note: REFUSED_NOTE });
  });

  it("reads whether the host has IPv6 from /proc/net/if_inet6", () => {
    expect(ipv6Up(() => "00000000000000000000000000000001 01 80 10 80       lo\n")).toBe(true);
    expect(ipv6Up(() => "")).toBe(false);
    expect(
      ipv6Up(() => {
        throw new Error("no such file");
      }),
    ).toBe(false);
  });
});

describe("a job refused by the fallback wall", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sticks-wall-"));
    await chmod(root, 0o755);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}.uids.json`, { force: true });
  });

  it("does not run, and tells the Stick not to go around it", async () => {
    setWallRunForTests(async () => ({ code: 1 }));
    const reply = await handleRequest(root, { id: "1", op: "exec", stickId: "alpha", command: "echo ran", allowSites: ["github.com"] }, null);
    expect(reply.ok).toBe(true);
    const result = (reply as { result: CommandResult }).result;
    expect(result.stdout).toBe("");
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(REFUSED_NOTE);
  });
});

const IS_ROOT = process.platform === "linux" && process.getuid?.() === 0;
const HAS_IPTABLES = IS_ROOT && spawnSync("iptables", ["-w", "-L", "OUTPUT", "-n"], { stdio: "ignore" }).status === 0;
const HAS_UNSHARE = process.platform === "linux" && spawnSync("unshare", ["-r", "-n", "/bin/true"], { stdio: "ignore" }).status === 0;

/** A plain HTTP server on 127.0.0.1: what a job could reach if nothing held it back (the engine is on localhost too). */
let local: Server;
let localPort: number;
beforeAll(async () => {
  local = createServer((socket) => {
    socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"));
  });
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", () => resolve()));
  localPort = (local.address() as AddressInfo).port;
});
afterAll(() => {
  local.close();
});

async function job(root: string, command: string, allowSites: string[] | undefined, asHelperUser = false) {
  const request = { id: `${Date.now()}`, op: "exec" as const, stickId: "walled", command, ...(allowSites ? { allowSites } : {}) };
  // asHelperUser: no per-Stick uid, as when the helper does not run as root.
  const reply = asHelperUser ? await handleRequest(root, request, null) : await handleRequest(root, request);
  expect(reply.ok).toBe(true);
  return (reply as { result: CommandResult }).result;
}

/** Straight to the local server, past any proxy setting. */
const BYPASS = () => `curl --noproxy '*' -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:${localPort}/ || echo "failed $?"`;

describe.skipIf(!HAS_IPTABLES)("fallback jobs held to their list (as root, real firewall)", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sticks-wall-"));
    await chmod(root, 0o755);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}.uids.json`, { force: true });
  });

  it("reaches the web only through its proxy: an unlisted site is refused and reported", async () => {
    const result = await job(root, "curl -s -m 5 -o /dev/null https://nowhere.invalid/ ; echo \"curl $?\"", ["github.com"]);
    expect(result.stdout).toContain("curl 56");
    expect(result.refusedSites).toEqual(["nowhere.invalid"]);
  });

  it("cannot go around the proxy, not even to localhost", async () => {
    const result = await job(root, BYPASS(), ["github.com"]);
    expect(result.stdout).toMatch(/^000failed 7\n$/);
  });

  it("no answer is never an allow: while the card waits, every job is still refused the site", async () => {
    // The engine sends the same list until the owner taps Allow (job-sites.test.ts); nobody answers here.
    for (let i = 0; i < 3; i++) {
      const result = await job(root, "curl -s -m 5 -o /dev/null https://nowhere.invalid/ ; echo \"curl $?\"", ["github.com"]);
      expect(result.stdout).toContain("curl 56");
      expect(result.refusedSites).toEqual(["nowhere.invalid"]);
      expect((await job(root, BYPASS(), ["github.com"])).stdout).toMatch(/failed 7\n$/);
    }
  });

  it("with no list sent (STICKS_JOB_SITES=any) reaches anything, as before the lists", async () => {
    await job(root, BYPASS(), ["github.com"]);
    const result = await job(root, BYPASS(), undefined);
    expect(result.stdout).toBe("200");
  });
});

describe.skipIf(!HAS_UNSHARE)("fallback jobs when the helper is not root (no network at all)", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sticks-wall-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("runs the job with no network and says so", async () => {
    const result = await job(root, BYPASS(), ["github.com"], true);
    expect(result.stdout).toMatch(/failed 7\n$/);
    expect(result.stderr).toContain(OFFLINE_NOTE);
  });
});
