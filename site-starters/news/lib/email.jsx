"use client";
import { useState } from "react";

/** The address shows after a press only, so that programs which collect addresses don't find it on the page. */
export function Email({ parts, label }) {
  const [shown, setShown] = useState(false);
  const back = (s) => [...s].reverse().join("");
  if (!shown) return <button type="button" onClick={() => setShown(true)}>{label}</button>;
  const to = `${back(parts[0])}@${back(parts[1])}`;
  return <a href={`mailto:${to}`}>{to}</a>;
}
