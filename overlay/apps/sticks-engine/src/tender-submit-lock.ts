// The final Submit on a tender portal is locked until the owner says yes (Ray 2026-12-06: owner only; agent#978).
// A Stick fills the bid and uploads the files itself, then calls tenders_submit. That call is a write, so the owner
// gets an Approve card first; only once the owner approves does the engine open the lock, for that Stick, that
// portal, for 15 minutes and one Submit click. The lock sits in the page browser itself (a wrapper around the
// provider), so no prompt and no page text can talk a Stick past it.
import type {
  AdapterContext,
  BrowserActRequest,
  BrowserActResult,
  BrowserProvider,
  BrowserSnapshotNode,
  ComputerRef,
} from "../../../packages/adapter-kit/src/index.ts";

/** Portals where bids are submitted. More can be added with STICKS_TENDER_PORTALS (comma-separated hosts). */
export const TENDER_PORTALS = ["etenders.gov.za"];

/** Buttons that send a bid: "Submit", "Submit bid", "Send response", "Finalise submission" and the like. */
export const SUBMIT_WORDS = /\b(submit|submission|finali[sz]e|send (my |the )?(bid|tender|response|offer)|lodge)\b/i;

export const UNLOCK_MS = 15 * 60_000;

export function portalHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.STICKS_TENDER_PORTALS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return [...TENDER_PORTALS, ...extra];
}

/** The portal a page is on (its host, or the portal it is a subdomain of), or undefined when it is none. */
export function portalOf(url: string, hosts: string[]): string | undefined {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  return hosts.find((h) => host === h || host.endsWith(`.${h}`));
}

/** One unlock per Stick and portal, used once. */
export class TenderSubmitLock {
  private open = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}

  unlock(stickId: string, portal: string): number {
    const until = this.now() + UNLOCK_MS;
    this.open.set(`${stickId}|${portal}`, until);
    return until;
  }

  /** True once, while the unlock lasts; the click it allows uses it up. */
  take(stickId: string, portal: string): boolean {
    const key = `${stickId}|${portal}`;
    const until = this.open.get(key);
    this.open.delete(key);
    return until !== undefined && until >= this.now();
  }
}

export const LOCKED =
  "This is the tender's final Submit, and only the owner can let it go. Call tenders_submit with the portal page, the tender, the closing time and the files you uploaded; the owner gets an Approve card. Once they approve, click Submit again.";

/**
 * Wraps the page browser: a click on a Submit-like button on a tender portal is refused unless the owner approved
 * it. Element names come from the last snapshot the Stick was shown; a click on a portal whose element the
 * wrapper has not seen is refused too, so the Stick takes a snapshot first.
 */
export function lockTenderSubmit(inner: BrowserProvider, lock: TenderSubmitLock, hosts: string[] = portalHosts()): BrowserProvider {
  const seen = new Map<string, { url: string; names: Map<string, string> }>();
  const remember = (computer: ComputerRef, url: string, elements?: BrowserSnapshotNode[]) => {
    if (!elements) return;
    seen.set(computer.botId, { url, names: new Map(elements.map((e) => [e.ref, e.name ?? ""])) });
  };
  const wrapped: BrowserProvider = {
    describe: () => inner.describe(),
    navigate: (computer, request, context) => inner.navigate(computer, request, context),
    async snapshot(computer, request, context) {
      const r = await inner.snapshot(computer, request, context);
      remember(computer, r.url, r.elements);
      return r;
    },
    async act(computer: ComputerRef, request: BrowserActRequest, context: AdapterContext): Promise<BrowserActResult> {
      const page = seen.get(computer.botId);
      const portal = page ? portalOf(page.url, hosts) : undefined;
      if (portal && page) {
        const clicks = request.actions.filter((a) => a.kind === "click") as Array<{ ref: string }>;
        const sends = clicks.filter((a) => {
          const name = page.names.get(a.ref);
          return name === undefined || SUBMIT_WORDS.test(name);
        });
        if (sends.length && !lock.take(computer.botId, portal)) {
          return { ok: false, completed: 0, url: page.url, title: "", error: LOCKED };
        }
      }
      const r = await inner.act(computer, request, context);
      remember(computer, r.url, r.elements);
      return r;
    },
  };
  if (inner.purchaseCheck) wrapped.purchaseCheck = (c, q, x) => inner.purchaseCheck!(c, q, x);
  return wrapped;
}
