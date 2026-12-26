// Who may change the Plan On A Page (Ray 2026-12-10: "allow only the chief of staff or stick with highest role to be
// able to update vision, etc"). Every Stick reads the plan (area "plan" in pulsar-plugin-docs.ts, always on). Only the
// top Stick of its space may create, update or submit plan records: the chief of staff (hiring.ts rules, so a chief of
// staff made by another Stick does not count), or, when the space has none, the first Stick the owner made (the lead,
// lead-stick.ts). Writes still ask the owner each time, and the owner still sets the plan up in onboarding, or by
// answering the same questions here (plan-answers.ts).
import { effectiveKind } from "./hiring.js";
import { pluginName } from "./pulsar-plugin-docs.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export const PLAN_AREA = "plan";
export const PLAN_PLUGIN = pluginName(PLAN_AREA);
export const PLAN_READ_OPS: readonly string[] = ["find", "get"];

export const NOT_PLAN_EDITOR =
  "Only the chief of staff Stick changes the Plan On A Page. You may read it. If it should change, ask the chief of staff and say why. Nothing was changed.";

type Row = { id: string; spawnKey: string | null; description: string | null; parentBotId: string | null };

/** The top Stick among one space's Sticks, oldest first. Pure; tested. */
export function planEditor(rows: readonly Row[]): string | undefined {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const chief = rows.find((r) => effectiveKind(r, r.parentBotId ? byId.get(r.parentBotId) : undefined) === "chief");
  return (chief ?? rows.find((r) => !r.parentBotId))?.id;
}

/** Whether [stickId] may write plan records. */
export async function mayEditPlan(query: SqlQuery, stickId: string): Promise<boolean> {
  const rows = (await query(
    `SELECT b.id, b."spawnKey", b.description, b."parentBotId" FROM bots b
       JOIN bots me ON me.id = $1 AND me."spaceId" = b."spaceId"
      WHERE b."archivedAt" IS NULL ORDER BY b."createdAt" ASC, b.id ASC`,
    [stickId],
  )) as Row[];
  return planEditor(rows) === stickId;
}
