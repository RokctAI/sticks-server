// The work queue (.rokct/sessions/queue.md in the agent repository) as the dev team reads it (claude-team.ts): which items
// may be handed to Claude Code without a person looking first. Pure; tested. Whatever isn't plainly free is left out.

export type QueueItem = { item: number; title: string; repo: string; text: string };

/** The repositories the dev team may give work in. */
export const TEAM_REPOS: readonly string[] = ["agent", "core"];

/** What a person decides about first, by an item's title: never handed out by itself. */
const PERSON_FIRST = /\b(money|pay|paying|pays|paid|payments?|prices?|pricing|credits?|refunds?|security|secrets?|keys?|passwords?|passphrase|permissions?|delet\w*|eras\w*|legal|terms|privacy|licen[cs]e\w*|live server|real server)\b/i;

const last = (text: string, re: RegExp): string | undefined => [...text.matchAll(re)].at(-1)?.[1];

/** The items that are ready, claimed by nobody, need no picture, and sit in one of the team's repositories only. */
export function freeItems(queue: string): QueueItem[] {
  const out: QueueItem[] = [];
  for (const text of queue.split(/^(?=\d+\. \*\*)/m)) {
    const head = /^(\d{1,6})\. \*\*(.+?)\*\*([^\n]*)/.exec(text);
    if (!head) continue;
    // The next heading ends the last item of a part.
    const own = text.split(/^#{1,3} /m)[0]!.trim();
    if (/taken by/i.test(own) || PERSON_FIRST.test(`${head[2]} ${head[3]}`)) continue;
    if (!/^ready(?! (after|once|when|for|if|until))\b/i.test(last(own, /Status: *([^\n]*)/g) ?? "")) continue;
    if (!/^no\b/i.test(last(own, /Render: *([^\n]*)/g) ?? "")) continue;
    const repos = (last(own, /Repos?: *([^.\n]*)/g) ?? "").replace(/\([^)]*\)/g, "").split(/[,;/]| and /).map((r) => r.trim().toLowerCase()).filter(Boolean);
    if (repos.length !== 1 || !TEAM_REPOS.includes(repos[0]!)) continue;
    out.push({ item: Number(head[1]), title: head[2]!.replace(/\s+/g, " ").trim().slice(0, 160), repo: repos[0]!, text: own.slice(0, 8000) });
  }
  return out;
}
