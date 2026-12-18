import { connect, type AddressInfo, type Server } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startVmProxy } from "../sandbox/vm-proxy.js";
import {
  answerJobSiteAsk,
  cleanSite,
  jobSiteActions,
  jobSiteAskText,
  jobSitesFor,
  jobSitesRefused,
  MAX_JOB_SITES,
  MAX_OPEN_SITE_ASKS,
  resetJobSiteTables,
  STARTER_JOB_SITES,
  type JobSiteDeps,
} from "./job-sites.js";
import { refusedSitesNote } from "./helper-computer.js";

const STICK = { id: "stick1", spaceId: "space1", userId: "owner" };

type Refusal = { bot_id: string; site: string; refused: number; run_id: string | null; message_id: string | null; answer: string | null };

function fake() {
  const allowed: Array<{ bot_id: string; site: string; added_by: string }> = [];
  const refusals: Refusal[] = [];
  const posted: Array<{ text: string; detail: string; actions: ReadonlyArray<{ id: string; label: string }> }> = [];
  const notes: string[] = [];
  const closed: string[] = [];
  let tables = 0;
  let n = 0;
  const query = async (text: string, v: unknown[] = []) => {
    if (text.startsWith("CREATE TABLE")) {
      tables++;
      return [];
    }
    if (text.startsWith("SELECT site FROM sticks_job_sites")) return allowed.filter((a) => a.bot_id === v[0]).map((a) => ({ site: a.site }));
    if (text.startsWith("INSERT INTO sticks_job_site_refusals")) {
      let r = refusals.find((x) => x.bot_id === v[0] && x.site === v[1]);
      if (r) r.refused++;
      else refusals.push((r = { bot_id: v[0] as string, site: v[1] as string, refused: 1, run_id: null, message_id: null, answer: null }));
      return [{ run_id: r.run_id, answer: r.answer }];
    }
    if (text.startsWith("SELECT count(*)::int AS n FROM sticks_job_site_refusals")) {
      return [{ n: refusals.filter((r) => r.bot_id === v[0] && r.run_id !== null && r.answer === null).length }];
    }
    if (text.startsWith("UPDATE sticks_job_site_refusals SET run_id")) {
      const r = refusals.find((x) => x.bot_id === v[0] && x.site === v[1])!;
      r.run_id = v[2] as string;
      r.message_id = v[3] as string;
      return [];
    }
    if (text.includes("FROM sticks_job_site_refusals r JOIN bots")) {
      return refusals
        .filter((r) => r.run_id === v[0] && r.message_id === v[1])
        .map((r) => ({ bot_id: r.bot_id, site: r.site, answer: r.answer, space_id: STICK.spaceId, user_id: STICK.userId }));
    }
    if (text.startsWith("UPDATE sticks_job_site_refusals SET answer")) {
      const r = refusals.find((x) => x.run_id === v[0] && x.message_id === v[1] && x.answer === null);
      if (!r) return [];
      r.answer = v[2] as string;
      return [1];
    }
    if (text.startsWith("INSERT INTO sticks_job_sites")) {
      if (!allowed.some((a) => a.bot_id === v[0] && a.site === v[1])) allowed.push({ bot_id: v[0] as string, site: v[1] as string, added_by: v[2] as string });
      return [];
    }
    throw new Error(`unexpected query: ${text}`);
  };
  const deps: JobSiteDeps = {
    query,
    stick: async (botId) => (botId === STICK.id ? STICK : undefined),
    postAsk: async (_lead, text, detail, actions) => {
      posted.push({ text, detail, actions });
      n++;
      return { runId: `run${n}`, messageId: `msg${n}` };
    },
    postNote: async (_lead, text) => {
      notes.push(text);
    },
    closeAsk: async (a) => {
      closed.push(`${a.runId}:${a.answer}`);
    },
  };
  return { deps, allowed, refusals, posted, notes, closed, tables: () => tables };
}

const answer = (text: string, by = STICK.userId, runId = "run1", messageId = "msg1") => ({
  spaceId: STICK.spaceId,
  runId,
  messageId,
  answeredByUserId: by,
  answer: text,
});

beforeEach(() => resetJobSiteTables());

describe("a Stick's job sites", () => {
  it("are the starter list when the owner allowed nothing yet", async () => {
    const f = fake();
    expect(await jobSitesFor(f.deps, STICK.id)).toEqual([...STARTER_JOB_SITES]);
    expect(STARTER_JOB_SITES).not.toContain("*");
  });

  it("add the owner's sites after the starter list, without repeats a starter entry covers", async () => {
    const f = fake();
    f.allowed.push({ bot_id: STICK.id, site: "api.example.com", added_by: "owner" }, { bot_id: STICK.id, site: "raw.githubusercontent.com", added_by: "owner" });
    f.allowed.push({ bot_id: "other", site: "other.example", added_by: "x" });
    expect(await jobSitesFor(f.deps, STICK.id)).toEqual([...STARTER_JOB_SITES, "api.example.com"]);
  });

  it("never send the proxy more than it takes", async () => {
    const f = fake();
    for (let i = 0; i < 80; i++) f.allowed.push({ bot_id: STICK.id, site: `s${i}.example.com`, added_by: "owner" });
    expect(await jobSitesFor(f.deps, STICK.id)).toHaveLength(MAX_JOB_SITES);
  });

  it("make their tables once per engine process", async () => {
    const f = fake();
    await jobSitesFor(f.deps, STICK.id);
    await jobSitesFor(f.deps, STICK.id);
    expect(f.tables()).toBe(2);
  });
});

describe("a refused site", () => {
  it("is logged and asked about once, with the site on the Allow button", async () => {
    const f = fake();
    expect(await jobSitesRefused(f.deps, STICK.id, ["Example.ORG."])).toEqual(["example.org"]);
    expect(await jobSitesRefused(f.deps, STICK.id, ["example.org"])).toEqual([]);
    expect(f.refusals).toMatchObject([{ site: "example.org", refused: 2, run_id: "run1", message_id: "msg1", answer: null }]);
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]!.text).toBe("Can my computer jobs reach example.org?");
    expect(f.posted[0]!.actions).toEqual(jobSiteActions("example.org"));
    expect(f.posted[0]!.actions.map((a) => a.label)).toEqual(["Keep it blocked", "Allow example.org"]);
  });

  it("is never asked about past the open-card limit, but is still logged", async () => {
    const f = fake();
    const sites = ["a.example", "b.example", "c.example", "d.example", "e.example"];
    expect(await jobSitesRefused(f.deps, STICK.id, sites)).toEqual(sites.slice(0, MAX_OPEN_SITE_ASKS));
    expect(f.refusals).toHaveLength(5);
    expect(f.posted).toHaveLength(MAX_OPEN_SITE_ASKS);
  });

  it("drops what is not a plain host name", async () => {
    expect(["10.0.0.1", "", "a b.com", "localhost", "x".repeat(300) + ".com"].map(cleanSite)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    const f = fake();
    expect(await jobSitesRefused(f.deps, STICK.id, ["10.0.0.1", "localhost"])).toEqual([]);
    expect(f.refusals).toHaveLength(0);
  });

  it("asks nothing for a Stick that is gone", async () => {
    const f = fake();
    expect(await jobSitesRefused(f.deps, "gone", ["example.org"])).toEqual([]);
    expect(f.posted).toHaveLength(0);
  });

  it("card reads as the Stick asking its owner", () => {
    const { text, detail } = jobSiteAskText("pypi.example");
    expect(text.split("\n")).toHaveLength(1);
    expect(detail).toContain("not on my allowed websites");
  });
});

describe("the owner's answer", () => {
  it("Allow adds the site to the Stick's list, closes the card and says so", async () => {
    const f = fake();
    await jobSitesRefused(f.deps, STICK.id, ["example.org"]);
    expect(await answerJobSiteAsk(f.deps, answer("allow"))).toBe(true);
    expect(f.allowed).toEqual([{ bot_id: STICK.id, site: "example.org", added_by: "owner" }]);
    expect(f.closed).toEqual(["run1:allow"]);
    expect(f.notes[0]).toContain("example.org is now on my allowed websites");
    expect(await jobSitesFor(f.deps, STICK.id)).toContain("example.org");
  });

  it("Deny keeps it blocked and is remembered: no new card for that site", async () => {
    const f = fake();
    await jobSitesRefused(f.deps, STICK.id, ["example.org"]);
    expect(await answerJobSiteAsk(f.deps, answer("deny"))).toBe(true);
    expect(f.allowed).toEqual([]);
    expect(f.closed).toEqual(["run1:deny"]);
    expect(await jobSitesRefused(f.deps, STICK.id, ["example.org"])).toEqual([]);
    expect(f.posted).toHaveLength(1);
  });

  it("from anyone but the owner changes nothing and leaves the card open", async () => {
    const f = fake();
    await jobSitesRefused(f.deps, STICK.id, ["example.org"]);
    expect(await answerJobSiteAsk(f.deps, answer("allow", "someone-else"))).toBe(true);
    expect(f.allowed).toEqual([]);
    expect(f.closed).toEqual([]);
    expect(f.notes[0]).toContain("Only the owner");
    expect(f.refusals[0]!.answer).toBeNull();
  });

  it("counts once: a second tap does nothing", async () => {
    const f = fake();
    await jobSitesRefused(f.deps, STICK.id, ["example.org"]);
    await answerJobSiteAsk(f.deps, answer("allow"));
    await answerJobSiteAsk(f.deps, answer("deny"));
    expect(f.closed).toEqual(["run1:allow"]);
    expect(f.allowed).toHaveLength(1);
  });

  it("is not taken for another card", async () => {
    const f = fake();
    expect(await answerJobSiteAsk(f.deps, answer("allow", STICK.userId, "other-run", "other-msg"))).toBe(false);
  });
});

describe("the job's own output", () => {
  it("tells the Stick the site was blocked and that only its owner can allow it", () => {
    expect(refusedSitesNote(["example.org"])).toBe(
      "Blocked: example.org is not on this Stick's allowed websites, so the job could not reach it. Only your owner can allow a website (a card in your chat asks them); do not try another way around it.\n",
    );
    expect(refusedSitesNote(["a.example", "b.example"])).toContain("a.example, b.example are not");
  });
});

/** Sends one request line to a live job proxy and returns its first reply line. */
function proxyReply(port: number, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(`${line}\r\n\r\n`));
    let data = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data.split("\r\n")[0] ?? ""));
    socket.on("error", reject);
  });
}

describe("no answer is never an allow (Ray, 2026-12-18)", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  /** The proxy one job gets: the Stick's list as the engine sends it on that job. */
  async function jobProxy(f: ReturnType<typeof fake>) {
    server?.close();
    server = await startVmProxy({ listenHost: "127.0.0.1", port: 0, allow: await jobSitesFor(f.deps, STICK.id) });
    return (server.address() as AddressInfo).port;
  }

  it("keeps the site blocked on every job while the card waits, and only Allow opens it", async () => {
    const f = fake();
    const site = "nowhere.invalid";
    // The first job is refused and the owner is asked.
    expect(await proxyReply(await jobProxy(f), `CONNECT ${site}:443 HTTP/1.1`)).toBe("HTTP/1.1 403 Forbidden");
    await jobSitesRefused(f.deps, STICK.id, [site]);
    expect(f.posted).toHaveLength(1);
    // Nobody answers. Later jobs are still refused, and no second card is posted.
    for (let i = 0; i < 3; i++) {
      expect(await proxyReply(await jobProxy(f), `CONNECT ${site}:443 HTTP/1.1`)).toBe("HTTP/1.1 403 Forbidden");
      await jobSitesRefused(f.deps, STICK.id, [site]);
    }
    expect(f.posted).toHaveLength(1);
    expect(f.allowed).toEqual([]);
    // Someone other than the owner taps Allow: still blocked.
    await answerJobSiteAsk(f.deps, answer("allow", "someone-else"));
    expect(await proxyReply(await jobProxy(f), `CONNECT ${site}:443 HTTP/1.1`)).toBe("HTTP/1.1 403 Forbidden");
    // The owner taps Allow: the next job's proxy lets it through (502 here only because the name does not resolve).
    await answerJobSiteAsk(f.deps, answer("allow"));
    expect(await proxyReply(await jobProxy(f), `CONNECT ${site}:443 HTTP/1.1`)).toBe("HTTP/1.1 502 Forbidden");
  });

  it("keeps it blocked for good when the owner keeps it blocked", async () => {
    const f = fake();
    const site = "nowhere.invalid";
    await jobSitesRefused(f.deps, STICK.id, [site]);
    await answerJobSiteAsk(f.deps, answer("deny"));
    expect(await proxyReply(await jobProxy(f), `CONNECT ${site}:443 HTTP/1.1`)).toBe("HTTP/1.1 403 Forbidden");
  });
});
