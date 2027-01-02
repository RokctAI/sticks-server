import { describe, expect, it } from "vitest";
import { isConversationalRun } from "../../../packages/core/src/runs/run-state.ts";
import { briefChange, briefLines, CHIEF_BRIEF_NOTE, chiefBriefNote } from "./teammate-brief.js";

// The card for a change in what a Stick does, and who is told to make it itself (Ray 2027-01-02, agent queue item 1330).
describe("what a new text changes", () => {
  const SHORT = "<!-- sticks:short-replies -->\nBe brief.\n<!-- /sticks:short-replies -->";

  it("is told line by line, without the platform's own lines", () => {
    expect(briefChange(`A.\nB.\n${SHORT}`, `A.\n  C.\n${SHORT}`)).toEqual({ added: ["C."], gone: ["B."], platform: [] });
    expect(briefChange(`A.\n${SHORT}`, "A.")).toEqual({ added: [], gone: [], platform: ["short replies"] });
  });

  it("is never told as nothing", () => {
    expect(briefLines("A.\nB.", "B.\nA.")).toEqual(["Only the order or the spacing of the words changes."]);
    expect(briefLines("", "* A.\n- B.")).toEqual(["New:", "- A.", "- B.", "\nEverything else stays as it is."]);
    expect(briefLines(undefined, "A.")).toEqual(["The new words, in full:", "- A."]);
  });
});

describe("a chief of staff changes it by itself", () => {
  const bot = { spaceId: "s", userId: "ann", spawnKey: null as string | null, description: "Chief of Staff", parentBotId: null };
  const note = (over: Partial<typeof bot>, r = { botId: "b", userId: "ann", trigger: "user" }) => chiefBriefNote(async () => [{ ...bot, ...over }], r, isConversationalRun);

  it("is told to the chief in its own owner's chat, and to nobody else", async () => {
    expect(await note({})).toBe(CHIEF_BRIEF_NOTE);
    expect(await note({ description: "HR" })).toBeUndefined();
    expect(await note({}, { botId: "b", userId: "mo", trigger: "user" })).toBeUndefined();
    for (const trigger of ["routine", "bot_message", "messaging"]) expect(await note({}, { botId: "b", userId: "ann", trigger })).toBeUndefined();
  });
});
