import { describe, expect, it } from "vitest";
import { toolRequiresApproval, toolResultTaintsRun } from "../../../packages/core/src/runs/action-approval.ts";
import { isDeferredTool } from "../../../packages/adapters/src/tools/builtin-tool-bridge.ts";
import { describeToolActivity } from "../../../packages/adapters/src/runtime/pi/tools/tool-activity.ts";
import { FIND_PLACES_TOOL, findPlaces, type PlacesDeps, placesNote, PLACES_PATH, PLACES_READY_CMD, PLACES_SEARCH_CMD, PlacesReady, READY_MS } from "./places.js";
import { hiddenStickTools, stickToolRequest } from "./stick-tools.js";
import { estimate } from "./tool-facts.js";

// A Stick finds places (Ray 2026-12-30: "Can sticks get a map?"). Pulsar and Google are stand-ins: plugins google_maps tests its own side.
const CARD = "0123456789abcdef";
const TYRES = { name: "Tyre World", link: "https://maps.google.com/?cid=1" };
const OK = { status: "ok", places: [TYRES, { name: "Wheel Inn", link: "https://maps.google.com/?cid=2" }], about: "Two shops [1] [2].", card: CARD };
let sent: Array<{ stick: string; asked?: string; cmd: string; payload: unknown }> = [];
const deps = (answer: unknown, country: string | undefined = "ZA"): PlacesDeps => {
  sent = [];
  return {
    country: async () => country,
    gateway: async (stick, asked) => async (cmd, payload) => {
      sent.push({ stick, ...(asked ? { asked } : {}), cmd, payload });
      if (answer instanceof Error) throw answer;
      return answer as Record<string, unknown>;
    },
  };
};
const find = (answer: unknown, body: Record<string, unknown> = { query: "tyre shops in Polokwane" }, asked: string | undefined = "ann@acme.co") => findPlaces(deps(answer), "sam", asked, body);

describe("find_places (patch 0159)", () => {
  it("goes to the engine's own route, asks nobody, and its answer counts as text from outside", () => {
    expect(stickToolRequest(FIND_PLACES_TOOL, { query: "x", stick_id: "evil" }, { stickId: "sam", threadId: "t" }, new Set())).toEqual({
      plugin: "places", method: "POST", path: PLACES_PATH, body: { query: "x", stick_id: "sam", thread_id: "t" },
    });
    expect(toolRequiresApproval(FIND_PLACES_TOOL, false, true)).toBe(false);
    expect(toolResultTaintsRun(FIND_PLACES_TOOL)).toBe(true);
    expect(hiddenStickTools(new Set())).not.toContain(FIND_PLACES_TOOL);
    expect(isDeferredTool(FIND_PLACES_TOOL)).toBe(false);
    expect(describeToolActivity(FIND_PLACES_TOOL, { query: "tyre shops" })).toBe("Looking on the map: tyre shops");
    // "2000 businesses around me" is no job for it: a day holds a few searches.
    expect(estimate("Get me 2000 businesses around Musina", FIND_PLACES_TOOL, {})).toBeUndefined();
  });

  it("the Stick gets names and the card's number; no link and no place on the map goes through it", async () => {
    const r = await find(OK);
    expect(sent).toEqual([{ stick: "sam", asked: "ann@acme.co", cmd: PLACES_SEARCH_CMD, payload: { query: "tyre shops in Polokwane", country: "ZA" } }]);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ found: 2, places: [{ number: 1, name: "Tyre World" }, { number: 2, name: "Wheel Inn" }], about: "Two shops [1] [2]." });
    expect(String(r.body.note)).toContain(`\`\`\`places\n{"card": "${CARD}"}\n\`\`\``);
    expect(JSON.stringify(r.body)).not.toContain("maps.google.com");
  });

  it("without a card each place has its link, and Google Maps is named", async () => {
    for (const card of [undefined, "", "not a card", `${CARD}"}\n`]) {
      const r = await find({ ...OK, card });
      expect(r.body.places).toEqual([{ number: 1, ...TYRES }, { number: 2, name: "Wheel Inn", link: "https://maps.google.com/?cid=2" }]);
      expect(String(r.body.note)).toContain("From Google Maps");
      expect(String(r.body.note)).not.toContain("```");
    }
  });

  it("every answer with places says that they stay in the chat", () => {
    for (const card of [CARD, ""]) expect(placesNote(2, card)).toContain("never put them in a list, a file, a record");
  });

  it("nothing found is said, with no card", async () => {
    const r = await find({ status: "ok", places: [], about: "", card: CARD });
    expect(r).toMatchObject({ status: 200, body: { found: 0, places: [] } });
    expect(String(r.body.note)).toContain("found nothing");
    expect(r.body).not.toHaveProperty("about");
  });

  it("passes Pulsar's refusal on in its words, and says so when nobody answers", async () => {
    expect(await find({ status: "error", message: "This business has used its 30 place searches of today." })).toEqual({ status: 400, body: { error: "This business has used its 30 place searches of today." } });
    expect((await find(new Error("down"))).status).toBe(503);
    expect((await findPlaces({ ...deps(OK), gateway: async () => undefined }, "sam", undefined, { query: "x" })).status).toBe(503);
  });

  it("sends nothing without words, or with too many", async () => {
    for (const query of [undefined, " ", 7, "x".repeat(201)]) expect((await find(OK, { query })).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("is offered only where Pulsar has the key, and asks once in ten minutes for all businesses", async () => {
    let at = 0, asked = 0;
    const call = (answer: unknown) => async (cmd: string) => {
      asked++;
      expect(cmd).toBe(PLACES_READY_CMD);
      if (answer instanceof Error) throw answer;
      return answer as Record<string, unknown>;
    };
    const ready = new PlacesReady(() => at);
    expect(await ready.offered(undefined)).toBe(false);
    expect(await ready.offered(call({ ready: true }))).toBe(true);
    at = READY_MS - 1;
    expect(await ready.offered(call({ ready: false }))).toBe(true);
    expect(asked).toBe(1);
    at = READY_MS;
    expect(await ready.offered(call({ ready: false }))).toBe(false);
    // An older Pulsar, or one that is down: not offered, and asked again after a minute.
    for (const answer of [new Error("down"), { status: "error", message: "no such call" }, undefined]) {
      const other = new PlacesReady(() => at);
      expect(await other.offered(call(answer))).toBe(false);
      at += 60_000;
      expect(await other.offered(call({ ready: true }))).toBe(true);
    }
  });
});
