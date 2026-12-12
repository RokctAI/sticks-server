// Signatures the engine puts on its calls to a tenant's Pulsar. Pulsar checks them against the same engine secret it
// reads from its own secret file (core pulsar/stick_accounts.py and pulsar/engine_socket.py). Both formats are fixed
// by Pulsar; the test file holds vectors computed by Pulsar's Python code.
//
// - Requester: X-Requested-By-Signature "t=<unix>,v1=<hex>", HMAC-SHA256 under the engine secret of
//   "<t>\n<stick user>\n<requester, lower case>". Pulsar accepts it for 5 minutes. It is sent together with
//   X-Requested-By on every call made for a person who asked a Stick.
// - Site: X-Sticks-Signature "t=<unix>,n=<nonce>,v1=<hex>", HMAC-SHA256 under a per-site key (HMAC-SHA256 of
//   "pulsar-site:<site>" under the engine secret, hex) of "<t>\n<nonce>\nPOST\n<path>\n<site>\n<sha256 hex of body>".
import { createHash, createHmac, randomBytes } from "node:crypto";

export const REQUESTER_HEADER = "x-requested-by";
export const REQUESTER_SIGNATURE_HEADER = "x-requested-by-signature";
export const SITE_SIGNATURE_HEADER = "x-sticks-signature";

const STICK_DOMAIN = "sticks.local";
const REQUESTER_MAX = 140;

const hmacHex = (key: string, message: string) => createHmac("sha256", key).update(message).digest("hex");

/** The Pulsar user name of a Stick: "<stick id>@sticks.local". */
export function stickUserName(stickId: string): string {
  return `${stickId}@${STICK_DOMAIN}`;
}

/** The requester as Pulsar reads it: trimmed, then at most 140 characters (code points). */
export function requesterValue(requestedBy: string): string {
  return Array.from(requestedBy.trim()).slice(0, REQUESTER_MAX).join("").trim();
}

/** X-Requested-By-Signature for (stick user, requester) at unix time `ts` (seconds). */
export function requesterSignature(secret: string, stickUser: string, requestedBy: string, ts: number): string {
  const t = Math.trunc(ts);
  const mac = hmacHex(secret, `${t}\n${stickUser}\n${requestedBy.trim().toLowerCase()}`);
  return `t=${t},v1=${mac}`;
}

/**
 * The requester headers for one Pulsar call made for a Stick on behalf of a person: X-Requested-By and its signature.
 * Nothing when nobody asked (Pulsar then treats the Stick as acting on its own).
 */
export function requesterHeaders(secret: string, stickId: string, requestedBy: string | undefined, nowMs: number = Date.now()): Record<string, string> {
  const who = requesterValue(requestedBy ?? "");
  if (!who) return {};
  return {
    [REQUESTER_HEADER]: who,
    [REQUESTER_SIGNATURE_HEADER]: requesterSignature(secret, stickUserName(stickId), who, Math.floor(nowMs / 1000)),
  };
}

/** The per-site key Pulsar derives from the engine secret. One site's key never signs for another. */
export function siteSigningKey(secret: string, site: string): string {
  return hmacHex(secret, `pulsar-site:${site.trim().toLowerCase()}`);
}

/** X-Sticks-Signature for one POST to a tenant's Pulsar listener: the body is the exact bytes sent. */
export function siteSignature(secret: string, site: string, path: string, body: string | Buffer, ts: number, nonce: string): string {
  const s = site.trim().toLowerCase();
  const t = Math.trunc(ts);
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const mac = hmacHex(siteSigningKey(secret, s), `${t}\n${nonce}\nPOST\n${path}\n${s}\n${bodyHash}`);
  return `t=${t},n=${nonce},v1=${mac}`;
}

/** A fresh site signature for a call made now, with a random nonce (Pulsar accepts each nonce once). */
export function signSiteCall(secret: string, site: string, path: string, body: string | Buffer, nowMs: number = Date.now()): string {
  return siteSignature(secret, site, path, body, Math.floor(nowMs / 1000), randomBytes(12).toString("hex"));
}
