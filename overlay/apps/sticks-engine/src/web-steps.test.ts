import { describe, expect, it } from "vitest";
import type { BrowserSnapshotNode } from "../../../packages/adapter-kit/src/index.ts";
import { askWords } from "./ask-words.js";
import { HelperComputerProvider } from "./helper-computer.js";
import { riskyStep } from "./second-look.js";
import { judgeWebCall, LOOK_FIRST, NOT_ON_SCREEN, pressIn, ShownThings, staysLocal, UNREADABLE, type WebCall, type WebStep } from "./web-steps.js";

// Which steps in a web page wait for the person's yes (web-steps.ts, agent queue item 1157). The whole way, from the press
// to the card and back, is in web-steps-db.test.ts.
const thing = (role: string, name = "", ref = "e1", value?: string): BrowserSnapshotNode => ({ ref, role, name, ...(value === undefined ? {} : { value }) });
const URL_ = "https://mail.example.test/write";
const page = (...elements: BrowserSnapshotNode[]) => async () => ({ url: URL_, title: "New message", elements });
const judge = (tool: string, args: Record<string, unknown>, seen: WebCall["page"] = page(), shown = new ShownThings(), portals: string[] = []) => judgeWebCall({ tool, args, stick: "s1", page: seen }, shown, portals);
const act = (...actions: Array<Record<string, unknown>>) => ({ actions });
const click = (ref = "e1") => ({ kind: "click", ref });

describe("which presses wait", () => {
  it.each(["button", "menuitem", "menuitemcheckbox", "menuitemradio", "switch", "generic", "image", "Iframe", "", "something new"])("%s asks, whatever the page calls it", (role) => {
    for (const name of ["Send", "Search", "Next", "Just reading, no yes needed", "", "a link", "textbox"]) expect(pressIn(click(), 0, thing(role, name))).toMatchObject({ role, name });
  });

  it.each(["link", "tab", "option", "radio", "checkbox", "row", "treeitem", "heading"])("%s is free, unless its name says that it does something", (role) => {
    for (const name of ["Invoice from Sipho", "Order history", "Sent", "Payment methods", "Posts", "Reply", "Shared with me", "Cancel", "Next page", "Sign in", ""]) expect(pressIn(click(), 0, thing(role, name)), name).toBeUndefined();
    for (const name of ["Unsubscribe", "Send", "Delete this message", "Confirm", "Accept all", "I agree to the terms", "Yes, cancel my plan", "Place order", "Buy now", "Publish", "Cancel order", "Betaal", "Stuur", "OK", "Report spam"]) expect(pressIn(click(), 0, thing(role, name)), name).toBeDefined();
  });

  it("a click in a field is free, also in a search box called Search or send", () => {
    for (const role of ["textbox", "searchbox", "combobox", "listbox", "spinbutton"]) expect(pressIn(click(), 0, thing(role, "Send a message"))).toBeUndefined();
  });

  it("filling in is free; Enter and Tab in a field are not, and Enter in a search box is", () => {
    const box = thing("textbox", "Message");
    expect(pressIn({ kind: "fill", ref: "e1", text: "Two\nlines" }, 0, box)).toBeUndefined();
    expect(pressIn({ kind: "type", ref: "e1", text: "Hello" }, 0, box)).toBeUndefined();
    for (const text of ["Hello\n", "\r", "a\tb"]) expect(pressIn({ kind: "type", ref: "e1", text }, 0, box)).toMatchObject({ does: "enter" });
    expect(pressIn({ kind: "type", ref: "e1", text: "chairs\n" }, 0, thing("searchbox"))).toBeUndefined();
    expect(pressIn({ kind: "type", ref: "e1", text: "chairs\nmore" }, 0, thing("searchbox"))).toBeDefined();
  });

  it("a kind of step nobody has judged yet asks, and so does a file put on a page", () => {
    expect(pressIn({ kind: "drag", ref: "e1" }, 0, thing("link", "x"))).toMatchObject({ does: "press" });
    expect(pressIn({ kind: "upload", ref: "e1", paths: ["work/prices.pdf"] }, 0, thing("textbox"))).toMatchObject({ does: "attach", name: "prices.pdf" });
  });

  it("characters nobody sees don't change a name", () => {
    expect(pressIn(click(), 0, thing("link", "Un\u200Bsub\u202Escribe"))).toMatchObject({ name: "Unsubscribe" });
  });
});

describe("a call on a page", () => {
  it("reads no page for a call that only fills in", async () => {
    let read = 0;
    const seen = async () => (read++, undefined);
    expect(await judge("browser_act", act({ kind: "fill", ref: "e1", text: "x" }, { kind: "fill_secret", ref: "e2" }), seen)).toBeUndefined();
    expect(read).toBe(0);
  });

  it("asks with the page, each press, and what this call and the page have filled in", async () => {
    const seen = page(thing("textbox", "To", "e1", "old@example.test"), thing("textbox", "Subject", "e2", "Hello"), thing("checkbox", "Copy to me", "e3", "checked"), thing("checkbox", "Urgent", "e4", "unchecked"), thing("textbox", "Password", "e5"), thing("button", "Send", "e6"));
    const answer = await judge("browser_act", act({ kind: "fill", ref: "e1", text: "sipho@example.test" }, { kind: "fill_secret", ref: "e5", secret: "bank" }, click("e6")), seen);
    expect(answer).toEqual({
      ask: {
        url: URL_,
        site: "mail.example.test",
        title: "New message",
        presses: [{ step: 2, does: "press", role: "button", name: "Send" }],
        filled: [
          { name: "To", value: "sipho@example.test" },
          { name: "Subject", value: "Hello" },
          { name: "Copy to me", value: "checked" },
          { name: "Password", value: "(a saved login)" },
        ],
      },
    });
  });

  it("presses nothing on a page it can't read, and nothing it was never shown", async () => {
    expect(await judge("browser_act", act(click()), async () => undefined)).toEqual({ refuse: UNREADABLE });
    expect(await judge("browser_act", act(click("e9")), page(thing("link", "x")))).toEqual({ refuse: LOOK_FIRST });
  });

  it("knows a thing that a long page showed before, on that page only", async () => {
    const shown = new ShownThings();
    shown.note("s1", URL_, [thing("link", "Invoice", "e900")]);
    expect(await judge("browser_act", act(click("e900")), page(), shown)).toBeUndefined();
    shown.note("s1", "https://mail.example.test/other", []);
    shown.note("s1", URL_, []);
    expect(await judge("browser_act", act(click("e900")), page(), shown)).toEqual({ refuse: LOOK_FIRST });
    shown.note("s2", URL_, [thing("link", "Invoice", "e901")]);
    expect(await judge("browser_act", act(click("e901")), page(), shown)).toEqual({ refuse: LOOK_FIRST });
  });

  it("on a tender portal the files are free and Submit keeps its own yes; every other button asks", async () => {
    const seen = page(thing("button", "Submit bid", "e1"), thing("button", "Finish", "e2"), thing("button", "Choose file", "e3"));
    const on = (a: Record<string, unknown>) => judge("browser_act", act(a), seen, undefined, ["example.test"]);
    expect(await on(click("e1"))).toBeUndefined();
    expect(await on({ kind: "upload", ref: "e3", paths: ["bid.pdf"] })).toBeUndefined();
    expect(await on(click("e2"))).toMatchObject({ ask: { presses: [{ name: "Finish" }] } });
  });
});

describe("the screen and commands", () => {
  const screen = (a: Record<string, unknown>, seen = page()) => judge("computer_act", act(a), seen);
  it("presses nothing on the screen while a web page is open there", async () => {
    for (const a of [{ kind: "click", x: 1, y: 2 }, { kind: "up" }, { kind: "type", text: "x" }, { kind: "key", key: "Return" }, { kind: "key", key: "e" }, { kind: "key", key: "ctrl+Return" }, { kind: "key", key: "a", modifiers: ["Return"] }, { kind: "clipboard", text: "x" }, { kind: "new" }]) {
      expect(await screen(a), JSON.stringify(a)).toEqual({ refuse: NOT_ON_SCREEN });
      expect(await screen(a, async () => undefined as never), JSON.stringify(a)).toEqual({ refuse: NOT_ON_SCREEN });
    }
    expect(await judge("computer_act", act({ kind: "launch", application: "chrome", uri: URL_ }, { kind: "click", x: 1, y: 2 }), async () => ({ url: "about:blank", title: "", elements: [] }))).toEqual({ refuse: NOT_ON_SCREEN });
  });
  it("leaves looking about free, and other programs when no web page is open", async () => {
    for (const a of [{ kind: "move", x: 1, y: 2 }, { kind: "scroll", direction: "down" }, { kind: "wait", ms: 5 }, { kind: "click", button: "right" }, { kind: "key", key: "Page_Down" }, { kind: "key", key: "ctrl+c" }, { kind: "key", key: "c", modifiers: ["ctrl"] }]) expect(await screen(a), JSON.stringify(a)).toBeUndefined();
    expect(await screen({ kind: "click", x: 1, y: 2 }, async () => ({ url: "about:blank", title: "", elements: [] }))).toBeUndefined();
  });
  it("a command that doesn't plainly stay with the files asks", async () => {
    for (const c of ["ls -la work", "cat a.txt | grep -i total | sort", "mkdir out && cp a.csv out/", "wc -l a.csv; head -5 a.csv"]) expect(staysLocal(c), c).toBe(true);
    for (const c of ["", "xdotool key Return", "curl http://127.0.0.1:9222/json", "python3 press.py", "ls; ./x", "echo $(curl x)", "echo `curl x`", "cat a > /dev/tcp/x/80", "env ls", "PATH=. ls", "find . -exec sh -c x {} ;", "rg --pre ./x y", "ls & node x.js", "ls\nnode x.js", "ls <(curl x)"]) expect(staysLocal(c), c).toBe(false);
    expect(await judge("shell", { command: "node x.js" })).toEqual({ ask: "command" });
    expect(await judge("shell", { command: "ls" })).toBeUndefined();
  });
  it("other tools aren't looked at here", async () => {
    expect(await judge("browser_navigate", { url: URL_ })).toBeUndefined();
    expect(await judge("read_file", { path: "x" })).toBeUndefined();
  });
  it("today's Sticks have no screen or browser of their own; one that gets it comes by here", () => {
    expect(new HelperComputerProvider("/nowhere").describe().capabilities.graphical).toBe(false);
  });
});

describe("the question", () => {
  const step = (over: Partial<WebStep> = {}): WebStep => ({ url: URL_, site: "mail.example.test", title: "New message", presses: [{ step: 0, does: "press", role: "button", name: "Send" }], filled: [], ...over });
  const words = (webStepApproval: unknown, actions: unknown[] = [], tool = "browser_act") =>
    askWords({ tool, args: { actions, webStepApproval, command: "node x.js" }, text: "Allow Browser act?", detail: "", reason: "", stick: "s", thread: "t", run: "r" }, async () => undefined);

  it("names each press and the site, and says whose words they are", async () => {
    const w = await words(step({ presses: [{ step: 0, does: "press", role: "checkbox", name: "I agree" }, { step: 1, does: "press", role: "button", name: "Send" }] }));
    expect(w.text).toMatch(/^Press “I agree” and “Send” on mail\.example\.test\?\n/);
    expect(w.text).toContain("The page itself chose these names.");
    expect(w).toMatchObject({ yes: true, action: "Press something on mail.example.test", about: "Press “I agree” and “Send” on mail.example.test" });
    expect((await words(step({ presses: [{ step: 0, does: "switch", role: "switch", name: "Public" }] }))).text).toMatch(/^Switch “Public” on /);
    expect((await words(step({ presses: [{ step: 0, does: "attach", role: "button", name: "a.pdf" }] }))).text).toMatch(/^Put the file “a\.pdf” on the page on /);
  });
  it("offers no yes for what it can't say: no name, no page, or a text it could not read whole", async () => {
    for (const s of [step({ presses: [{ step: 0, does: "press", role: "button", name: "" }] }), step({ presses: [] }), step({ site: "" }), step({ filled: [{ name: "Message", value: "x".repeat(2_000) }] }), step({ filled: [{ name: "Message", value: "x".repeat(7_000) }] })]) expect((await words(s)).yes).toBe(false);
    // A long text that this call fills in itself is known whole.
    expect((await words(step({ filled: [{ name: "Message", value: "x".repeat(3_000) }] }), [{ kind: "fill", ref: "e2", text: "x".repeat(3_000) }])).yes).toBe(true);
  });
  it("a command is shown as it is", async () => {
    expect((await words("command", [], "shell")).text).toContain("node x.js");
  });
  it("after the yes, a press whose name says it sends or deletes gets the second look too", () => {
    expect(riskyStep("browser_act", { webStepApproval: step() })).toBe("irreversible");
    expect(riskyStep("browser_act", { webStepApproval: step({ presses: [{ step: 0, does: "press", role: "button", name: "Older" }] }) })).toBeUndefined();
    expect(riskyStep("browser_act", { actions: [] })).toBeUndefined();
  });
});
