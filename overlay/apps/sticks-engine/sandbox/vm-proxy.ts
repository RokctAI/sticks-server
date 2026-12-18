// The outside proxy for Stick job microVMs (Ray 2026-12-07 rulings: no secret enters the VM, per-Stick site
// allow-list). A VM that is given sites gets one tap device whose only reachable address is this proxy on the host
// side of the tap (iptables in microvm.ts drops everything else). The guest sees HTTPS_PROXY/HTTP_PROXY pointing here.
// The proxy allows CONNECT (and plain HTTP) only to hosts on the job's allow-list and only on ports 80/443; private,
// loopback and link-local addresses are refused whatever name points at them. No credentials are added or read here:
// a Stick's keys stay with the engine, which makes its own API calls; the VM needs none.
import { createServer, connect, type Server, type Socket } from "node:net";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** True when `host` is on the list: an exact name, or a subdomain of a listed name ("example.com" allows "a.example.com"). */
export function hostAllowed(host: string, allow: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!name || isIP(name)) return false;
  // "*" = any public host (private addresses are still refused at connect time): the old sandbox's reach.
  if (allow.includes("*")) return true;
  return allow.some((entry) => {
    const site = entry.toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
    return site !== "" && (name === site || name.endsWith(`.${site}`));
  });
}

/** Private, loopback, link-local, CGNAT and metadata ranges a Stick must never reach. */
export function privateAddress(address: string): boolean {
  if (isIP(address) === 6) {
    const a = address.toLowerCase();
    if (a.startsWith("::ffff:")) return privateAddress(a.slice(7));
    return a === "::1" || a === "::" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe80");
  }
  const [p, q] = address.split(".").map(Number) as [number, number];
  return (
    p === 0 || p === 10 || p === 127 || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) ||
    (p === 192 && q === 168) || (p === 100 && q >= 64 && q <= 127) || p >= 224
  );
}

export type ProxyOptions = {
  listenHost: string;
  port: number;
  allow: readonly string[];
  /** Told each host the job asked for that is not on its list (queue item 66): logged, and asked about by the engine. */
  onRefuse?: (host: string) => void;
};

/** Starts one proxy for one job. Closed by the caller when the VM ends. */
export function startVmProxy(options: ProxyOptions): Promise<Server> {
  const server = createServer((client) => handle(client, options.allow, options.onRefuse));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.listenHost, () => resolve(server));
  });
}

function refuse(client: Socket, code = 403) {
  client.end(`HTTP/1.1 ${code} Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
}

function handle(client: Socket, allow: readonly string[], onRefuse?: (host: string) => void) {
  client.setTimeout(60_000, () => client.destroy());
  client.once("data", async (first: Buffer) => {
    const head = first.toString("latin1");
    const line = head.slice(0, head.indexOf("\r\n"));
    const [method, target] = line.split(" ");
    let host: string;
    let port: number;
    if (method === "CONNECT") {
      const [h, p] = (target ?? "").split(":");
      host = h ?? "";
      port = Number(p ?? 443);
    } else {
      try {
        const url = new URL(target ?? "");
        if (url.protocol !== "http:") return refuse(client);
        host = url.hostname;
        port = Number(url.port || 80);
      } catch {
        return refuse(client, 400);
      }
    }
    if (port !== 443 && port !== 80) return refuse(client);
    if (!hostAllowed(host, allow)) {
      // Only a name off the list is reported: a bad port, an IP or a private address is never something to allow.
      if (host && !isIP(host)) onRefuse?.(host.toLowerCase().replace(/\.$/, ""));
      return refuse(client);
    }
    let address: string;
    try {
      ({ address } = await lookup(host));
    } catch {
      return refuse(client, 502);
    }
    if (privateAddress(address)) return refuse(client);
    const upstream = connect(port, address, () => {
      if (method === "CONNECT") client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      else upstream.write(first);
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
}
