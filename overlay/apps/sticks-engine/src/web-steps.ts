// A press in a web page waits for the person's yes (agent queue item 1157, 2026-12-27). Built by Claude Duet.
//
// A Stick with a browser of its own may be signed in there to somebody's webmail or shop. Upstream lets it click and type
// without asking, apart from a button that pays. So an email, an order or a delete could leave from a web page without the
// yes that the same step asks for through a connected app. Here each step in a page is looked at before it is done:
//
//   - Free: reading, opening an address or a link, filling in, choosing, ticking, and typing in a search box.
//   - Asks: every button, menu item and switch, whatever it is called, anything that isn't known to be one of the free
//     kinds, a file put on a page, and Enter in a field.
//   - What decides is the KIND of thing that is pressed, never what the page calls it: a button named "Just reading" asks
//     like one named "Send". A name can only make one more step ask (a link called "Unsubscribe").
//   - It asks each time and in every approval mode, "Never ask" too. No saved rule and no checker gives this yes.
//   - The card says which button, on which site, and what is filled in there (ask-words.ts). After the yes the page is
//     read again: when it isn't the same any more, nothing is pressed.
//   - The screen itself (a click at a spot, a key) names nothing a person could say yes to, so it is refused while a web
//     page is open there. A command could work the same browser, so on such a computer it asks unless it plainly only
//     looks at files.
//
// The last Submit on a tender portal keeps its own yes (tender-submit-lock.ts). Patch 0137 calls this before a step's
// approval is settled. Today's Sticks have no browser of their own (helper-computer.ts), so nothing changes for them; this
// has to be in before one gets it.
import type {
  AdapterContext,
  BrowserProvider,
  BrowserSnapshotNode,
  ComputerRef,
} from "../../../packages/adapter-kit/src/index.ts";
import { portalOf, SUBMIT_WORDS } from "./tender-submit-lock.js";

/** One thing the call would press, by its place in the call. */
export type WebPress = { step: number; does: "press" | "switch" | "enter" | "attach"; role: string; name: string };
/** What the person says yes to: the page as it is, and what would be pressed on it. */
export type WebStep = { url: string; site: string; title: string; presses: WebPress[]; filled: Array<{ name: string; value: string }> };
export type WebCall = {
  tool: string;
  args: Record<string, unknown>;
  stick: string;
  /** The page as it is now; undefined when it can't be read. */
  page: () => Promise<{ url: string; title: string; elements: BrowserSnapshotNode[] } | undefined>;
};
/** `ask`: a page's presses, or a command, wait for the person. `refuse`: not done, and why. */
export type WebAnswer = { ask: WebStep | "command" } | { refuse: string } | undefined;

/** Kinds of things a click only reads, opens, chooses or starts to fill in. Everything else asks. */
const FREE = new Set([
  "link", "textbox", "searchbox", "combobox", "listbox", "option", "spinbutton", "slider", "checkbox", "radio", "tab", "treeitem",
  "row", "gridcell", "cell", "columnheader", "rowheader", "heading", "article", "listitem",
]);
/** Fields: their name says what goes in, so no word in it makes a click there ask. */
const FIELDS = new Set(["textbox", "searchbox", "combobox", "listbox", "spinbutton", "slider"]);

/** A link, tab or tick that says it does something. These words can only add a question, never take one away. */
const DOES =
  /^(?:yes|ok|okay|ja)$|^(?:yes,? )?(?:(?:send|submit|pay|buy|purchase|publish|delete|remove|erase|discard|unsubscribe|subscribe|confirm|accept|agree|approve|authori[sz]e|decline|reject|refund|transfer|withdraw|donate|bid|sign (?!in\b|up\b|out\b)\w+|place (?:the |my |your |an? )?(?:order|bid)|order (?:now|this|it)|check ?out|book (?:now|this|it)|post (?:now|it|this|comment|reply|review)|cancel \w+|empty|report (?:as )?(?:spam|junk)|mark (?:as )?(?:spam|junk)|i (?:agree|accept|consent|confirm))\b|stuur|betaal|bestel|koop|verwyder|aanvaar|bevestig|thumela|khokha|susa|romela|lefa)/i;

const web = (url: string) => /^https?:\/\//i.test(url);
export const siteOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};
// Characters nobody sees could make a name read as another one.
const plain = (s: unknown, max: number) =>
  Array.from(String(s ?? "").replace(/[\u{E0000}-\u{E007F}\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF\p{Cc}]/gu, (c) => (/\s/.test(c) ? c : "")).trim()).slice(0, max).join("");
const oneLine = (s: unknown, max: number) => plain(s, 4 * max).replace(/\s+/g, " ").slice(0, max);

/** What the browser last showed each Stick of the page it is on: a long page lists only a part of its things each time. */
export class ShownThings {
  private pages = new Map<string, { url: string; things: Map<string, BrowserSnapshotNode> }>();
  constructor(private max = 500) {}

  note(stick: string, url: string | undefined, elements: BrowserSnapshotNode[] | undefined): void {
    if (!url) return;
    const before = this.pages.get(stick);
    const things = before?.url === url ? before.things : new Map<string, BrowserSnapshotNode>();
    for (const e of elements ?? []) things.set(e.ref, e);
    this.pages.delete(stick);
    this.pages.set(stick, { url, things });
    while (this.pages.size > this.max) this.pages.delete(this.pages.keys().next().value as string);
  }
  get(stick: string, url: string, ref: string): BrowserSnapshotNode | undefined {
    const page = this.pages.get(stick);
    return page?.url === url ? page.things.get(ref) : undefined;
  }
}

/** The page browser, with what it shows kept for `judgeWebCall`. */
export function noteShown(inner: BrowserProvider, shown: ShownThings): BrowserProvider {
  const noted =
    <Q, R extends { url?: string; elements?: BrowserSnapshotNode[] }>(call: (c: ComputerRef, q: Q, x: AdapterContext) => Promise<R>) =>
    async (computer: ComputerRef, request: Q, context: AdapterContext) => {
      const r = await call(computer, request, context);
      shown.note(computer.botId, r.url, r.elements);
      return r;
    };
  return {
    describe: () => inner.describe(),
    navigate: noted((c, q, x) => inner.navigate(c, q, x)),
    snapshot: noted((c, q, x) => inner.snapshot(c, q, x)),
    act: noted((c, q, x) => inner.act(c, q, x)),
    ...(inner.purchaseCheck && { purchaseCheck: (c, q, x) => inner.purchaseCheck!(c, q, x) }),
  };
}

type Action = Record<string, unknown>;
const actionsOf = (args: Record<string, unknown>): Action[] => (Array.isArray(args.actions) ? args.actions.map((a) => (a && typeof a === "object" ? (a as Action) : {})) : []);
const refOf = (a: Action) => String(a.ref ?? "").trim();
/** Page steps that only put something in a field. fill_secret, fill_code and fill_card have rules of their own. */
const FILLS = new Set(["fill", "type", "fill_secret", "fill_code", "fill_card", "fill_pay_token"]);
/** Typed, these can press Enter, or move on to the next button and press it. */
const KEYS_IN_TEXT = /[\r\n\t]/;

/** What a page step would press, or nothing when it is free. */
export function pressIn(a: Action, step: number, thing: BrowserSnapshotNode | undefined): WebPress | undefined {
  const role = thing?.role ?? "";
  const name = oneLine(thing?.name, 120);
  const press = (does: WebPress["does"], as = name): WebPress => ({ step, does, role, name: as });
  switch (String(a.kind ?? "")) {
    case "click":
      if (role === "switch") return press("switch");
      if (!FREE.has(role)) return press("press");
      return !FIELDS.has(role) && DOES.test(name) ? press("press") : undefined;
    case "upload":
      return press("attach", oneLine((Array.isArray(a.paths) ? a.paths : []).map((p) => String(p).split("/").pop()).join(", "), 400));
    case "type":
      return KEYS_IN_TEXT.test(String(a.text ?? "").replace(/\s+$/, (end) => (role === "searchbox" ? "" : end))) ? press("enter") : undefined;
    default:
      return FILLS.has(String(a.kind ?? "")) ? undefined : press("press");
  }
}

const LEFT = "Nothing was pressed.";
export const LOOK_FIRST = `${LEFT} I can't tell what that is on the page as it is now. Take a browser_snapshot (with query, on a long page) and use a ref from it.`;
export const UNREADABLE = `${LEFT} The page can't be read just now. Open it again with browser_navigate; if it still can't be read, tell the person, or let them do it with request_takeover.`;
export const NOT_ON_SCREEN =
  "A web page is open on your screen, where a click or a key could send, order or delete something without anybody having seen what. Nothing was pressed. Work the page with browser_act instead: links, fields and choices are free there, and a button asks the person by its name. If that can't be done, let the person do it with request_takeover.";

/** What stands in the page's fields once this call has filled in its own: what the press may send. */
function filledIn(elements: BrowserSnapshotNode[], actions: Action[]): WebStep["filled"] {
  const own = new Map<string, string>();
  for (const a of actions) {
    const kind = String(a.kind ?? "");
    if (kind === "fill" || kind === "type") own.set(refOf(a), String(a.text ?? ""));
    else if (kind === "fill_secret") own.set(refOf(a), "(a saved login)");
    else if (kind === "fill_code") own.set(refOf(a), "(a sign-in code)");
    else if (kind === "fill_card") own.set(refOf(a), "(a saved card)");
  }
  return elements.flatMap((e) => {
    const value = own.get(e.ref) ?? e.value ?? "";
    if (!value.trim() || value === "unchecked") return [];
    return [{ name: oneLine(e.name, 120) || e.role, value: plain(value, 20_000) }];
  });
}

async function judgePage(call: WebCall, shown: ShownThings, portals: string[]): Promise<WebAnswer> {
  const actions = actionsOf(call.args);
  if (actions.every((a) => FILLS.has(String(a.kind ?? "")) && !(a.kind === "type" && KEYS_IN_TEXT.test(String(a.text ?? ""))))) return undefined;
  const page = await call.page();
  if (!page || !page.url) return { refuse: UNREADABLE };
  const now = new Map(page.elements.map((e) => [e.ref, e]));
  const portal = portalOf(page.url, portals) !== undefined;
  const presses: WebPress[] = [];
  const things = [...page.elements];
  for (const [step, a] of actions.entries()) {
    const ref = refOf(a);
    const thing = now.get(ref) ?? shown.get(call.stick, page.url, ref);
    if (thing && !now.has(ref)) things.push(thing);
    const press = pressIn(a, step, thing);
    if (!press) continue;
    // Nobody can be asked about a thing that isn't on the page.
    if (!thing) return { refuse: LOOK_FIRST };
    // A tender portal: its files are the Stick's to put there, and its Submit has the owner's yes by tenders_submit.
    if (portal && (press.does === "attach" || press.does === "enter" || SUBMIT_WORDS.test(press.name))) continue;
    presses.push(press);
  }
  if (!presses.length) return undefined;
  return { ask: { url: page.url.slice(0, 2_000), site: siteOf(page.url), title: oneLine(page.title, 160), presses, filled: filledIn(things, actions) } };
}

// Keys that only move about, close something or copy.
const MOVES = /^(?:up|down|left|right|page_?up|page_?down|prior|next|home|end|escape|esc|f5|f11)$/i;
const FREE_WITH_CTRL = /^(?:a|c|f|l|r|t|plus|minus|equal|0|home|end|up|down)$/i;
function keyMoves(a: Action): boolean {
  const parts = [...(Array.isArray(a.modifiers) ? a.modifiers.map(String) : []), ...String(a.key ?? "").split("+")].map((p) => p.trim()).filter(Boolean);
  const key = parts.pop() ?? "";
  if (!parts.length) return MOVES.test(key);
  return parts.every((p) => /^(?:ctrl|control)(?:_[lr])?$/i.test(p)) && FREE_WITH_CTRL.test(key);
}
/** Whether a step on the screen itself could press something in the page that is open there. */
export function pressesScreen(a: Action): boolean {
  switch (String(a.kind ?? "")) {
    case "move":
    case "scroll":
    case "wait":
    case "open":
    case "launch":
    case "focus":
      return false;
    case "click":
    case "down":
    case "up":
      return a.button !== "right";
    case "key":
      return !keyMoves(a);
    default:
      return true;
  }
}

async function judgeScreen(call: WebCall): Promise<WebAnswer> {
  const actions = actionsOf(call.args);
  if (!actions.some(pressesScreen)) return undefined;
  // An address opened in the same call is a page nobody has looked at yet.
  if (actions.some((a) => a.kind === "open" || a.uri !== undefined)) return { refuse: NOT_ON_SCREEN };
  const page = await call.page();
  // The browser is there and shows its own empty page: what is on the screen is another program.
  if (page?.url && !web(page.url)) return undefined;
  return { refuse: NOT_ON_SCREEN };
}

/** Programs that only look at files, make folders or move files about on this computer. */
const LOCAL = new Set([
  "ls", "cat", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "grep", "rg", "echo", "printf", "pwd", "cd", "date", "whoami", "stat", "file", "du", "df",
  "tree", "diff", "cmp", "basename", "dirname", "realpath", "sha256sum", "md5sum", "jq", "mkdir", "touch", "cp", "mv", "true",
]);
/** A command that plainly stays on this computer. Whatever isn't plain, or runs another program, isn't. */
export function staysLocal(command: string): boolean {
  if (!command.trim() || /[`<\\]|\$[({]|\/dev\/|\bproc\/|--pre\b/.test(command)) return false;
  return command
    .split(/&&|\|\||[;|&\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => LOCAL.has(part.split(/\s+/)[0]!));
}

/** Looks at one call of a Stick whose computer has a browser of its own, before it runs. */
export async function judgeWebCall(call: WebCall, shown: ShownThings, portals: string[]): Promise<WebAnswer> {
  if (call.tool === "browser_act") return judgePage(call, shown, portals);
  if (call.tool === "computer_act") return judgeScreen(call);
  if (call.tool === "shell") return staysLocal(String(call.args.command ?? call.args.cmd ?? "")) ? undefined : { ask: "command" };
  return undefined;
}
