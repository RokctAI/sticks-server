import { describe, expect, it } from "vitest";
import { HEARTBEAT_MS, OwnerComputer, OwnerComputerError, parseAction } from "./owner-computer.js";

describe("use this computer", () => {
  it("is off by default: a Stick is refused until the owner allows it", async () => {
    const oc = new OwnerComputer();
    await expect(oc.act("s1", { action: "screenshot" })).rejects.toMatchObject({ status: 409 });
  });

  it("checks actions", () => {
    expect(() => parseAction({ action: "rm" }, "a")).toThrow(OwnerComputerError);
    expect(() => parseAction({ action: "click", x: 1 }, "a")).toThrow(/x and y/);
    expect(parseAction({ action: "click", x: 1, y: 2 }, "a")).toEqual({ id: "a", kind: "click", x: 1, y: 2 });
  });

  it("an action goes to the app holding the grant and its result comes back to the Stick", async () => {
    const oc = new OwnerComputer();
    oc.grant("s1", "org", "u1", "pc-1");
    const asked = oc.act("s1", { action: "screenshot" });
    const a = await oc.next("s1", "pc-1", 1000);
    expect(a?.kind).toBe("screenshot");
    await expect(oc.next("s1", "pc-2", 10)).rejects.toMatchObject({ status: 404 });
    oc.result("s1", "pc-1", a!.id, { ok: true, image_png_base64: "AAA" });
    await expect(asked).resolves.toEqual({ ok: true, image_png_base64: "AAA", error: undefined });
  });

  it("Stop fails what was waiting and ends the grant", async () => {
    const oc = new OwnerComputer();
    oc.grant("s1", "org", "u1", "pc-1");
    const asked = oc.act("s1", { action: "type", text: "hi" });
    oc.end("s1");
    await expect(asked).resolves.toMatchObject({ ok: false });
    expect(oc.status("s1").in_use).toBe(false);
  });

  it("closing the app (no heartbeat) ends the grant", async () => {
    let now = 0;
    const oc = new OwnerComputer(() => now);
    oc.grant("s1", "org", "u1", "pc-1");
    expect(oc.status("s1").in_use).toBe(true);
    now = HEARTBEAT_MS + 1;
    expect(oc.status("s1").in_use).toBe(false);
    await expect(oc.act("s1", { action: "screenshot" })).rejects.toMatchObject({ status: 409 });
  });
});
