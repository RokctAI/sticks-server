// The model hears what a tender tool takes from the built-in tool list (patches 0027, 0119, 0150, 0153); the engine's own
// page of the plugin says it once more. When only one of the two learns a new field, no Stick can use it and nothing
// fails: that happened to the points of a bid (2026-12-28). So both have to name the same fields.
import { describe, expect, it } from "vitest";
import { sticksTools } from "../../../packages/adapters/src/tools/builtin-sticks.tool-definition.ts";
import { tendersPluginDocument } from "./tenders-plugin.js";

type Schema = { type?: string; enum?: unknown[]; description?: string; items?: Schema; properties?: Record<string, Schema>; required?: string[] };
type Operation = { operationId: string; parameters?: { name: string; required?: boolean; schema: Schema }[]; requestBody?: { content: Record<string, { schema: Schema }> } };

const operations = Object.values((tendersPluginDocument("https://engine.example") as { paths: Record<string, Record<string, Operation>> }).paths).flatMap((p) => Object.values(p));
/** Every field with its place, its choices and whether it must be given: "items.*.kind (paper|form) !". */
const fields = (s: Schema, at = ""): string[] =>
  Object.entries(s.properties ?? {}).flatMap(([name, v]) => [
    `${at}${name}${v.enum ? ` (${v.enum.join("|")})` : ""}${s.required?.includes(name) ? " !" : ""}`,
    ...fields(v, `${at}${name}.`),
    ...(v.items ? fields(v.items, `${at}${name}.*.`) : []),
  ]);

describe("what a tender tool takes", () => {
  it.each(operations.map((o) => o.operationId))("%s: the model is told the same fields as the engine's own page names", (name) => {
    const op = operations.find((o) => o.operationId === name)!;
    const own: Schema = op.requestBody
      ? op.requestBody.content["application/json"]!.schema
      : { properties: Object.fromEntries((op.parameters ?? []).map((p) => [p.name, p.schema])), required: (op.parameters ?? []).filter((p) => p.required).map((p) => p.name) };
    const tool = sticksTools.find((t) => t.name === name);
    expect(tool, "not among the built-in tools").toBeDefined();
    expect(fields(tool!.inputSchema as Schema).sort()).toEqual(fields(own).sort());
  });
});
