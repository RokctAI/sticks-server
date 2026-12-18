import { connect, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startVmProxy } from "./vm-proxy.js";

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

/** Sends one request line to the proxy and returns its first reply line. */
function ask(port: number, line: string): Promise<string> {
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

async function proxy(allow: string[]) {
  const refused: string[] = [];
  server = await startVmProxy({ listenHost: "127.0.0.1", port: 0, allow, onRefuse: (host) => refused.push(host) });
  return { port: (server.address() as AddressInfo).port, refused };
}

describe("Job proxy refusals", () => {
  it("refuses a site off the list and reports it", async () => {
    const p = await proxy(["github.com"]);
    expect(await ask(p.port, "CONNECT Blocked.Example.ORG.:443 HTTP/1.1")).toBe("HTTP/1.1 403 Forbidden");
    expect(await ask(p.port, "GET http://other.example/x HTTP/1.1")).toBe("HTTP/1.1 403 Forbidden");
    expect(p.refused).toEqual(["blocked.example.org", "other.example"]);
  });

  it("does not report what an owner could never allow: other ports and bare addresses", async () => {
    const p = await proxy(["github.com"]);
    expect(await ask(p.port, "CONNECT blocked.example:22 HTTP/1.1")).toBe("HTTP/1.1 403 Forbidden");
    expect(await ask(p.port, "CONNECT 10.0.0.1:443 HTTP/1.1")).toBe("HTTP/1.1 403 Forbidden");
    expect(p.refused).toEqual([]);
  });

  it("does not report a listed site", async () => {
    const p = await proxy(["localhost.test"]);
    // A listed name that does not resolve gets 502, never a refusal to report.
    expect(await ask(p.port, "CONNECT nowhere.localhost.test:443 HTTP/1.1")).toBe("HTTP/1.1 502 Forbidden");
    expect(p.refused).toEqual([]);
  });
});
