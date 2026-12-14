// One access-log line per request (breach audit trail, 2026-12-14): after a break-in we must be able to say whose
// data was read, not guess. Each line names the request (id, method, path without the query, status, bytes, time),
// the client IP, and who made it: the signed-in user and their org, or the caller key that was let in. Lines go to
// stdout as JSON with kind "access", so journald holds them and the log shipper can pick them out.
// Never logged: query strings, bodies, cookies or tokens. A session is named by a short hash only.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";

export type AccessRecord = {
  id: string;
  user?: string;
  org?: string;
  caller?: string;
  session?: string;
};

export type AccessLine = AccessRecord & {
  kind: "access";
  at: string;
  method: string;
  path: string;
  status: number;
  bytes: number;
  ms: number;
  ip?: string;
};

/** The record of the request being served; the front door fills in who, serveFetch writes the line. */
export const accessScope = new AsyncLocalStorage<AccessRecord>();

/** Names who is making the current request. Does nothing outside a request. */
export function noteAccessor(who: Omit<AccessRecord, "id">): void {
  const record = accessScope.getStore();
  if (!record) return;
  for (const [k, v] of Object.entries(who)) if (v) (record as Record<string, unknown>)[k] = v;
}

/** A short, one-way name for a session token: enough to match two lines, useless as a credential. */
export function sessionFingerprint(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/** A request id: the proxy's X-Request-Id when it is sane, else a new one. */
export function requestId(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  return value && /^[A-Za-z0-9_.:-]{8,128}$/.test(value) ? value : randomUUID();
}

export function pathOnly(url: string | undefined): string {
  const raw = url ?? "/";
  const cut = raw.indexOf("?");
  return (cut === -1 ? raw : raw.slice(0, cut)).slice(0, 512);
}

export function writeAccessLine(line: AccessLine, out: (text: string) => void = (t) => process.stdout.write(t + "\n")): void {
  out(JSON.stringify(line));
}
