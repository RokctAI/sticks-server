import { describe, expect, it } from "vitest";
import { LiveView, MASK_CSS, type CdpSession, type LiveFrame } from "./live-view.js";

function fakeCdp() {
  const sent: { method: string; params?: Record<string, unknown> }[] = [];
  const listeners = new Map<string, Set<(p: any) => void>>();
  const cdp: CdpSession = {
    async send(method, params) {
      sent.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "mask-1" };
      return {};
    },
    on(event, l) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(l);
    },
    off(event, l) {
      listeners.get(event)?.delete(l);
    },
  };
  const emit = (event: string, params: unknown) => listeners.get(event)?.forEach((l) => l(params));
  const frame = (data: string, sessionId = 1) =>
    emit("Page.screencastFrame", { data, sessionId, metadata: { deviceWidth: 400, deviceHeight: 800 } });
  return { cdp, sent, emit, frame, methods: () => sent.map((s) => s.method) };
}

describe("live view of a Stick's browser (Ray, 2026-12-04)", () => {
  it("is off until someone watches, and stops when the last viewer leaves", async () => {
    const f = fakeCdp();
    const view = new LiveView(f.cdp);
    expect(f.sent).toHaveLength(0);
    const leaveA = await view.watch(() => undefined);
    const leaveB = await view.watch(() => undefined);
    expect(f.methods().filter((m) => m === "Page.startScreencast")).toHaveLength(1);
    await leaveA();
    expect(f.methods()).not.toContain("Page.stopScreencast");
    await leaveB();
    expect(f.methods()).toContain("Page.stopScreencast");
    expect(f.methods()).toContain("Page.removeScriptToEvaluateOnNewDocument");
  });

  it("asks for small JPEG frames", async () => {
    const f = fakeCdp();
    await new LiveView(f.cdp).watch(() => undefined);
    const start = f.sent.find((s) => s.method === "Page.startScreencast")!;
    expect(start.params).toMatchObject({ format: "jpeg" });
    expect(start.params!.quality as number).toBeLessThanOrEqual(60);
    expect(start.params!.maxWidth as number).toBeLessThanOrEqual(720);
  });

  it("masks password and card fields before the first frame", async () => {
    const f = fakeCdp();
    await new LiveView(f.cdp).watch(() => undefined);
    const m = f.methods();
    expect(m.indexOf("Page.addScriptToEvaluateOnNewDocument")).toBeLessThan(m.indexOf("Page.startScreencast"));
    expect(m.indexOf("Runtime.evaluate")).toBeLessThan(m.indexOf("Page.startScreencast"));
    expect(MASK_CSS).toContain('input[type="password"]');
    expect(MASK_CSS).toContain('autocomplete^="cc-"');
  });

  it("sends at most one frame per interval, skips unchanged frames, and acks every frame", async () => {
    let t = 1000;
    const f = fakeCdp();
    const got: LiveFrame[] = [];
    await new LiveView(f.cdp, { minIntervalMs: 1500, now: () => t }).watch((fr) => got.push(fr));
    f.frame("A", 1);
    t += 500;
    f.frame("B", 2); // too soon
    t += 1500;
    f.frame("A", 3); // same as last sent
    t += 1500;
    f.frame("C", 4);
    expect(got.map((g) => g.data)).toEqual(["A", "C"]);
    expect(f.methods().filter((m) => m === "Page.screencastFrameAck")).toHaveLength(4);
  });

  it("carries the next click target and page size so the app can draw the highlight", async () => {
    const f = fakeCdp();
    const got: LiveFrame[] = [];
    const view = new LiveView(f.cdp);
    await view.watch((fr) => got.push(fr));
    f.emit("Page.frameNavigated", { frame: { url: "https://example.com/" } });
    view.setTarget({ x: 10, y: 20, width: 100, height: 30, label: "Sign in" });
    f.frame("A");
    expect(got[0]).toMatchObject({
      target: { x: 10, y: 20, label: "Sign in" },
      pageWidth: 400,
      pageHeight: 800,
      url: "https://example.com/",
    });
  });

  it("a viewer that throws does not stop the others; close ends everything", async () => {
    const f = fakeCdp();
    const view = new LiveView(f.cdp);
    const got: string[] = [];
    await view.watch(() => {
      throw new Error("gone");
    });
    await view.watch((fr) => got.push(fr.data));
    f.frame("A");
    expect(got).toEqual(["A"]);
    await view.close();
    expect(view.watching).toBe(0);
    f.frame("B");
    expect(got).toEqual(["A"]);
  });
});
