// Skill tidy-up (Hermes v1.0.0 "curator", 2026-12-11). Skills a Stick made for itself are tracked by use (patch 0047
// tells us each read and each make). Unused for STALE_DAYS they are marked stale; unused for ARCHIVE_DAYS they are
// archived: copied here and taken out of the Stick's skill list, so the list stays short. An archived skill can be
// brought back (POST /internal/skills/restore). Skills the owner made are never touched. Runs once a day.
import type { SqlQuery } from "./plugin-draft-store.js";

export const STALE_DAYS = 30;
export const ARCHIVE_DAYS = 90;

export const SKILL_LIFE_SQL = [
  `CREATE TABLE IF NOT EXISTS sticks_skill_life (
    skill_id text PRIMARY KEY,
    space_id text NOT NULL,
    state text NOT NULL DEFAULT 'active',
    uses integer NOT NULL DEFAULT 0,
    last_used_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS sticks_skill_archive (
    id text PRIMARY KEY,
    space_id text NOT NULL,
    user_id text NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    content text NOT NULL,
    files jsonb,
    archived_at timestamptz NOT NULL DEFAULT now()
  )`,
];

/** What a skill should be after `idleDays` without use. Pure; tested. */
export function lifeState(idleDays: number): "active" | "stale" | "archived" {
  if (idleDays >= ARCHIVE_DAYS) return "archived";
  if (idleDays >= STALE_DAYS) return "stale";
  return "active";
}

export class SkillCurator {
  constructor(private readonly sql: SqlQuery) {}

  async ensure(): Promise<void> {
    for (const q of SKILL_LIFE_SQL) await this.sql(q, []);
  }

  /** A Stick made a skill (tracked from now on) or read one it made (back to active). */
  async used(e: { kind: "read" | "create"; skillId: string; spaceId: string }): Promise<void> {
    if (e.kind === "create") {
      await this.sql(
        `INSERT INTO sticks_skill_life (skill_id, space_id) VALUES ($1, $2) ON CONFLICT (skill_id) DO NOTHING`,
        [e.skillId, e.spaceId],
      );
      return;
    }
    await this.sql(
      `UPDATE sticks_skill_life SET uses = uses + 1, last_used_at = now(), state = 'active' WHERE skill_id = $1`,
      [e.skillId],
    );
  }

  /** The daily pass. Returns how many went stale and how many were archived. */
  async pass(now = new Date()): Promise<{ stale: number; archived: number }> {
    const rows = (await this.sql(
      `SELECT skill_id, state, last_used_at FROM sticks_skill_life WHERE state <> 'archived'`,
      [],
    )) as Array<{ skill_id: string; state: string; last_used_at: Date | string }>;
    let stale = 0;
    let archived = 0;
    for (const r of rows) {
      const idle = (now.getTime() - new Date(r.last_used_at).getTime()) / 86_400_000;
      const next = lifeState(idle);
      if (next === r.state) continue;
      if (next === "stale") {
        await this.sql(`UPDATE sticks_skill_life SET state = 'stale' WHERE skill_id = $1`, [r.skill_id]);
        stale++;
      } else if (next === "archived") {
        const moved = (await this.sql(
          `WITH gone AS (DELETE FROM agent_skills WHERE id = $1 AND source = 'user' RETURNING id, "spaceId", "userId", name, description, content, files)
           INSERT INTO sticks_skill_archive (id, space_id, user_id, name, description, content, files)
           SELECT id, "spaceId", "userId", name, description, content, files FROM gone RETURNING id`,
          [r.skill_id],
        )) as unknown[];
        await this.sql(`UPDATE sticks_skill_life SET state = 'archived' WHERE skill_id = $1`, [r.skill_id]);
        if (moved.length) archived++;
      }
    }
    return { stale, archived };
  }

  /** Brings an archived skill back, active again. False when it is not archived or its name is taken now. */
  async restore(id: string, spaceId: string): Promise<boolean> {
    const back = (await this.sql(
      `WITH a AS (DELETE FROM sticks_skill_archive WHERE id = $1 AND space_id = $2 RETURNING *)
       INSERT INTO agent_skills (id, "spaceId", "userId", name, description, content, files, source, "updatedAt")
       SELECT id, space_id, user_id, name, description, content, files, 'user', now() FROM a
       ON CONFLICT DO NOTHING RETURNING id`,
      [id, spaceId],
    )) as unknown[];
    if (!back.length) return false;
    await this.sql(`UPDATE sticks_skill_life SET state = 'active', last_used_at = now() WHERE skill_id = $1`, [id]);
    return true;
  }

  async listArchived(spaceId: string): Promise<Array<{ id: string; name: string; description: string; archived_at: string }>> {
    return (await this.sql(
      `SELECT id, name, description, archived_at FROM sticks_skill_archive WHERE space_id = $1 ORDER BY archived_at DESC LIMIT 200`,
      [spaceId],
    )) as Array<{ id: string; name: string; description: string; archived_at: string }>;
  }
}
