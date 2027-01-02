import Link from "next/link";
import { words } from "../lib/content.js";

export default function NotFound() {
  const w = words();
  return (
    <div className="read">
      <h1>{w.nothing_here}</h1>
      <p><Link href="/">{w.home}</Link></p>
    </div>
  );
}
