// Hub reliability engineer Stick (Ray 2026-12-09; role "Reliability engineer" 2026-12-11: code watches; the Stick only fixes bugs). The hub's code
// (core pulsar/error_watch.py) watches the Error Log and wakes the Stick only for a new kind of error; these helpers
// file each problem once as a Bug on the product's roadmap. Fixes go to builders (develop only).

export type BugSignal =
  | { source: "error_log"; method: string; error: string; site?: string }
  | { source: "status"; service: string; state: "down" | "degraded" }
  | { source: "thumbs_down"; reason: string; stick?: string; language?: string };

export type RoadmapBug = { feature: string; type: "Bug"; status: "Bugs"; explanation: string; fingerprint: string };

/** Volatile parts (numbers, ids, quoted values) are dropped so repeats of one bug share a fingerprint. */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/'[^']*'|"[^"]*"/g, "?")
    .replace(/[0-9a-f]{8,}|\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

export function fingerprint(s: BugSignal): string {
  switch (s.source) {
    case "error_log":
      return `error_log:${s.method}:${normalise(s.error.split("\n").filter(Boolean).pop() ?? s.error)}`;
    case "status":
      return `status:${s.service}`;
    case "thumbs_down":
      return `thumbs_down:${normalise(s.reason)}`;
  }
}

function title(s: BugSignal): string {
  switch (s.source) {
    case "error_log":
      return `Error in ${s.method}`;
    case "status":
      return `${s.service} is ${s.state}`;
    case "thumbs_down":
      return `Thumbs-down: ${s.reason}`.slice(0, 140);
  }
}

/**
 * Turns new signals into roadmap Bugs: one Bug per fingerprint, skipping ones already filed. The count of
 * repeats goes in the explanation. Thumbs-downs carry no message text (anonymised: only the reason).
 */
export function bugsToFile(signals: BugSignal[], alreadyFiled: Set<string>): RoadmapBug[] {
  const groups = new Map<string, { first: BugSignal; count: number }>();
  for (const s of signals) {
    const fp = fingerprint(s);
    if (alreadyFiled.has(fp)) continue;
    const g = groups.get(fp);
    if (g) g.count += 1;
    else groups.set(fp, { first: s, count: 1 });
  }
  return [...groups.entries()].map(([fp, { first, count }]) => ({
    feature: title(first),
    type: "Bug",
    status: "Bugs",
    explanation: `Found by the hub reliability engineer Stick (${first.source}), seen ${count} time(s). Fingerprint: ${fp}`,
    fingerprint: fp,
  }));
}
