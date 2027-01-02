import { notFound } from "next/navigation";
import { day, posts, site, words } from "../../../lib/content.js";
import { Card, Label, Text } from "../../../lib/story.jsx";

export const dynamicParams = false;
export const generateStaticParams = () => posts().map(({ slug }) => ({ slug }));
const find = async (params) => {
  const { slug } = await params;
  return posts().find((p) => p.slug === slug) ?? notFound();
};

export async function generateMetadata({ params }) {
  const p = await find(params);
  const pictures = p.picture ? { images: [{ url: p.picture, alt: p.picture_alt }] } : {};
  return { title: p.title, description: p.summary, alternates: { canonical: `/posts/${p.slug}` }, openGraph: { type: "article", title: p.title, description: p.summary, publishedTime: p.date, ...pictures } };
}

export default async function Story({ params }) {
  const p = await find(params);
  const s = site();
  const w = words();
  const more = posts().filter((o) => o.topic === p.topic && o.slug !== p.slug && !o.sponsor).slice(0, 3);
  return (
    <>
      <article className="read">
        <Label post={p} />
        <h1>{p.title}</h1>
        <p className="summary">{p.summary}</p>
        <p className="when">{p.by && `${p.by}, `}<time dateTime={p.date}>{day(p.date, s.language)}</time></p>
        {p.correction && <p className="note"><strong>{w.correction}, {day(p.corrected_on, s.language)}:</strong> {p.correction}</p>}
        {p.picture && <figure><img src={p.picture} alt={p.picture_alt} /><figcaption>{w.picture} {p.picture_from}</figcaption></figure>}
        <Text paid={Boolean(p.sponsor)}>{p.text}</Text>
      </article>
      {more.length > 0 && <section className="more"><h2>{w.more} {s.topics[p.topic]}</h2><div className="grid">{more.map((o) => <Card key={o.slug} post={o} />)}</div></section>}
    </>
  );
}
