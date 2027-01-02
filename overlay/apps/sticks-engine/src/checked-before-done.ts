// "Done" only when a check ran (queue item 88, an idea from cosmicstack-labs/mercury-agent, MIT; Ray 2026-12-17
// "Keep that"). Patches 0022, 0023 and 0064 tell a Stick to claim only what its tools did and to say what failed. This
// adds a check of the result itself: after a batch of tool calls (patch 0071, which patch 0082 lets see the batch), a
// run that made or changed something and has not looked at it since is told, once, to check the result before it
// says the job is done, or to say plainly what is still unchecked. When the run ends with a change nobody looked at,
// an unchecked_end harness event is written, so the share of such runs can be measured per Stick.
//
// What counts, by the tool's name (the real tool inside use_tool and the connector runners) and, for a shell, by its
// command:
//   - made or changed something: create, write, edit, update, delete and the like, a browser or computer act, a shell
//     command that writes (>, rm, mv, sed -i, git commit, an install). A call that failed changed nothing.
//   - a check: read, get, list, search, open, view, a snapshot or screenshot, and a shell command that tests or reads
//     (a test runner, cat, grep, ls, git diff). A check that failed checked nothing.
//   - neither: talking (the reply, asking the person, another Stick), memory, finding tools, and sends. A send is not
//     a change to check: the send's own answer says whether it went, and most sent messages cannot be read back.
// A check after a change covers the changes before it. Matching each check to the thing it read is not attempted: a
// small model checks too little far more often than it checks the wrong thing.
// STICKS_CHECK_BEFORE_DONE=off switches it off.
import type { HarnessEvent } from "./harness.js";

/** One tool call of a batch, as patch 0082 gives it to the steers. */
export type SteerCall = { name: string; args: Record<string, unknown>; failed: boolean };

export type CallKind = "change" | "check" | "both" | "neither";

/** The note a run gets once, after the batch that left a change unchecked. */
export const CHECK_BEFORE_DONE_NOTE =
  "[Automated message from Sticks, not from your owner] " +
  "You have made or changed something in this job. Before you tell your owner it is done, check the result: open or " +
  "read back what you made or changed, or run its test, and make sure it holds what you will say it does. If you " +
  "cannot check it, say plainly in your reply what you did not check.";

/** The calls that wrap the real tool: its name and arguments are inside. */
const WRAPPERS = new Set(["use_tool", "connectors_execute_tool", "installed_execute_tool"]);

/** Shells: the command decides. */
const SHELLS = new Set(["shell", "computer_shell", "user_computer_shell", "run_command", "bash", "exec", "terminal"]);

/** Tools that neither change the work nor check it: talking, memory, planning, finding tools. */
const NEITHER = new Set([
  "message_user", "ask_user", "ask_bot", "message_bot", "message_agent", "handoff_to_bot", "respond_agent_connection",
  "remember", "save_memory", "recall_memory", "reflect_memory", "forget_secret", "request_secret", "secret_request",
  "save_note", "read_note", "scratchpad_add", "find_tool", "skill_read", "suggest_approval_rule", "suggest_team_learning",
  "show_steps", "react", "enter_computer_mode", "leave_computer_mode", "wait_on_hold", "end_call", "get_pause",
  "get_resume", "request_takeover", "connect_app", "update_preferences", "check_credits", "owner_free_time",
  "business_figures",
]);

/** Words that mean the call sent something (its own answer is the check). */
const SEND_WORDS = new Set(["send", "reply", "post", "notify", "invite", "comment", "forward"]);

/** Words that mean the call made or changed something. */
const CHANGE_WORDS = new Set([
  "create", "add", "new", "insert", "write", "edit", "update", "patch", "put", "set", "save", "upsert", "replace",
  "delete", "remove", "archive", "cancel", "close", "reopen", "move", "rename", "copy", "upload", "attach", "publish",
  "deploy", "install", "merge", "push", "commit", "apply", "approve", "reject", "assign", "label", "tag", "book",
  "submit", "import", "organize", "spawn", "act", "click", "fill", "press",
  "drag", "pay", "refund", "transfer", "grant", "revoke", "enable", "disable", "configure", "change", "mark",
]);

/** Words that mean the call looked at something. */
const CHECK_WORDS = new Set([
  "read", "get", "list", "search", "find", "fetch", "view", "open", "show", "query", "check", "verify", "test", "look",
  "lookup", "describe", "inspect", "observe", "snapshot", "screenshot", "status", "diff", "preview", "browse",
  "download", "count", "history", "logs", "log", "inbox", "catalog", "navigate",
]);

/** A shell command that tests or reads. */
const SHELL_CHECK =
  /(^|[\s;&|(])(cat|head|tail|less|grep|rg|ls|find|stat|wc|diff|cmp|file|jq|sha256sum|md5sum|pytest|vitest|jest|mocha|tsc|eslint|ruff|mypy|curl|wget)\b|\b(npm|pnpm|yarn|bun)\s+(run\s+)?(test|check|lint|typecheck)\b|\bgit\s+(status|diff|log|show)\b|\b(go|cargo|dotnet|mvn|gradle)\s+test\b|\bpython3?\s+-m\s+(pytest|unittest)\b|\bphp\s+artisan\s+test\b/;

/** A shell command that writes. */
const SHELL_CHANGE =
  /(^|[^<>&=\-0-9])>>?\s*(?!\/dev\/null)[^\s&>]|\bcurl\b[^|;&]*-X\s*(POST|PUT|PATCH|DELETE)\b|(^|[\s;&|(])(rm|mv|cp|mkdir|touch|tee|chmod|chown|ln|truncate|dd|unzip|tar)\b|\bsed\s+(-[a-zA-Z]*i|--in-place)|\bgit\s+(add|commit|push|merge|rebase|reset|checkout|switch|apply|cherry-pick|tag)\b|\b(npm|pnpm|yarn|bun|pip3?|apt(-get)?|brew|composer|gem|cargo)\s+(install|add|i|remove|uninstall)\b|\b(docker|kubectl)\s+(run|apply|delete|rm|compose)\b/;

/** The words of a tool name: snake, kebab, dotted and camel case split; an MCP prefix (mcp__server__) dropped. */
export function nameWords(name: string): string[] {
  const bare = name.replace(/^mcp__.*?__/, "");
  return bare
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** The real tool of a call: what use_tool and the connector runners wrap. */
export function realCall(call: { name: string; args: Record<string, unknown> }): { name: string; args: Record<string, unknown> } {
  if (!WRAPPERS.has(call.name)) return call;
  const inner = call.args?.name ?? call.args?.tool ?? call.args?.toolName;
  const args = call.args?.arguments ?? call.args?.args ?? call.args?.input;
  return {
    name: typeof inner === "string" && inner ? inner : call.name,
    args: args && typeof args === "object" ? (args as Record<string, unknown>) : {},
  };
}

/** What a shell command does: tests or reads, writes, both, or neither (an unknown program is not judged). */
export function shellKind(command: string): CallKind {
  const change = SHELL_CHANGE.test(command);
  const check = SHELL_CHECK.test(command);
  return change && check ? "both" : change ? "change" : check ? "check" : "neither";
}

/** What one call did, before its result is known. */
export function callKind(call: { name: string; args: Record<string, unknown> }): CallKind {
  const real = realCall(call);
  const name = real.name;
  if (NEITHER.has(name)) return "neither";
  if (SHELLS.has(name)) {
    const command = real.args?.command ?? real.args?.cmd ?? real.args?.script;
    return typeof command === "string" ? shellKind(command) : "neither";
  }
  const words = nameWords(name);
  if (words.some((w) => SEND_WORDS.has(w))) return "neither";
  if (words.some((w) => CHANGE_WORDS.has(w))) return "change";
  if (words.some((w) => CHECK_WORDS.has(w))) return "check";
  return "neither";
}

/** What a run's tracker keeps: the changes not looked at since, and whether the run had its note. */
type RunState = { unchecked: string[]; noted: boolean; stick?: string; thread?: string };

const MAX_RUNS = 2000;
const MAX_NAMES = 5;

/**
 * Per run: the changes no check has followed yet. `steer` is for sticksTurnSteers (patch 0071/0082); `finished` is for
 * runFinishedHooks (patch 0006). Bounded: a run whose finish never came falls out after MAX_RUNS newer ones.
 */
export class CheckedBeforeDone {
  private runs = new Map<string, RunState>();

  constructor(private record: (e: HarnessEvent) => unknown = () => {}) {}

  /** Takes in one batch; answers the note once per run when a change is left unchecked after it. */
  steer = ({ runId, calls }: { runId: string; calls?: SteerCall[] }): string | undefined => {
    if (!runId || !calls?.length) return undefined;
    const state = this.runs.get(runId) ?? { unchecked: [], noted: false };
    for (const call of calls) {
      const kind = callKind(call);
      if (call.failed || kind === "neither") continue;
      if (kind === "check" || kind === "both") state.unchecked = [];
      if (kind === "change") {
        const name = realCall(call).name;
        if (!state.unchecked.includes(name) && state.unchecked.length < MAX_NAMES) state.unchecked.push(name);
      }
    }
    this.runs.delete(runId);
    this.runs.set(runId, state);
    while (this.runs.size > MAX_RUNS) this.runs.delete(this.runs.keys().next().value as string);
    if (!state.unchecked.length || state.noted) return undefined;
    state.noted = true;
    return CHECK_BEFORE_DONE_NOTE;
  };

  /** What is still unchecked in this run (names of the tools that changed it), for tests and the finish. */
  unchecked(runId: string): string[] {
    return [...(this.runs.get(runId)?.unchecked ?? [])];
  }

  /** The run is over: writes unchecked_end when a change was left unchecked, and forgets the run. */
  finished = (e: { runId: string; botId?: string; threadId?: string; outcome?: string }): void => {
    const state = this.runs.get(e.runId);
    this.runs.delete(e.runId);
    if (!state?.unchecked.length) return;
    void Promise.resolve(
      this.record({
        kind: "unchecked_end",
        stick: e.botId ?? "",
        thread: e.threadId ?? "",
        run: e.runId,
        tool: state.unchecked.join(","),
        reason: `run ended (${e.outcome ?? "unknown"}) with a change no check followed`,
        detail: { noted: state.noted },
      }),
    ).catch(() => {});
  };
}

/** On unless STICKS_CHECK_BEFORE_DONE is off. */
export function checkBeforeDoneOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STICKS_CHECK_BEFORE_DONE?.trim().toLowerCase() !== "off";
}
