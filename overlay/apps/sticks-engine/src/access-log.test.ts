import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { noteAccessor, pathOnly, requestId, sessionFingerprint } from "./access-log.js";
import { serveFetch } from "./serve.js";

describe("access log", () => {
  it("drops the query string and keeps a sane request id", () => {
    expect(pathOnly("/api/x?token=secret")).toBe("/api/x");
    expect(requestId("abcd1234-ok")).toBe("abcd1234-ok");
    expect(requestId("bad id\n")).not.toBe("bad id\n");
    expect(sessionFingerprint("tok")).toHaveLength(16);
  });

  it("writes one line per request naming who asked, never the token or query", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((t) => (lines.push(String(t)), true));
    const server = serveFetch({ fetch: () => { noteAccessor({ user: "acme/ann", org: "org1" }); return new Response("hello"); } }, 0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => {
      httpRequest({ host: "127.0.0.1", port, path: "/a?secret=1" }, (res) => { res.resume(); res.on("end", resolve); }).end();
    });
    await new Promise((r) => setTimeout(r, 20));
    spy.mockRestore();
    server.close();
    const line = JSON.parse(lines.find((l) => l.includes('"kind":"access"'))!);
    expect(line).toMatchObject({ kind: "access", method: "GET", path: "/a", status: 200, bytes: 5, user: "acme/ann", org: "org1" });
    expect(JSON.stringify(line)).not.toContain("secret");
  });
});
