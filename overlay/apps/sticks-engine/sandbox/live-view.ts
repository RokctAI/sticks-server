// Live view of a Stick's browser, for people only (Ray, 2026-12-04: "screenshot with delay").
// Off by default: the screencast runs only while at least one viewer is watching, and stops when the
// last one leaves. Frames are never given to a model, so they cost no tokens. To keep mobile data small,
// frames are JPEG at a modest size, at most one every `minIntervalMs`, and a frame identical to the last
// one sent is skipped. Password and card fields are blurred in the page before any frame is taken.
// The Stick's next click target is sent beside each frame, so the app draws the highlight on top.
import { createHash } from "node:crypto";

/** The part of a Chrome DevTools Protocol session this module uses. Tests pass a fake. */
export type CdpSession = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (params: any) => void): void;
  off(event: string, listener: (params: any) => void): void;
};

/** Where the Stick is about to click, in page CSS pixels. */
export type ClickTarget = { x: number; y: number; width: number; height: number; label?: string };

export type LiveFrame = {
  /** Base64 JPEG. */
  data: string;
  /** Size of the page area the frame shows, in CSS pixels, so the app can scale the highlight. */
  pageWidth: number;
  pageHeight: number;
  url?: string;
  target: ClickTarget | null;
  at: number;
};

export type Viewer = (frame: LiveFrame) => void;

export const LIVE_VIEW_DEFAULTS = {
  quality: 45,
  maxWidth: 720,
  maxHeight: 1280,
  minIntervalMs: 1500,
};

/**
 * CSS that blurs fields whose contents must never leave the sandbox. Applied to every frame because it
 * is injected into each new document. Matches password inputs and payment-card autocomplete fields, plus
 * common card-number name patterns.
 */
export const MASK_CSS = [
  'input[type="password"]',
  'input[autocomplete^="cc-"]',
  'input[autocomplete*=" cc-"]',
  'input[name*="card" i]',
  'input[name*="cvv" i]',
  'input[name*="cvc" i]',
  'input[id*="cardnumber" i]',
  'input[autocomplete="one-time-code"]',
].join(",") + "{filter:blur(8px)!important;color:transparent!important;text-shadow:0 0 0 #000!important}";

const MASK_SCRIPT = `(() => {
  const add = () => {
    if (document.getElementById("__stick_live_mask")) return;
    const s = document.createElement("style");
    s.id = "__stick_live_mask";
    s.textContent = ${JSON.stringify(MASK_CSS)};
    (document.head || document.documentElement).appendChild(s);
  };
  if (document.documentElement) add(); else document.addEventListener("DOMContentLoaded", add);
})();`;

export class LiveView {
  private viewers = new Set<Viewer>();
  private target: ClickTarget | null = null;
  private lastHash = "";
  private lastSentAt = 0;
  private url: string | undefined;
  private maskId: string | null = null;
  private running = false;
  private readonly opts: typeof LIVE_VIEW_DEFAULTS;
  private readonly now: () => number;

  constructor(
    private readonly cdp: CdpSession,
    options: Partial<typeof LIVE_VIEW_DEFAULTS> & { now?: () => number } = {},
  ) {
    const { now, ...rest } = options;
    this.opts = { ...LIVE_VIEW_DEFAULTS, ...rest };
    this.now = now ?? Date.now;
  }

  get watching(): number {
    return this.viewers.size;
  }

  /** Adds a viewer. The screencast starts with the first one. Returns a function that removes it. */
  async watch(viewer: Viewer): Promise<() => Promise<void>> {
    this.viewers.add(viewer);
    if (!this.running) await this.start();
    return async () => {
      if (!this.viewers.delete(viewer)) return;
      if (this.viewers.size === 0) await this.stop();
    };
  }

  /** The engine calls this before a click, and with null after it. */
  setTarget(target: ClickTarget | null): void {
    this.target = target;
  }

  /** Stops the screencast whatever viewers remain, e.g. when the run ends. */
  async close(): Promise<void> {
    this.viewers.clear();
    await this.stop();
  }

  private onFrame = (params: {
    data: string;
    sessionId: number;
    metadata?: { deviceWidth?: number; deviceHeight?: number };
  }) => {
    // Chrome sends no more frames until each one is acknowledged.
    void this.cdp.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => undefined);
    const at = this.now();
    if (this.lastSentAt && at - this.lastSentAt < this.opts.minIntervalMs) return;
    const hash = createHash("sha1").update(params.data).digest("hex");
    if (hash === this.lastHash) return;
    this.lastHash = hash;
    this.lastSentAt = at;
    const frame: LiveFrame = {
      data: params.data,
      pageWidth: params.metadata?.deviceWidth ?? 0,
      pageHeight: params.metadata?.deviceHeight ?? 0,
      url: this.url,
      target: this.target,
      at,
    };
    for (const viewer of this.viewers) {
      try {
        viewer(frame);
      } catch {
        // One broken viewer must not stop the others.
      }
    }
  };

  private onNavigated = (params: { frame?: { url?: string; parentId?: string } }) => {
    if (params.frame && !params.frame.parentId) this.url = params.frame.url;
  };

  private async start(): Promise<void> {
    this.running = true;
    this.lastHash = "";
    this.lastSentAt = 0;
    this.cdp.on("Page.screencastFrame", this.onFrame);
    this.cdp.on("Page.frameNavigated", this.onNavigated);
    await this.cdp.send("Page.enable");
    const added = (await this.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: MASK_SCRIPT })) as
      | { identifier?: string }
      | undefined;
    this.maskId = added?.identifier ?? null;
    await this.cdp.send("Runtime.evaluate", { expression: MASK_SCRIPT });
    await this.cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: this.opts.quality,
      maxWidth: this.opts.maxWidth,
      maxHeight: this.opts.maxHeight,
      everyNthFrame: 1,
    });
  }

  private async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.cdp.off("Page.screencastFrame", this.onFrame);
    this.cdp.off("Page.frameNavigated", this.onNavigated);
    await this.cdp.send("Page.stopScreencast").catch(() => undefined);
    if (this.maskId) {
      await this.cdp
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: this.maskId })
        .catch(() => undefined);
      this.maskId = null;
    }
  }
}
