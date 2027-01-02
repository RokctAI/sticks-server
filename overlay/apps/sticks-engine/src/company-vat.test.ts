import { describe, expect, it } from "vitest";
import { toolRequiresApproval } from "../../../packages/core/src/runs/action-approval.ts";
import { LEAD_SPAWN_KEY } from "./hub-lead-stick.js";
import { COMPANY_VAT_PLUGIN, isChiefOfStaff, NO_OWNER_WORD, NOT_CHIEF_OF_STAFF, setVatNumber, VAT_NUMBER_CMD, VAT_NUMBER_PATH, type VatDeps } from "./company-vat.js";
import { CHIEF_OF_STAFF_INSTRUCTIONS } from "./onboarding-sessions.js";
import { hiddenStickTools, pluginOn, stickToolRequest } from "./stick-tools.js";

const OWNER = "owner@acme.co";
type Sent = { stick: string; who: string; cmd: string; payload: Record<string, unknown> };

function deps(answer: unknown, chief = true): VatDeps & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    isChief: async () => chief,
    gateway: async (stick, who) => async (cmd, payload) => {
      sent.push({ stick, who, cmd, payload });
      return answer;
    },
  };
}

describe("the chief of staff adds the VAT number after onboarding (queue item 248)", () => {
  it("is a tool every run has, always on, and it asks the owner each time", () => {
    expect(pluginOn(COMPANY_VAT_PLUGIN, new Set())).toBe(true);
    expect(hiddenStickTools(new Set())).not.toContain("set_vat_number");
    expect(toolRequiresApproval("set_vat_number", false)).toBe(true);
    const r = stickToolRequest("set_vat_number", { vat_number: "4123456789", stick_id: "other" }, { stickId: "cos", threadId: "t1" }, new Set());
    expect(r).toEqual({ plugin: COMPANY_VAT_PLUGIN, method: "POST", path: VAT_NUMBER_PATH, body: { vat_number: "4123456789", stick_id: "cos", thread_id: "t1" } });
  });

  it("sends the day from which it counts along, when the owner gave one (agent queue item 1292)", async () => {
    const d = deps({ status: "success", vat: "registered", vat_number: "4123456789", vat_from: "2026-03-01", changed: true });
    expect(await setVatNumber(d, "cos", OWNER, { vat_number: "4123456789", vat_from: "2026-03-01" })).toMatchObject({ status: 200, body: { vat_from: "2026-03-01" } });
    expect(d.sent[0]!.payload).toEqual({ vat_number: "4123456789", vat_from: "2026-03-01" });
    expect(await setVatNumber(d, "cos", OWNER, { vat_number: "4123456789", vat_from: "1 March" })).toMatchObject({ status: 400 });
    const gone = deps({ status: "success", vat: "not_registered", vat_number: null, vat_from: null, vat_until: "2026-11-30", changed: true });
    expect(await setVatNumber(gone, "cos", OWNER, { vat_number: "", vat_until: "2026-11-30" })).toMatchObject({ status: 200, body: { vat_until: "2026-11-30" } });
    expect(gone.sent[0]!.payload).toEqual({ vat_number: "", vat_until: "2026-11-30" });
    for (const body of [{ vat_number: "", vat_until: "November" }, { vat_number: "4123456789", vat_until: "2026-11-30" }]) expect(await setVatNumber(gone, "cos", OWNER, body)).toMatchObject({ status: 400 });
    expect(gone.sent).toHaveLength(1);
    expect(d.sent).toHaveLength(1);
  });

  it("sends the owner's number to the business's site with the person who asked", async () => {
    const d = deps({ status: "success", vat: "registered", vat_number: "4123456789", changed: true });
    const r = await setVatNumber(d, "cos", OWNER, { vat_number: " 4123456789 " });
    expect(r).toEqual({ status: 200, body: { vat: "registered", vat_number: "4123456789", changed: true } });
    expect(d.sent).toEqual([{ stick: "cos", who: OWNER, cmd: VAT_NUMBER_CMD, payload: { vat_number: "4123456789" } }]);
  });

  it("clears the number with an empty one", async () => {
    const d = deps({ status: "success", vat: "not_registered", vat_number: null, changed: true });
    const r = await setVatNumber(d, "cos", OWNER, { vat_number: "" });
    expect(r.status).toBe(200);
    expect(d.sent[0]!.payload).toEqual({ vat_number: "" });
  });

  it("refuses any other Stick, and a call with nobody asking, before Pulsar is asked", async () => {
    const other = deps({ status: "success" }, false);
    expect(await setVatNumber(other, "clerk", OWNER, { vat_number: "4123456789" })).toEqual({ status: 403, body: { error: NOT_CHIEF_OF_STAFF } });
    const alone = deps({ status: "success" });
    expect(await setVatNumber(alone, "cos", undefined, { vat_number: "4123456789" })).toEqual({ status: 403, body: { error: NO_OWNER_WORD } });
    expect([...other.sent, ...alone.sent]).toEqual([]);
  });

  it("passes on a number the ERP refuses, and the site's refusal when the person is not the owner", async () => {
    const bad = await setVatNumber(deps({ status: "refused", message: "A South African VAT number is 10 digits and starts with 4. Nothing was changed." }), "cos", OWNER, { vat_number: "123" });
    expect(bad).toEqual({ status: 400, body: { error: "A South African VAT number is 10 digits and starts with 4. Nothing was changed." } });
    const notOwner = await setVatNumber(deps({ status: "error", message: "Only the owner can change the business's VAT number." }), "cos", "clerk@acme.co", { vat_number: "4123456789" });
    expect(notOwner).toEqual({ status: 403, body: { error: "Only the owner can change the business's VAT number. Nothing was changed." } });
  });

  it("checks the number's shape and that the Stick has an account", async () => {
    expect((await setVatNumber(deps({}), "cos", OWNER, { vat_number: 4123456789 })).status).toBe(400);
    expect((await setVatNumber(deps({}), "cos", OWNER, { vat_number: "4".repeat(41) })).status).toBe(400);
    const none: VatDeps = { isChief: async () => true, gateway: async () => undefined };
    expect((await setVatNumber(none, "cos", OWNER, { vat_number: "4123456789" })).status).toBe(503);
  });

  it("knows the chief of staff by the hiring rules, never by a title another Stick gave", async () => {
    const rows: Record<string, Record<string, unknown>> = {
      cos: { spawnKey: "chief-of-staff:acme", description: null, parentBotId: null },
      hub: { spawnKey: LEAD_SPAWN_KEY, description: null, parentBotId: null },
      fake: { spawnKey: null, description: "Chief of staff", parentBotId: "cos", parentSpawnKey: "chief-of-staff:acme", parentDescription: null },
      clerk: { spawnKey: null, description: "Bookkeeper", parentBotId: null },
    };
    const query = async (text: string, values: unknown[] = []) => {
      expect(text).toContain(`"archivedAt" IS NULL`);
      const r = rows[String(values[0])];
      return r ? [r] : [];
    };
    expect(await isChiefOfStaff(query, "cos")).toBe(true);
    expect(await isChiefOfStaff(query, "hub")).toBe(true);
    expect(await isChiefOfStaff(query, "fake")).toBe(false);
    expect(await isChiefOfStaff(query, "clerk")).toBe(false);
    expect(await isChiefOfStaff(query, "gone")).toBe(false);
  });

  it("tells the chief of staff to use it on the owner's word", () => {
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain("set_vat_number");
    expect(CHIEF_OF_STAFF_INSTRUCTIONS).toContain("only on the owner's word");
  });
});
