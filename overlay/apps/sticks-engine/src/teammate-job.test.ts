import { describe, expect, it } from "vitest";
import { SAY } from "./ask-words.js";
import { CHIEF_HIRING, HR_HIRING, JOB_CHANGE } from "./hiring.js";
import { jobAccess } from "./record-access.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { ROLE_START, roleBlock } from "./role-training.js";
import { CHIEF_BRIEF_NOTE } from "./teammate-brief.js";
import { trainingRoles } from "./stick-training.js";
import { afterChange, jobLines, keepPlatformLines, newJob, ownWordsMark } from "./teammate-job.js";

// One yes changes a Stick's job too, in plain words, and it is said when it is done (Ray 2027-01-02, agent queue item 1330).
const CASHIER = { spawnKey: null, description: "Cashier\nTakes the cash. (She/her)" };
const ROLE = roleBlock(["Cashier"]);
const TASKS = "<!-- sticks:my-tasks -->\nBuy milk.\n<!-- /sticks:my-tasks -->";

describe("a new job", () => {
  it("keeps the pronouns, whatever the new words say", () => {
    expect(newJob(CASHIER, "Sales\nWrites down what you sell.")).toEqual({ description: "Sales\nWrites down what you sell. (She/her)" });
    expect(newJob(CASHIER, "Sales (He/him)")).toEqual({ description: "Sales (She/her)" });
    expect(newJob({ spawnKey: null, description: "Cashier" }, "Sales")).toEqual({ description: "Sales" });
  });

  it("never gives the power to hire, nor takes it", () => {
    for (const said of ["HR", "Chief of Staff", "human resources"]) expect(newJob(CASHIER, said)).toHaveProperty("error");
    for (const was of ["HR", "Chief of Staff"]) expect(newJob({ spawnKey: null, description: was }, "Sales")).toHaveProperty("error");
    expect(newJob({ spawnKey: null, description: "HR" }, "HR\nHires.")).toEqual({ description: "HR\nHires." });
  });

  it("as a sales recorder opens what a cashier opens, and has training of its own", () => {
    const access = (description: string) => jobAccess({ spawnKey: null, description, parentBotId: null });
    expect(access("Sales recorder\nWrites down sales.")).toEqual(access("Cashier"));
    expect(trainingRoles({ spawnKey: null, description: "Sales recorder (She/her)" })).toEqual(["Sales recorder"]);
    const pack = ROLE_PACKS["Sales recorder"]!.base;
    for (const words of ["no cash-up", "record_sale at once", "no refunds or discounts"]) expect(pack).toContain(words);
  });

  it("needs a title", () => {
    expect(newJob(CASHIER, "(She/her)")).toHaveProperty("error");
    expect(newJob(CASHIER, "x".repeat(61))).toHaveProperty("error");
  });
});

describe("the platform's own lines", () => {
  it("stay as they are, left out, changed or made up", () => {
    const now = `Sell.\n\n${ROLE}\n\n${TASKS}`;
    expect(keepPlatformLines(now, "Write.")).toBe(`Write.\n\n${ROLE}\n\n${TASKS}`);
    expect(keepPlatformLines(now, `Write.\n${TASKS.replace("milk", "bread")}\nEnd.`)).toBe(`Write.\n${TASKS}\nEnd.\n\n${ROLE}`);
    expect(keepPlatformLines("Sell.", `Write.\n${ROLE}`)).toBe("Write.");
    expect(keepPlatformLines(now, `${ROLE}\n${ROLE}\nWrite.`).split(ROLE_START)).toHaveLength(2);
    expect(keepPlatformLines(now, now)).toBe(now);
  });
});

describe("the mark of a Stick's own words", () => {
  it("stays while only the platform's lines or the spacing change", () => {
    expect(ownWordsMark(`Sell.\n\n${ROLE}`)).toBe(ownWordsMark(`${TASKS}\nSell. \n`));
    expect(ownWordsMark("Sell.")).not.toBe(ownWordsMark("Buy."));
  });
});

describe("the card", () => {
  it("names the old and the new job, and says nothing when it stays", () => {
    expect(jobLines("Cashier (She/her)", "Sales\nWrites down what you sell. (She/her)")).toEqual(["Job: Cashier becomes Sales.", "In the team list: Writes down what you sell.", ""]);
    expect(jobLines("", "Sales")).toEqual(["Job: Sales.", ""]);
    expect(jobLines("Cashier", "cashier")).toEqual([]);
  });

  it("holds it above what is new and what goes", async () => {
    const look = async () => ({ name: "Tammy", instructions: `Count the cash.\n\n${ROLE}`, description: "Cashier" });
    const say = await SAY.set_child_instructions!({ botId: "t", botName: "Tammy", instructions: `Write.\n\n${ROLE}`, description: "Sales", previousDescription: "Cashier" }, look);
    expect(say).toEqual({
      ask: "Change what Tammy does?",
      action: "Change what a Stick does",
      more: ["Job: Cashier becomes Sales.", "", "New:", "- Write.", "\nNo longer:", "- Count the cash.", "\nEverything else stays as it is."],
    });
  });
});

describe("after the yes", () => {
  const run = async (was: string, is: string, instructions = "") => {
    const trained: string[] = [];
    const told = await afterChange(async (id) => trained.push(id), { botId: "t", name: "Tammy", before: { instructions, description: was }, description: is });
    return { trained, told };
  };

  it("trains it for the new job at once, and says that it is done and where it shows", async () => {
    const { trained, told } = await run("Cashier (She/her)", "Sales (She/her)");
    expect(trained).toEqual(["t"]);
    expect(told).toContain(`"Done: Tammy's job is Sales now, and Tammy works by the new words."`);
    expect(told).toContain("Tammy's settings");
  });

  it("leaves a Stick from before the training alone when its job stays", async () => {
    const { trained, told } = await run("Cashier", "Cashier");
    expect(trained).toEqual([]);
    expect(told).toContain('"Done: Tammy works by the new words."');
    expect((await run("Cashier", "Cashier", ROLE)).trained).toEqual(["t"]);
  });

  it("is told to whoever may make the change", () => {
    for (const words of [HR_HIRING, CHIEF_BRIEF_NOTE]) expect(words).toContain(JOB_CHANGE.trim());
    expect(CHIEF_HIRING).not.toContain(JOB_CHANGE);
  });
});
