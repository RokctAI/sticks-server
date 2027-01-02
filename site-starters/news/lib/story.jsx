import Link from "next/link";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import { day, posts, site, words } from "./content.js";
import { Email } from "./email.jsx";

/** Text of a story or a page. HTML in it shows as text and never runs. */
export function Text({ children, paid = false }) {
  const a = ({ href = "", children: inside }) =>
    href.startsWith("/") || href.startsWith("#") ? <Link href={href}>{inside}</Link> : <a href={href} rel={paid ? "sponsored nofollow noopener" : "noopener"}>{inside}</a>;
  const table = ({ children: inside }) => <div className="wide"><table>{inside}</table></div>;
  return <Markdown remarkPlugins={[gfm]} components={{ a, table, h1: "h2" }}>{children}</Markdown>;
}

/** A page's text with what it may ask for: [[name]], [[tagline]], and on a line of their own [[email]] and [[corrections]]. */
export function PageText({ text }) {
  const s = site();
  const w = words();
  const plain = text.replaceAll("[[name]]", s.name).replaceAll("[[tagline]]", s.tagline.replace(/\.$/, ""));
  return plain.split(/^(\[\[(?:email|corrections)\]\])$/m).map((part, i) => {
    if (part === "[[email]]") {
      const { before_at: a, after_at: b } = s.email ?? {};
      const back = (v) => [...v].reverse().join("");
      return a && b ? <p key={i}><Email parts={[back(a), back(b)]} label={w.show_email} /></p> : null;
    }
    if (part === "[[corrections]]") {
      const put = posts().filter((p) => p.correction).sort((x, y) => y.corrected_on.localeCompare(x.corrected_on));
      if (!put.length) return <p key={i}>{w.no_corrections}</p>;
      return <ul key={i}>{put.map((p) => <li key={p.slug}>{day(p.corrected_on, s.language)}, <Link href={`/posts/${p.slug}`}>{p.title}</Link>: {p.correction}</li>)}</ul>;
    }
    return <Text key={i}>{part}</Text>;
  });
}

export function Label({ post }) {
  const s = site();
  if (post.sponsor) return <p className="label paid">{words().sponsored} {post.sponsor}</p>;
  return <p className="label"><Link href={`/topics/${post.topic}`}>{s.topics[post.topic]}</Link></p>;
}

export function Card({ post, lead = false }) {
  const Title = lead ? "h2" : "h3";
  return (
    <article className={lead ? "card lead" : "card"}>
      {post.picture && <Link href={`/posts/${post.slug}`} tabIndex={-1} aria-hidden="true"><img src={post.picture} alt="" /></Link>}
      <div>
        <Label post={post} />
        <Title><Link href={`/posts/${post.slug}`}>{post.title}</Link></Title>
        <p className="summary">{post.summary}</p>
        <p className="when"><time dateTime={post.date}>{day(post.date, site().language)}</time></p>
      </div>
    </article>
  );
}

export function Stories({ list, lead = false }) {
  const [first, ...rest] = list;
  if (!first) return <p className="empty">{words().first_stories}</p>;
  return (
    <>
      {lead && <Card post={first} lead />}
      {(lead ? rest : list).length > 0 && <div className="grid">{(lead ? rest : list).map((p) => <Card key={p.slug} post={p} />)}</div>}
    </>
  );
}
