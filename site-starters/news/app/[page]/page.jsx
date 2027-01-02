import { notFound } from "next/navigation";
import { pages } from "../../lib/content.js";
import { PageText } from "../../lib/story.jsx";

export const dynamicParams = false;
export const generateStaticParams = () => pages().map(({ slug }) => ({ page: slug }));
const find = async (params) => {
  const { page } = await params;
  return pages().find((p) => p.slug === page) ?? notFound();
};

export async function generateMetadata({ params }) {
  return { title: (await find(params)).title };
}

export default async function Page({ params }) {
  const p = await find(params);
  return (
    <article className="read">
      <h1>{p.title}</h1>
      <PageText text={p.text} />
    </article>
  );
}
