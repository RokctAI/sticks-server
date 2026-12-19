// Per-model profile (queue item 61, from item 14; small-model harness, Ray 2026-12-11 agent #1136). The harness has
// two kinds of parts:
//  - Core, the same for every model: the tools, Pulsar's validation and fix-it errors, the read-back that decides
//    "done", tool facts and the job OK on cost, the confirm rules and the prompt-injection confirm (patch 0010).
//    Nothing here touches them.
//  - Compensations for what a small model gets wrong. These sit in a profile per model, so a big model gets looser
//    rails: more fix-it tries before it must stop and ask, no extra thinking after a hard step (it already thinks
//    well), and a second look only on steps that move money.
// The profile is picked from the model the run is on (the Run row's model id, which Auto and the backups write).
// An unknown model gets the small profile, because tighter rails are the safe side.
// STICKS_MODEL_PROFILES changes the pick: comma-separated `part-of-model-id=profile`, e.g. "sonnet=large,opus=large".
// The first entry whose part is in the model id wins; entries from the setting come before the built-in ones.
// Step size and prompt length (patch 0079) are in the profile too, unset in both by default, so every run keeps
// today's: no wrap-up point of its own (only the server-wide MAX_TOOL_CALLS_PER_TURN fuse) and the model's whole
// window. STICKS_MODEL_PROFILE_LIMITS sets them per profile: comma-separated `profile.steps=N` and
// `profile.prompt=N`, e.g. "small.steps=40,small.prompt=64000". A limit only tightens a run: a helper run keeps its
// own when that is lower, and no steps value lets a run past MAX_TOOL_CALLS_PER_TURN.
import { MAX_FIX_TRIES } from "./harness.js";
import type { Risk } from "./second-look.js";

export type ProfileName = "small" | "large";

export type ModelProfile = {
  name: ProfileName;
  /** Fix-it tries on the same refused call before the Stick is told to stop and ask a person. */
  fixTries: number;
  /** Thinking level for the run's next model call after a hard step; "off" leaves the level as it is. */
  hardStepThinking: string;
  /** Which risky steps get the cheap second look before they run. */
  secondLook: readonly Risk[];
  /** Step size: tool calls in one turn before the Stick is told to finish with what it has. Unset: no limit of the
   * profile's own. */
  turnToolCalls?: number;
  /** Prompt length: input tokens each model call stays under. Unset: the model's own window. */
  promptTokens?: number;
};

export type Profiles = Readonly<Record<ProfileName, ModelProfile>>;

export const PROFILES: Profiles = {
  // Today's rails, as built in items 14 and 60: Sticks run on Haiku. Neither profile sets step size or prompt length.
  small: { name: "small", fixTries: MAX_FIX_TRIES, hardStepThinking: "high", secondLook: ["money", "irreversible"] },
  large: { name: "large", fixTries: 3, hardStepThinking: "off", secondLook: ["money"] },
};

/** Built in, checked in order: small words first, so "gpt-5-mini" is small and "claude-sonnet" is large. */
const BUILT_IN: ReadonlyArray<[string, ProfileName]> = [
  ["haiku", "small"],
  ["mini", "small"],
  ["nano", "small"],
  ["flash", "small"],
  ["lite", "small"],
  ["opus", "large"],
  ["sonnet", "large"],
  ["gpt-5", "large"],
];

export type ProfileRules = ReadonlyArray<[string, ProfileName]>;

/** Reads STICKS_MODEL_PROFILES. A bad entry is skipped and named, so a typo never takes the setting down. */
export function parseProfileRules(raw: string | undefined): { rules: ProfileRules; skipped: string[] } {
  const rules: [string, ProfileName][] = [];
  const skipped: string[] = [];
  for (const entry of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = entry.indexOf("=");
    const part = eq > 0 ? entry.slice(0, eq).trim().toLowerCase() : "";
    const name = eq > 0 ? entry.slice(eq + 1).trim().toLowerCase() : "";
    if (part && (name === "small" || name === "large")) rules.push([part, name]);
    else skipped.push(entry);
  }
  return { rules: [...rules, ...BUILT_IN], skipped };
}

/** The smallest step size and prompt length a setting may give, so a typo cannot leave a Stick unable to work. */
export const MIN_TURN_TOOL_CALLS = 5;
export const MIN_PROMPT_TOKENS = 16_000;

/** Reads STICKS_MODEL_PROFILE_LIMITS onto the profiles. A bad entry is skipped and named; the rest still apply. */
export function parseProfileLimits(raw: string | undefined, base: Profiles = PROFILES): { profiles: Profiles; skipped: string[] } {
  const profiles: Record<ProfileName, ModelProfile> = { small: { ...base.small }, large: { ...base.large } };
  const skipped: string[] = [];
  for (const entry of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [, name = "", part = "", digits = ""] = /^(small|large)\.(steps|prompt)\s*=\s*(\d+)$/i.exec(entry) ?? [];
    const value = Number(digits);
    const key = part.toLowerCase() === "steps" ? "turnToolCalls" : "promptTokens";
    const min = key === "turnToolCalls" ? MIN_TURN_TOOL_CALLS : MIN_PROMPT_TOKENS;
    if (!name || !Number.isSafeInteger(value) || value < min) {
      skipped.push(entry);
      continue;
    }
    profiles[name.toLowerCase() as ProfileName][key] = value;
  }
  return { profiles, skipped };
}

/** The profile for a model id; no id or an unknown model gets the small profile. */
export function profileFor(modelId: string | null | undefined, rules: ProfileRules = BUILT_IN, profiles: Profiles = PROFILES): ModelProfile {
  const id = (modelId ?? "").toLowerCase();
  if (!id) return profiles.small;
  const hit = rules.find(([part]) => id.includes(part));
  return profiles[hit?.[1] ?? "small"];
}

/** A run's step size and prompt length (patch 0079) from its model's profile; unset ones are left out. */
export function runLimitsFor(profile: ModelProfile): { wrapUpAfterToolCalls?: number; contextBudgetTokens?: number } {
  return {
    ...(profile.turnToolCalls ? { wrapUpAfterToolCalls: profile.turnToolCalls } : {}),
    ...(profile.promptTokens ? { contextBudgetTokens: profile.promptTokens } : {}),
  };
}

/** The model a chat's newest run is on, or undefined when it has no run yet. */
export type ModelOfThread = (threadId: string) => Promise<string | undefined>;

/** Looks the profile up for a chat; any failure gives the small profile. */
export function threadProfile(modelOf: ModelOfThread, rules: ProfileRules = BUILT_IN, profiles: Profiles = PROFILES) {
  return async (threadId: string): Promise<ModelProfile> => {
    if (!threadId) return profiles.small;
    try {
      return profileFor(await modelOf(threadId), rules, profiles);
    } catch {
      return profiles.small;
    }
  };
}
