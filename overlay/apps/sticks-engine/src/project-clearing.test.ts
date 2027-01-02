import { describe, expect, it } from "vitest";
import { toolAsksInEveryMode, toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { askWords, type Look } from "./ask-words.js";
import { NEW_WORK_TOOLS } from "./mailbox-check.js";
import { ARCHIVE_PROJECT_PATH, clearProjects, type ClearingDeps, DELETE_PROJECT_PATH, lookAtProjects, namedProjects, NO_WORD, PROJECTS_AT_ONCE } from "./project-clearing.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";

const RAY = "ray@hub.test";
const DESKS = { name: "PROJ-0001", title: "School desks", archived: false, tasks: 2, files: 1, in_books: 0 };
const WELL = { name: "PROJ-0002", title: "Borehole", archived: false, tasks: 0, files: 0, in_books: 0 };

describe("a person tells a Stick to archive or delete projects (Ray 2027-01-01)", () => {
  const sent: Array<{ stick: string; body: unknown }> = [];
  const deps = (answer: Record<string, unknown> | undefined): ClearingDeps => ({
    pulsar: async (stick, body) => {
      sent.push({ stick, body });
      return answer;
    },
  });
  const did = (...rows: Array<Record<string, unknown>>) => ({ ok: true, projects: rows, not_found: [], more_than_one: [] });

  it("sends the step with the name of the person who asked, and says what became of each", async () => {
    expect(await clearProjects(deps(did({ ...DESKS, done: "archived" })), "ethan", RAY, "archive_project", { projects: [" School desks ", "School desks"] })).toEqual({ status: 200, body: { archived: ["School desks"] } });
    expect(sent.at(-1)).toEqual({ stick: "ethan", body: { projects: ["School desks"], action: "archive", asked_by: RAY } });
    expect((await clearProjects(deps(did({ ...DESKS, done: "back" })), "ethan", RAY, "archive_project", { projects: ["PROJ-0001"], bring_back: true })).body).toEqual({ back: ["School desks"] });
    expect(sent.at(-1)!.body).toMatchObject({ action: "bring_back" });
    const both = await clearProjects(deps(did({ ...DESKS, done: "deleted" }, { ...WELL, in_books: 1, done: "in_books" })), "ethan", RAY, "delete_project", { projects: ["PROJ-0001", "PROJ-0002"], bring_back: true });
    expect(both).toMatchObject({ status: 200, body: { deleted: ["School desks"], not_deleted: ["Borehole"], why: expect.stringContaining("archive_project") } });
    expect(sent.at(-1)!.body).toMatchObject({ action: "delete" });
  });

  it("does nothing with nobody's word, no name or too many", async () => {
    const before = sent.length;
    for (const who of [undefined, "", " "]) expect(await clearProjects(deps(did()), "ethan", who, "delete_project", { projects: ["PROJ-0001"] })).toEqual({ status: 403, body: { error: NO_WORD } });
    for (const projects of [undefined, [], [""], [1], ["x".repeat(201)], Array(PROJECTS_AT_ONCE + 1).fill("a")]) expect((await clearProjects(deps(did()), "ethan", RAY, "archive_project", { projects })).status).toBe(400);
    expect(sent).toHaveLength(before);
    expect(namedProjects("PROJ-0001")).toEqual(["PROJ-0001"]);
    // A run nobody asked for, or that the engine gave a Stick, never carries a person's name for them.
    for (const tool of ["archive_project", "delete_project"]) expect(NEW_WORK_TOOLS).toContain(tool);
  });

  it("says why Pulsar refused, and never that something was done", async () => {
    const one = { projects: ["PROJ-0001"] };
    expect(await clearProjects(deps({ ok: false, reason: "not_allowed" }), "ethan", RAY, "delete_project", one)).toMatchObject({ status: 403, body: { error: expect.stringContaining("may not") } });
    expect(await clearProjects(deps({ ok: false, reason: "read_only" }), "ethan", RAY, "delete_project", one)).toMatchObject({ status: 400, body: { error: expect.stringContaining("plan is stopped") } });
    for (const answer of [{ ok: false, reason: "not_found" }, { ok: false }]) expect((await clearProjects(deps(answer), "ethan", RAY, "delete_project", one)).body.error).toMatch(/Nothing was changed/);
    expect((await clearProjects(deps(undefined), "ethan", RAY, "delete_project", one)).status).toBe(503);
    const down: ClearingDeps = { pulsar: async () => { throw new Error("down"); } };
    expect((await clearProjects(down, "ethan", RAY, "delete_project", one)).status).toBe(503);
    const which = await clearProjects(deps({ ok: true, projects: [DESKS], not_found: ["Desk"], more_than_one: ["Well"] }), "ethan", RAY, "delete_project", { projects: ["PROJ-0001", "Desk", "Well"] });
    expect(which).toMatchObject({ status: 400, body: { error: expect.stringMatching(/no project called "Desk", and more than one project is called "Well"\. Nothing was changed/) } });
  });

  it("is offered to every Stick; a delete asks each time, an archive goes on the person's word", () => {
    for (const [tool, path] of [["archive_project", ARCHIVE_PROJECT_PATH], ["delete_project", DELETE_PROJECT_PATH]] as const) {
      expect(hiddenStickTools(new Set())).not.toContain(tool);
      expect(stickToolRequest(tool, { projects: ["PROJ-0001"] }, { stickId: "s", threadId: "t" }, new Set())).toMatchObject({ method: "POST", path, body: { projects: ["PROJ-0001"] } });
      expect(toolResultTaintsRun(tool)).toBe(false);
    }
    expect([toolRequiresApproval("delete_project", false), toolAsksInEveryMode("delete_project")]).toEqual([true, true]);
    expect([toolRequiresApproval("archive_project", false), toolAsksInEveryMode("archive_project")]).toEqual([false, false]);
  });

  describe("the card of a delete", () => {
    const card = (answer: Record<string, unknown> | undefined, projects: unknown = ["PROJ-0001"]) => {
      const look: Look = async (tool, args) => (tool === "projects_look" ? lookAtProjects(deps(answer), "ethan", RAY, args.projects) : undefined);
      return askWords({ tool: "delete_project", args: { projects }, text: "Allow Delete project?", detail: "", reason: "", stick: "ethan", thread: "t", run: "r" }, look);
    };

    it("names the project and what goes with it, and marks no answer", async () => {
      expect(await card(did(DESKS))).toEqual({
        text: "Delete the project “School desks” for good?\n\nIts 2 tasks and 1 file go with it.\nYou can't bring it back.",
        about: "Delete the project “School desks” for good", action: "Delete projects", yes: true, recommend: false,
      });
      expect(sent.at(-1)!.body).toEqual({ projects: ["PROJ-0001"], action: "delete", asked_by: RAY, look: 1 });
      const two = await card(did(DESKS, WELL), ["PROJ-0001", "PROJ-0002"]);
      expect(two.text).toBe("Delete 2 projects for good?\n\n- School desks, with its 2 tasks and 1 file\n- Borehole\nYou can't bring them back.");
      expect(two.about).toBe("Delete 2 projects for good: School desks, Borehole");
    });

    it("says which one the books keep, and offers no yes when nothing can go or nobody knows what would", async () => {
      const kept = { ...WELL, in_books: 1 };
      const some = await card(did(DESKS, kept), ["PROJ-0001", "PROJ-0002"]);
      expect(some.text).toContain("Borehole stays, because an invoice");
      expect(some).toMatchObject({ yes: true, about: "Delete the project “School desks” for good" });
      const none = await card(did(kept), ["PROJ-0002"]);
      expect(none.yes).toBe(false);
      expect(none.text).toContain("I can archive it instead");
      for (const answer of [undefined, { ok: false, reason: "not_allowed" }, { ok: true, projects: [], not_found: ["PROJ-0001"], more_than_one: [] }]) expect((await card(answer)).yes).toBe(false);
    });
  });
});
