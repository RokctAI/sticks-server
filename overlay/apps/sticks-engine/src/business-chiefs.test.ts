import { describe, expect, it } from "vitest";
import { chiefAmong, leadAmong } from "./business-chiefs.js";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { SENIOR_CHIEF_PURPOSE, SENIOR_CHIEF_ROLE, SENIOR_CHIEF_SPAWN_KEY } from "./hub-team.js";
import { MARKET_WATCH_PURPOSE, MARKET_WATCH_ROLE, marketWatchSpawnKey } from "./market-watch.js";
import { sessionSpawnKey } from "./onboarding-sessions.js";

const stick = (name: string, description: string, spawnKey: string | null = null, parentBotId: string | null = null) => ({ name, description, spawnKey, parentBotId });
const senior = stick("Ethan", `${SENIOR_CHIEF_ROLE}\n${SENIOR_CHIEF_PURPOSE}`, SENIOR_CHIEF_SPAWN_KEY);
const watch = stick("Liam", `${MARKET_WATCH_ROLE}\n${MARKET_WATCH_PURPOSE}`, marketWatchSpawnKey("s1"));

describe("the chief of one business", () => {
  it("is its chief of staff, however it came: signup, the hub's lead, or hired in the app", () => {
    const books = stick("Books", "Bookkeeper");
    expect(chiefAmong([books, stick("Zola", "Runs the shop", "chief-of-staff:1")])?.name).toBe("Zola");
    expect(chiefAmong([watch, stick("Mandy", "Lead\nLeads the hub's Sticks", LEAD_SPAWN_KEY)])?.name).toBe("Mandy");
    expect(chiefAmong([books, stick("Sam", "Chief of Staff · Bookkeeper")])?.name).toBe("Sam");
  });
  it("is the first Stick the owner made when the business never had a chief", () => {
    expect(chiefAmong([watch, stick("Books", "Bookkeeper"), stick("Shop", "Cashier")])?.name).toBe("Books");
  });
  it("is never the senior chief of staff, a Stick made for another job, or one that another Stick made", () => {
    expect(chiefAmong([senior])).toBeUndefined();
    expect(chiefAmong([senior, watch, stick("Self", "Chief of Staff", null, "someone")])).toBeUndefined();
    expect(chiefAmong([])).toBeUndefined();
  });
});

describe("who leads one space (agent queue item 1152)", () => {
  it("is the business's chief, else the first Stick somebody made, never one the platform made for another job", () => {
    const books = stick("Books", "Bookkeeper");
    expect(leadAmong([watch, books, stick("Zola", "Runs the shop", "chief-of-staff:1")])?.name).toBe("Zola");
    expect(leadAmong([watch, books])?.name).toBe("Books");
    expect(leadAmong([watch])).toBeUndefined();
    expect(leadAmong([])).toBeUndefined();
  });
  it("is the senior chief of staff in the hub team's space, whoever is older or hired beside", () => {
    expect(leadAmong([stick("Books", "Bookkeeper"), stick("Sam", "Chief of Staff"), senior])?.name).toBe("Ethan");
  });
  it("is nobody while a business signs up, not the Stick of that chat (agent queue item 1153)", () => {
    const signingUp = stick("Naledi", "Onboarding", sessionSpawnKey("k1"));
    expect(leadAmong([signingUp, watch])).toBeUndefined();
    expect(leadAmong([signingUp, watch, stick("Books", "Bookkeeper")])?.name).toBe("Books");
  });
});
