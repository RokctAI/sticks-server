// A small node:http listener for a Fetch-style app (Hono's app.fetch). This folder has no package.json,
// so it does not depend on @hono/node-server; the conversion is the standard Node one.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { startHeapGuard } from "./heap-guard.js";
import { accessScope, pathOnly, requestId, writeAccessLine, type AccessRecord } from "./access-log.js";

/**
 * What the Node side hands to app.fetch as its environment. Hono's getConnInfo (used by upstream's
 * client-IP resolver) reads the socket from `incoming`, exactly as @hono/node-server does.
 */
export type NodeEnv = { incoming: IncomingMessage; outgoing: ServerResponse };
export type FetchApp = { fetch: (request: Request, env: NodeEnv) => Response | Promise<Response> };

export function toRequest(req: IncomingMessage): Request {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = req.method ?? "GET";
  const init: RequestInit & { duplex?: "half" } = { method, headers };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req) as ReadableStream;
    init.duplex = "half";
  }
  return new Request(url, init);
}

/**
 * Resolves on drain, or when the client has gone (so a dead socket never blocks the loop). If the
 * response is already closed or ended, 'close' or 'drain' will not fire again, so return at once.
 */
export function waitForDrain(res: ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

/**
 * Copies the body to the socket, one chunk at a time, honouring backpressure. If the client
 * disconnects mid-stream, the body is cancelled and reading stops, so the app's stream (a model
 * reply, a long poll) does not keep producing into nothing.
 */
export async function writeResponse(response: Response, res: ServerResponse): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader("set-cookie", cookies);
  if (!response.body) {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  let gone = false;
  const onClose = () => {
    if (res.writableFinished) return;
    gone = true;
    void reader.cancel().catch(() => undefined);
  };
  res.once("close", onClose);
  try {
    while (!gone) {
      const { done, value } = await reader.read();
      if (done || gone) break;
      if (!res.write(value)) await waitForDrain(res);
    }
    if (!gone) res.end();
  } catch {
    // The app's stream failed mid-body: the status is already sent, so end the response.
    if (!gone) res.end();
  } finally {
    res.off("close", onClose);
  }
}

/** Listens on host:port and hands each request to app.fetch. Returns the Node server. */
export function serveFetch(app: FetchApp, port: number, host: string): Server {
  const server = createServer((req, res) => {
    // Every request gets an access-log line (access-log.ts), written when the response finishes or the client goes.
    const record: AccessRecord = { id: requestId(req.headers["x-request-id"]) };
    const started = performance.now();
    // The address belongs to the connection, which may be gone by the time the line is written.
    const ip = req.socket.remoteAddress;
    let bytes = 0;
    const write = res.write.bind(res);
    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (chunk && typeof (chunk as { length?: unknown }).length === "number") bytes += (chunk as { length: number }).length;
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof res.write;
    res.setHeader("x-request-id", record.id);
    res.once("close", () => {
      writeAccessLine({
        kind: "access", at: new Date().toISOString(), ...record, method: req.method ?? "GET", path: pathOnly(req.url),
        status: res.writableFinished ? res.statusCode : 499, bytes, ms: Math.round(performance.now() - started),
        ip,
      });
    });
    void accessScope.run(record, async () => {
      try {
        const response = await app.fetch(toRequest(req), { incoming: req, outgoing: res });
        await writeResponse(response, res);
      } catch {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      }
    });
  });
  server.listen(port, host);
  startHeapGuard(server);
  return server;
}
