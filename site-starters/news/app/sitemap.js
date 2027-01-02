import { address, pages, posts, site } from "../lib/content.js";

export const dynamic = "force-static";
export default function sitemap() {
  const at = address();
  return [
    { url: at },
    ...posts().map((p) => ({ url: `${at}/posts/${p.slug}`, lastModified: p.corrected_on || p.date })),
    ...Object.keys(site().topics).map((t) => ({ url: `${at}/topics/${t}` })),
    ...pages().map((p) => ({ url: `${at}/${p.slug}` })),
  ];
}
