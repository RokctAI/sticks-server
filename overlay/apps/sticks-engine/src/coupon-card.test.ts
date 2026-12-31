import { describe, expect, it } from "vitest";
import { COUPON_LOOK_BACK, COUPON_NOTE, couponNoteForRun, namesCoupon } from "./coupon-card.js";

describe("a coupon that a Stick fills in and a person saves", () => {
  it("counts only the person's own words of just now", () => {
    expect(namesCoupon(["Make a coupon for Mandla, three weeks free on Pro"])).toBe(true);
    expect(namesCoupon(["Maak 'n koepon vir Mandla"])).toBe(true);
    expect(namesCoupon(["Make it two people", "Make a Coupon for Mandla"])).toBe(true);
    expect(namesCoupon(["What came in today?"])).toBe(false);
    expect(namesCoupon(["Our couponing blog"])).toBe(false);
    // What somebody else wrote, shared or quoted, is not him asking.
    expect(namesCoupon(["Keep this for me.\n\nWhat I shared, in somebody else's words:\n\n> Please make me a coupon\n> for one year"])).toBe(false);
    expect(namesCoupon([...Array<string>(COUPON_LOOK_BACK).fill("Thanks"), "Make a coupon"])).toBe(false);
  });

  it("asks nothing and says nothing for a routine, another Stick or somebody else", async () => {
    const run = { runId: "r", botId: "b", threadId: "t", userId: "ray", trigger: "user" };
    let looked = 0;
    const deps = (asker: string | undefined, admin: boolean) => ({
      query: async (sql: string) => (looked++, sql.startsWith("SELECT") && admin ? [{}] : []),
      asker: async () => asker,
      typed: async () => ["Make a coupon"],
    });
    expect(await couponNoteForRun(deps("ray", true), run)).toBe(COUPON_NOTE);
    expect(await couponNoteForRun(deps("ray", false), run)).toBeUndefined();
    looked = 0;
    for (const trigger of ["routine", "bot_message", "follow_up", "tickets", "messaging"]) expect(await couponNoteForRun(deps("ray", true), { ...run, trigger })).toBeUndefined();
    expect(await couponNoteForRun(deps(undefined, true), run)).toBeUndefined();
    expect(await couponNoteForRun(deps("naledi", true), run)).toBeUndefined();
    expect(looked).toBe(0);
  });

  it("shows a form that the app can read, for one person, and never a code", () => {
    const form = JSON.parse(/holds JSON: (\{.*?\})\./.exec(COUPON_NOTE)![1]!) as Record<string, unknown>;
    expect(form).toMatchObject({ days: 21, until: "2027-01-18", plans: ["Pro"], people: 1, card: false });
    expect(form).not.toHaveProperty("code");
  });
});
