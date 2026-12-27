import { describe, expect, it } from "vitest";
import { codeJobCard, startPrompt } from "./code-jobs.js";

const JOB = { id: "j1", title: "Fix the total", question: "Should I fix the total?", job: "The total leaves out VAT.", repo: "acme/website", change: "draft" as const, credits: 200 };

describe("the code job card", () => {
  it("says it all in words too, for an app that can't draw it", () => {
    const card = codeJobCard(JOB);
    expect(card.text).toBe("Should I fix the total?\nThe total leaves out VAT.\nWhere: acme/website. I make a draft of the change. Nothing goes live from this: I ask you again for that. I stop at 200 credits.");
    expect(JSON.parse(card.detail)).toEqual({ code_job: JOB });
    expect(card.actions.map((a) => a.id)).toEqual(["start", "not_now"]);
    expect(codeJobCard({ ...JOB, change: "look" }).text).toContain("I only look, and change nothing.");
  });

  it("tells the Stick what the Start covers, and never to merge", () => {
    expect(startPrompt(JOB)).toMatch(/The total leaves out VAT\..*opens as a draft.*Never merge it/);
    const look = startPrompt({ ...JOB, change: "look" });
    expect(look).toMatch(/only look/);
    expect(look).not.toContain("github_create_branch");
  });
});
