import { address, posts, site } from "../../lib/content.js";

export const dynamic = "force-static";
const safe = (v) => v.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function GET() {
  const s = site();
  const at = address();
  const items = posts().slice(0, 30).map((p) => `<item><title>${safe(p.title)}</title><link>${at}/posts/${p.slug}</link><guid>${at}/posts/${p.slug}</guid><pubDate>${new Date(p.date).toUTCString()}</pubDate><description>${safe(p.summary)}</description></item>`);
  const body = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${safe(s.name)}</title><link>${at}</link><description>${safe(s.tagline)}</description><language>${s.language}</language>${items.join("")}</channel></rss>`;
  return new Response(body, { headers: { "content-type": "application/rss+xml; charset=utf-8" } });
}
