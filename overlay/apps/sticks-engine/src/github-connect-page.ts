// The page a person sees when GitHub sends them back (/internal/github/setup): "Connect your GitHub to <business>?".
// The link that leads here belongs to the business that made it, and a link can be sent on. So whoever pressed one that
// another business sent them reads whose it is before anything is saved (agent queue item 611). Only Connect saves: what
// was found at GitHub waits in the page itself, signed by this engine for a quarter of an hour, and no row is written.
// The page is plain HTML with no script, and no other page may show it inside itself: somebody could lay their own
// picture over the button.
import { createHmac } from "node:crypto";

import { type Installation, sameMac } from "./github-app.js";

const WAITS_SECONDS = 15 * 60;
/** Its own purpose goes into the signature, so a link's state (signState) never passes for a yes, nor the other way. */
const macOf = (payload: string, secret: string) => createHmac("sha256", secret).update(`github-connect:${payload}`).digest();

/** What the person is asked about, kept in the page until they press. */
export function signOffer(org: string, list: Installation[], secret: string, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ org, list: list.map((i) => [i.id, i.account]), until: Math.floor(now / 1000) + WAITS_SECONDS })).toString("base64url");
  return `${payload}.${macOf(payload, secret).toString("base64url")}`;
}

export function readOffer(offer: string, secret: string, now = Date.now()): { org: string; list: Installation[] } | undefined {
  const [payload, mac, more] = offer.split(".");
  if (!payload || !mac || more !== undefined || !sameMac(mac, macOf(payload, secret))) return undefined;
  const { org, list, until } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { org: string; list: [string, string][]; until: number };
  return until * 1000 < now ? undefined : { org, list: list.map(([id, account]) => ({ id, account })) };
}

/** A name that somebody else chose, as plain letters: no signs that turn or hide what stands beside it. */
function named(text: string, most = 80): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  const short = [...clean].length > most ? `${[...clean].slice(0, most - 1).join("")}…` : clean;
  return short.replace(/[&<>"']/g, (sign) => `&#${sign.charCodeAt(0)};`);
}

// The Sticks theme (agent's sticks-theme.css), as small as one page needs it. It follows the phone's light or dark.
const LOOK = `:root{color-scheme:light dark;--paper:#F6F5F2;--card:#FFFFFF;--ink:#1C1C1C;--ink2:#45423C;--line:#E2DED6}
@media(prefers-color-scheme:dark){:root{--paper:#161615;--card:#1F1F1D;--ink:#F2F0EA;--ink2:#CFCBC2;--line:#2C2B28}}
*{box-sizing:border-box;margin:0}
body{min-height:100vh;display:grid;place-items:center;padding:20px 16px;background:var(--paper);color:var(--ink);font:400 16px/1.5 Nunito,ui-sans-serif,system-ui,sans-serif}
main{width:100%;max-width:440px;display:grid;gap:18px;padding:26px 22px;background:var(--card);border:1px solid var(--line);border-radius:20px}
svg.face{width:52px;height:52px}
h1{font:900 23px/1.2 Montserrat,ui-sans-serif,system-ui,sans-serif;overflow-wrap:anywhere}
p{color:var(--ink2);overflow-wrap:anywhere}
b{color:var(--ink);font-weight:800}
ul{list-style:none;padding:0;border:1px solid var(--line);border-radius:14px}
li{display:flex;align-items:center;gap:12px;padding:12px 14px;font-weight:800;overflow-wrap:anywhere}
li+li{border-top:1px solid var(--line)}
li svg{flex:none;width:22px;height:22px;fill:var(--ink)}
form{display:grid;gap:10px}
button{width:100%;min-height:48px;padding:11px 14px;border:2px solid var(--ink);border-radius:14px;background:var(--card);color:var(--ink);font:800 15px/1.3 Montserrat,ui-sans-serif,system-ui,sans-serif;cursor:pointer}
button.main{background:var(--ink);color:var(--paper)}
button:focus-visible{outline:2px solid var(--ink);outline-offset:3px}`;
const FACE = `<svg class="face" viewBox="0 0 64 64" aria-hidden="true"><rect width="64" height="64" rx="14" fill="#0A0A0A"/><circle cx="32" cy="32" r="21" fill="#FFFFFF"/><circle cx="25" cy="28.5" r="3" fill="#0A0A0A"/><circle cx="39" cy="28.5" r="3" fill="#0A0A0A"/><path d="M25 37.5q7 5 14 0" fill="none" stroke="#0A0A0A" stroke-width="3.2" stroke-linecap="round"/></svg>`;
// GitHub's own mark, from Octicons (MIT).
const MARK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>`;

const page = (title: string, inside: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>${LOOK}</style></head><body><main>${FACE}<h1>${title}</h1>${inside}</main></body></html>`;

export const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

/** The question. `by`: the name the person who made the link signs in with; shown when it is an email. */
export function askPage(business: string, by: string, fresh: Installation[], offer: string): string {
  const name = named(business) || "this business";
  const who = by.includes("@") ? `<b>${named(by, 120)}</b> made this link. ` : "";
  return page(
    `Connect your GitHub to ${name}?`,
    `<p>Sticks of <b>${name}</b> can then work with the repositories you gave them at GitHub, in:</p>
<ul>${fresh.map((i) => `<li>${MARK}<span>${named(i.account) || "Your GitHub"}</span></li>`).join("")}</ul>
<p>${who}If you don't know this business, press Not now.</p>
<form method="post" action="setup"><input type="hidden" name="offer" value="${offer}"><button class="main" name="answer" value="connect">Connect</button><button name="answer" value="no">Not now</button></form>`,
  );
}

const names = (accounts: string[]) => {
  const some = accounts.map((a) => named(a)).filter(Boolean);
  return some.length ? ` in <b>${some.join("</b>, <b>")}</b>` : "";
};
export const connectedPage = (business: string, accounts: string[]) =>
  page("GitHub is connected", `<p>Sticks of <b>${named(business) || "your business"}</b> can now work with the repositories you picked${names(accounts)}. You can close this page.</p>`);
export const notNowPage = () =>
  page("Nothing was connected", `<p>No Stick got anything new from your GitHub. To take Sticks off it again, open Settings at GitHub, then Applications. You can close this page.</p>`);
/** Something stopped it; `why` is one of our own sentences. */
export const stoppedPage = (why: string) => page("GitHub isn't connected", `<p>${named(why, 400)}</p>`);
