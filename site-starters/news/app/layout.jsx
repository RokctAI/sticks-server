import Link from "next/link";
import { address, pages, site, words } from "../lib/content.js";
import "./globals.css";

export function generateMetadata() {
  const s = site();
  return {
    metadataBase: new URL(address()),
    title: { default: s.name, template: `%s | ${s.name}` },
    description: s.tagline,
    alternates: { types: { "application/rss+xml": "/feed.xml" } },
    openGraph: { siteName: s.name, type: "website" },
  };
}

export const viewport = { width: "device-width", initialScale: 1, colorScheme: "light dark" };

export default function Layout({ children }) {
  const s = site();
  const w = words();
  const topics = Object.entries(s.topics);
  return (
    <html lang={s.language} style={{ "--chosen": s.color }}>
      <body>
        <a className="skip" href="#stories">{w.skip}</a>
        <header>
          <p className="name"><Link href="/">{s.name}</Link></p>
          <p className="tagline">{s.tagline}</p>
          {topics.length > 1 && <nav>{topics.map(([slug, name]) => <Link key={slug} href={`/topics/${slug}`}>{name}</Link>)}</nav>}
        </header>
        <main id="stories">{children}</main>
        {s.advert && (
          <aside>
            <p className="label paid">{w.advert}</p>
            <p><a href={s.advert.link} rel="sponsored nofollow noopener">{s.advert.text}</a></p>
            <p className="when">{s.advert.by}</p>
          </aside>
        )}
        <footer>
          <nav>{pages().map((p) => <Link key={p.slug} href={`/${p.slug}`}>{p.title}</Link>)}</nav>
          <p>{s.name}</p>
        </footer>
      </body>
    </html>
  );
}
