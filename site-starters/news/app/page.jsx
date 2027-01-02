import { posts, site } from "../lib/content.js";
import { Stories } from "../lib/story.jsx";

export default function Home() {
  return (
    <>
      <h1 className="unseen">{site().name}</h1>
      <Stories list={posts()} lead />
    </>
  );
}
