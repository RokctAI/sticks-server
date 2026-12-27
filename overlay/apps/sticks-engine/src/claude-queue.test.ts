import { describe, expect, it } from "vitest";
import { freeItems } from "./claude-queue.js";

const item = (n: number, title: string, more: string) => `${n}. **${title}** (found 2026-12-22)\n   - Found: something.\n   - Repos: core. Render: no. Status: ready.\n${more}`;

describe("which queue items the dev team may hand out", () => {
  it("takes a ready one in one of its repositories, with its own words only", () => {
    const free = freeItems(`# Work queue\n## Queue (top = next)\n${item(629, "Small leftovers", "")}## Renders\nnot this\n`);
    expect(free).toEqual([expect.objectContaining({ item: 629, title: "Small leftovers", repo: "core" })]);
    expect(free[0]!.text).not.toContain("not this");
  });

  it("leaves out whatever isn't plainly free: the last status counts", () => {
    for (const more of [
      "   - Status: done (PRs core #1).\n", "   - Status: ready after 1050.\n", "   - Status: needs Ray.\n", "   - taken by: thread \"X\", 2026-12-26\n",
      "   - Render: YES, picture first.\n", "   - Repos: core, agent.\n", "   - Repos: PlatformStack.\n",
    ]) expect(freeItems(item(1, "A thing", more)), more).toEqual([]);
    expect(freeItems("5. **No status here**\n   - Repos: core. Render: no.\n")).toEqual([]);
  });

  it("leaves what a person decides about first to a person", () => {
    for (const title of ["What a refund costs", "A plan's price", "Keys in the log", "Delete old rows", "Check once on the real server", "Permissions of a guest"]) expect(freeItems(item(1, title, "")), title).toEqual([]);
  });
});
