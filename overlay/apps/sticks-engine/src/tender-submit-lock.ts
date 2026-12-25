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

/** Where funders take applications (equity-asks.ts): the last Submit there waits for the owner as well (Ray 2026-12-24). */
export const FUNDER_SITES = ["nefcorp.co.za", "idc.co.za", "businesspartners.co.za", "edgegrowth.com", "sechacapital.com", "kalonvp.com", "knifecap.com"];

/** Portals where bids are submitted. More can be added with STICKS_TENDER_PORTALS (comma-separated hosts). */
export const TENDER_PORTALS = ["etenders.gov.za"];

/** Buttons that send a bid: "Submit", "Submit bid", "Send response", "Finalise submission" and the like. */
export const SUBMIT_WORDS = /\b(submit|submission|finali[sz]e|send (my |the )?(bid|tender|response|offer)|lodge)\b/i;

export const UNLOCK_MS = 15 * 60_000;

export function portalHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.STICKS_TENDER_PORTALS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return [...TENDER_PORTALS, ...FUNDER_SITES, ...extra];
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
  "This is the final Submit of a tender or of an application to a funder, and only the owner can let it go. Call tenders_submit with the page, the tender or funder, the closing time and the files you uploaded; the owner gets an Approve card. Once they approve, click Submit again.";

/** Keys that send a form: Enter or Return, typed as a key name or a line break. */
export const SUBMIT_KEYS = /[\r\n]|\{(enter|return)\}|^\s*(enter|return)\s*$/i;

/**
 * Wraps the page browser. On a tender portal the final Submit is refused unless the owner approved it:
 * - a click on a Submit-like button, or on an element the Stick has not been shown on this page;
 * - Enter or Return typed or filled into a field (that submits the form);
 * - any other step that is not a click, fill, type or upload.
 * The page is tracked from every result that carries a url (navigate, snapshot, act); a new page forgets the old
 * page's elements, so right after navigating the Stick must take a snapshot before it can click.
 * The lock covers the browser tool only. A desktop or shell on the Stick's computer is not covered; the microVM
 * sandbox work is meant to close that.
 */
export function lockTenderSubmit(inner: BrowserProvider, lock: TenderSubmitLock, hosts: string[] = portalHosts()): BrowserProvider {
  const pages = new Map<string, { url: string; names: Map<string, string> }>();
  const remember = (computer: ComputerRef, r: { url?: string; elements?: BrowserSnapshotNode[] }) => {
    if (!r.url) return;
    const before = pages.get(computer.botId);
    const names = r.elements
      ? new Map(r.elements.map((e) => [e.ref, e.name ?? ""]))
      : before && before.url === r.url
        ? before.names
        : new Map<string, string>();
    pages.set(computer.botId, { url: r.url, names });
  };
  const sends = (names: Map<string, string>, step: BrowserActRequest["actions"][number]): boolean => {
    if (step.kind === "click") {
      const name = names.get(step.ref);
      return name === undefined || SUBMIT_WORDS.test(name);
    }
    if (step.kind === "fill" || step.kind === "type") return SUBMIT_KEYS.test(step.text ?? "");
    return step.kind !== "upload";
  };
  const wrapped: BrowserProvider = {
    describe: () => inner.describe(),
    async navigate(computer, request, context) {
      const r = await inner.navigate(computer, request, context);
      remember(computer, r);
      return r;
    },
    async snapshot(computer, request, context) {
      const r = await inner.snapshot(computer, request, context);
      remember(computer, r);
      return r;
    },
    async act(computer: ComputerRef, request: BrowserActRequest, context: AdapterContext): Promise<BrowserActResult> {
      const page = pages.get(computer.botId);
      const portal = page ? portalOf(page.url, hosts) : undefined;
      if (portal && page && request.actions.some((step) => sends(page.names, step)) && !lock.take(computer.botId, portal)) {
        return { ok: false, completed: 0, url: page.url, title: "", error: LOCKED };
      }
      const r = await inner.act(computer, request, context);
      remember(computer, r);
      return r;
    },
  };
  if (inner.purchaseCheck) wrapped.purchaseCheck = (c, q, x) => inner.purchaseCheck!(c, q, x);
  return wrapped;
}
