import { notFound } from "next/navigation";
import { posts, site } from "../../../lib/content.js";
import { Stories } from "../../../lib/story.jsx";

export const dynamicParams = false;
export const generateStaticParams = () => Object.keys(site().topics).map((topic) => ({ topic }));

export async function generateMetadata({ params }) {
  return { title: site().topics[(await params).topic] };
}

export default async function Topic({ params }) {
  const { topic } = await params;
  const name = site().topics[topic] ?? notFound();
  return (
    <>
      <h1 className="topic">{name}</h1>
      <Stories list={posts().filter((p) => p.topic === topic)} />
    </>
  );
}
