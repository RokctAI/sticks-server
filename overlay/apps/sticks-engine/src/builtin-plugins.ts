// The names of the engine's built-in plugins, seeded at start (plugin-seed.ts). One list, so the boot test
// (builtin-plugins.test.ts) seeds every one of them: a name the plugin builder refuses (e.g. "this_computer",
// underscores are not allowed) crashed the engine at start on 2026-12-11 and only the safe-switch saved it.
export const BUILTIN_PLUGIN = {
  github: "github",
  hubOnboarding: "hub-onboarding",
  duty: "duty",
  thisComputer: "this-computer",
  calculator: "calculator",
  goal: "goal",
  recordConfirm: "record-confirm",
} as const;
