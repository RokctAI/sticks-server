// Storage for the app (Ray, 2026-12-06). GET /internal/storage tells the signed-in person how much of their plan's
// storage their photos and files use, so the app can show the one-line "Storage 86% full" warning.
// Used bytes are the sum of upstream's artifacts.size (every version) in the person's organization's spaces: photos are
// image/*, everything else is a file. Upstream's hidden kinds (step screenshots, app pages: a ";profile=" mime type)
// are internal and not counted. The quota comes from Pulsar (`/storage/quota`, the control plan's storage_quota_gb and
// quota_warn_percent). GET /internal/storage/items lists photos or files largest first for the Manage storage screen;
// deleting stays on upstream's artifacts.remove, which removes the stored blob and every version.
import type { SqlQuery } from "./plugin-draft-store.js";

export const DEFAULT_WARN_PERCENT = 80;
const GB = 1024 ** 3;

export type QuotaAnswer = { ok: boolean; quota_gb?: unknown; warn_percent?: unknown; [k: string]: unknown };
export interface StorageTransport {
  call(path: "/storage/quota", body: Record<string, unknown>): Promise<QuotaAnswer>;
}

export type StorageView = {
  used_bytes: number;
  photos_bytes: number;
  files_bytes: number;
  /** Absent when Pulsar did not answer; the app then shows no warning. */
  quota_bytes?: number;
  percent?: number;
  warn_percent: number;
  /** "warn" at or past warn_percent, "full" at 100. */
  state: "ok" | "warn" | "full" | "unknown";
};

const VISIBLE = `a."mimeType" NOT LIKE '%;profile=%'`;

export async function usedBytes(query: SqlQuery, orgId: string): Promise<{ photos: number; files: number }> {
  const rows = (await query(
    `SELECT COALESCE(SUM(CASE WHEN a."mimeType" LIKE 'image/%' THEN a.size ELSE 0 END), 0)::bigint AS photos,
            COALESCE(SUM(CASE WHEN a."mimeType" LIKE 'image/%' THEN 0 ELSE a.size END), 0)::bigint AS files
       FROM artifacts a JOIN spaces s ON s.id = a."spaceId" WHERE s."organizationId" = $1 AND ${VISIBLE}`,
    [orgId],
  )) as Array<{ photos: unknown; files: unknown }>;
  return { photos: Number(rows[0]?.photos ?? 0), files: Number(rows[0]?.files ?? 0) };
}

function warnPercentOf(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : DEFAULT_WARN_PERCENT;
}

export async function storageView(query: SqlQuery, orgId: string, t?: StorageTransport): Promise<StorageView> {
  const used = await usedBytes(query, orgId);
  const base = { used_bytes: used.photos + used.files, photos_bytes: used.photos, files_bytes: used.files };
  let answer: QuotaAnswer | undefined;
  try {
    answer = t ? await t.call("/storage/quota", {}) : undefined;
  } catch {
    answer = undefined;
  }
  const gb = Number(answer?.quota_gb);
  if (!answer?.ok || !Number.isFinite(gb) || gb <= 0) return { ...base, warn_percent: DEFAULT_WARN_PERCENT, state: "unknown" };
  const warn = warnPercentOf(answer.warn_percent);
  const quota = Math.round(gb * GB);
  const percent = Math.min(100, Math.floor((base.used_bytes * 100) / quota));
  return { ...base, quota_bytes: quota, percent, warn_percent: warn, state: percent >= 100 ? "full" : percent >= warn ? "warn" : "ok" };
}

export type StorageItem = {
  /** The family id: what artifacts.remove takes. */
  id: string;
  name: string;
  mime_type: string;
  /** Every version together. */
  bytes: number;
  created_at: string;
  stick_id?: string;
  stick_name?: string;
  /** True when a Stick made it (a run wrote it), false when it was sent to the Stick. */
  made_by_stick: boolean;
};

/** Photos or files in the person's organization, largest first (at most [limit], 200 by default). */
export async function storageItems(query: SqlQuery, orgId: string, kind: "photos" | "files", limit = 200): Promise<StorageItem[]> {
  const take = Math.min(Math.max(Math.floor(limit) || 200, 1), 500);
  const rows = (await query(
    `WITH fam AS (
       SELECT COALESCE(a."rootArtifactId", a.id) AS id, SUM(a.size)::bigint AS bytes, MAX(a.version) AS top
         FROM artifacts a JOIN spaces s ON s.id = a."spaceId"
        WHERE s."organizationId" = $1 AND ${VISIBLE} AND (a."mimeType" LIKE 'image/%') = $2
        GROUP BY COALESCE(a."rootArtifactId", a.id))
     SELECT fam.id, fam.bytes, l.name, l."mimeType" AS mime, l."createdAt" AS at, l."botId" AS bot, b.name AS bot_name,
            (l."runId" IS NOT NULL OR l."meetingSessionId" IS NOT NULL) AS made
       FROM fam JOIN artifacts l ON COALESCE(l."rootArtifactId", l.id) = fam.id AND l.version = fam.top
       LEFT JOIN bots b ON b.id = l."botId"
      ORDER BY fam.bytes DESC, fam.id LIMIT $3`,
    [orgId, kind === "photos", take],
  )) as Array<{ id: string; bytes: unknown; name: string; mime: string; at: Date | string; bot: string | null; bot_name: string | null; made: boolean }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    mime_type: r.mime,
    bytes: Number(r.bytes),
    created_at: new Date(r.at).toISOString(),
    ...(r.bot ? { stick_id: r.bot } : {}),
    ...(r.bot_name ? { stick_name: r.bot_name } : {}),
    made_by_stick: r.made === true,
  }));
}
