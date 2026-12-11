import { describe, expect, it } from "vitest";
import { BUILTIN_PLUGIN } from "./builtin-plugins.js";
import { seedBuiltinPlugin } from "./plugin-seed.js";
import { sqlDraftRepository } from "./plugin-draft-store.js";
import { GITHUB_PLUGIN_DOCUMENT, GITHUB_PLUGIN_NAME } from "./github-plugin-document.js";
import { onboardingPluginDocument } from "./hub-onboarding.js";
import { dutyPluginDocument } from "./duty.js";
import { ownerComputerPluginDocument } from "./owner-computer.js";
import { calculatorPluginDocument } from "./calculator.js";
import { goalPluginDocument } from "./keep-going-wiring.js";
import { recordConfirmPluginDocument } from "./record-requests.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import type { DraftPlugin } from "./plugin-builder.js";

function memoryQuery(): SqlQuery {
  const rows = new Map<string, DraftPlugin>();
  return async (text, values = []) => {
    if (text.startsWith("SELECT body")) {
      const hit = rows.get(String(values[0]));
      return hit ? [{ body: hit }] : [];
    }
    if (text.startsWith("INSERT INTO plugin_draft")) {
      rows.set(String(values[0]), JSON.parse(String(values[2])) as DraftPlugin);
      return [];
    }
    throw new Error(`unexpected statement: ${text}`);
  };
}

const url = "https://engine.example.test";

// Every built-in the engine seeds at start, with the document it seeds. Adding a seed in engine.ts means adding it here.
const seeds: Array<[string, unknown]> = [
  [GITHUB_PLUGIN_NAME, GITHUB_PLUGIN_DOCUMENT],
  [BUILTIN_PLUGIN.hubOnboarding, onboardingPluginDocument(url)],
  [BUILTIN_PLUGIN.duty, dutyPluginDocument(url)],
  [BUILTIN_PLUGIN.thisComputer, ownerComputerPluginDocument(url)],
  [BUILTIN_PLUGIN.calculator, calculatorPluginDocument(url)],
  [BUILTIN_PLUGIN.goal, goalPluginDocument(url)],
  [BUILTIN_PLUGIN.recordConfirm, recordConfirmPluginDocument(url)],
];

describe("engine start seeds every built-in plugin", () => {
  it("covers the whole list", () => {
    expect(seeds.map(([n]) => n).sort()).toEqual(Object.values(BUILTIN_PLUGIN).sort());
  });
  it.each(seeds)("%s seeds without throwing and is stored approved", async (name, doc) => {
    const repo = sqlDraftRepository(memoryQuery());
    expect(await seedBuiltinPlugin(repo, name, doc)).toBe("seeded");
    expect((await repo.get(name))?.status).toBe("approved");
  });
});
