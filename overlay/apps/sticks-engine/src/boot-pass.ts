// The memory job driver's recovery (spec 7.6 "Boot pass"; brief task 7).
//
// The engine runs its jobs in memory (WAKEUP_DRIVER=memory), so a restart loses queued jobs. This
// module rebuilds them from the database: once on every start, before serving, and again only when
// the one timer fires. Nothing polls. Every re-enqueue uses the job's replace key, so a repeat is
// harmless.
import type { JobPublisher } from "../../../packages/adapter-kit/src/index.ts";
import { routineWakeupJob, runContinueJob } from "../../../packages/adapter-kit/src/index.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";

/** Rows read per query. A pass keeps reading pages until a category has nothing more that is due, so
 *  a large backlog (say after a long outage) is all re-enqueued in the same pass: the timer only waits
 *  for later items, so a row left behind here could wait hours for the next one. */
export const BOOT_PASS_BATCH = 500;
/** setTimeout holds at most 2^31-1 ms; a later due item is reached by re-arming. */
export const MAX_TIMER_MS = 2_147_483_647;
/** If a pass fails, the one timer is re-armed this far ahead rather than dropped. */
export const RETRY_AFTER_FAILURE_MS = 30_000;

export type BootPassResult = {
  /** Runs whose lease had expired (a crash in the middle of a run). */
  leasesRecovered: number;
  /** Queued runs that are due now (no wake time, or a wake time that has passed). */
  queuedRecovered: number;
  /** Active routines whose next run is due now. */
  routinesDue: number;
  /** The nearest later item (a lease expiry, a wake time or a routine), or null when none is pending. */
  nextDueAt: Date | null;
};

/** The earliest of the given times that is set, or null. Pure; tested. */
export function earliest(times: ReadonlyArray<Date | null | undefined>): Date | null {
  let best: Date | null = null;
  for (const time of times) {
    if (time && (best === null || time.getTime() < best.getTime())) best = time;
  }
  return best;
}

/**
 * Reads every page of rows ordered by id: `page(afterId)` returns up to `batch` rows with an id above
 * `afterId` (undefined for the first page). Stops at the first short page. Pure; tested.
 */
export async function allPages<T extends { id: string }>(
  page: (afterId: string | undefined) => Promise<T[]>,
  batch: number,
): Promise<T[]> {
  const all: T[] = [];
  let afterId: string | undefined;
  for (;;) {
    const rows = await page(afterId);
    all.push(...rows);
    const last = rows[rows.length - 1];
    if (!last || rows.length < batch) return all;
    afterId = last.id;
  }
}

/** How long the one timer waits for `at`, clamped to what setTimeout accepts. Pure; tested. */
export function timerDelay(now: Date, at: Date): number {
  return Math.min(Math.max(at.getTime() - now.getTime(), 0), MAX_TIMER_MS);
}

type BootDeps = {
  prisma: PrismaClient;
  jobs: JobPublisher;
  now?: () => Date;
  /** The daily end-of-day job (end-of-day-wiring.ts). Optional: without it the scheduler holds no such time. */
  endOfDay?: { nextAt(now: Date): Date; run(endAt: Date): Promise<void> };
  /** True while the whole engine drains before an update (drain.ts): nothing is enqueued, the timer is not armed,
   *  and resume calls kick() so the held work starts. A deploy that restarts instead picks it up on the new engine. */
  held?: () => boolean;
  /** Runs one pass in the engine's system context (runAsSystem). Runs and routines are row-secured tables: a
   *  query outside any context is logged as an error and, once the engine's database login obeys row security,
   *  returns nothing, so a restart would recover no queued run, lease or routine. */
  asSystem?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Rows per query; tests set it low. Defaults to BOOT_PASS_BATCH. */
  batch?: number;
};

/**
 * One recovery pass: re-enqueue what is due now, and return the nearest later item for the timer.
 *
 * - runs in leased or running whose lease expired: a crash in the middle of a run;
 * - queued runs with no wake time, or a wake time that has passed: queued work that a restart lost;
 * - active routines whose next run has come: a routine that was due while the process was down.
 *
 * The keep-going pass and the credit settlement pass (spec 7.6 items 4 and 5) are not here yet: they
 * need the keep-going table (task 14) and the Pulsar settlement (task 12). They join this pass then.
 */
export async function bootPass(deps: BootDeps): Promise<BootPassResult> {
  const now = deps.now ? deps.now() : new Date();
  const { prisma, jobs } = deps;
  const batch = deps.batch ?? BOOT_PASS_BATCH;
  const after = (afterId: string | undefined) => (afterId ? { id: { gt: afterId } } : {});
  if (deps.held?.()) return { leasesRecovered: 0, queuedRecovered: 0, routinesDue: 0, nextDueAt: null };

  const expired = await allPages(
    (afterId) =>
      prisma.run.findMany({
        where: { status: { in: ["leased", "running"] }, leaseExpiresAt: { lte: now }, ...after(afterId) },
        select: { id: true },
        orderBy: { id: "asc" },
        take: batch,
      }),
    batch,
  );
  for (const run of expired) await jobs.enqueue(runContinueJob(run.id));

  const queued = await allPages(
    (afterId) =>
      prisma.run.findMany({
        where: { status: "queued", OR: [{ wakeAt: null }, { wakeAt: { lte: now } }], ...after(afterId) },
        select: { id: true },
        orderBy: { id: "asc" },
        take: batch,
      }),
    batch,
  );
  for (const run of queued) await jobs.enqueue(runContinueJob(run.id));

  const routines = await allPages(
    (afterId) =>
      prisma.routine.findMany({
        where: { active: true, nextRunAt: { lte: now }, ...after(afterId) },
        select: { id: true, nextRunAt: true },
        orderBy: { id: "asc" },
        take: batch,
      }),
    batch,
  );
  for (const routine of routines) {
    if (routine.nextRunAt) await jobs.enqueue(routineWakeupJob(routine.id, routine.nextRunAt));
  }

  const [nextWake, nextLease, nextRoutine] = await Promise.all([
    prisma.run.findFirst({
      where: { status: "queued", wakeAt: { gt: now } },
      orderBy: { wakeAt: "asc" },
      select: { wakeAt: true },
    }),
    prisma.run.findFirst({
      where: { status: { in: ["leased", "running"] }, leaseExpiresAt: { gt: now } },
      orderBy: { leaseExpiresAt: "asc" },
      select: { leaseExpiresAt: true },
    }),
    prisma.routine.findFirst({
      where: { active: true, nextRunAt: { gt: now } },
      orderBy: { nextRunAt: "asc" },
      select: { nextRunAt: true },
    }),
  ]);

  return {
    leasesRecovered: expired.length,
    queuedRecovered: queued.length,
    routinesDue: routines.length,
    nextDueAt: earliest([nextWake?.wakeAt, nextLease?.leaseExpiresAt, nextRoutine?.nextRunAt]),
  };
}

export type BootScheduler = {
  /** Resolves after the first pass has run and its timer is armed. */
  ready: Promise<BootPassResult>;
  /** Clears the one timer. Safe to call twice. */
  stop(): void;
  /** Runs a pass now (after a drain is lifted) and re-arms. */
  kick(): Promise<BootPassResult | undefined>;
};

/**
 * Runs the boot pass now, then holds exactly one timer for the nearest due item. When the timer
 * fires, it runs the pass again and re-arms. A failed pass re-arms after RETRY_AFTER_FAILURE_MS.
 */
export function startBootScheduler(deps: BootDeps & { onError?: (error: unknown) => void }): BootScheduler {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const clock = deps.now ?? (() => new Date());
  // The end-of-day job (brief task 18) is held in the same one timer: its next instant joins the others.
  const endOfDay = deps.endOfDay;
  let endOfDayAt: Date | null = endOfDay ? endOfDay.nextAt(clock()) : null;

  const arm = (at: Date | null) => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (stopped || !at) return;
    timer = setTimeout(() => void run(), timerDelay(clock(), at));
    timer.unref?.();
  };

  // Runs the day's end-of-day job once its instant has passed, then moves to the next instant.
  // A failure is reported and does not hold the timer: the next day still runs.
  const endOfDayIfDue = async (now: Date) => {
    if (!endOfDay || !endOfDayAt || now.getTime() < endOfDayAt.getTime()) return;
    const due = endOfDayAt;
    endOfDayAt = endOfDay.nextAt(now);
    try {
      await endOfDay.run(due);
    } catch (error) {
      deps.onError?.(error);
    }
  };

  const run = async (): Promise<BootPassResult | undefined> => {
    if (stopped) return undefined;
    try {
      const result = await (deps.asSystem ? deps.asSystem(() => bootPass(deps)) : bootPass(deps));
      await endOfDayIfDue(clock());
      arm(earliest([result.nextDueAt, endOfDayAt]));
      return result;
    } catch (error) {
      deps.onError?.(error);
      if (!stopped) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => void run(), RETRY_AFTER_FAILURE_MS);
        timer.unref?.();
      }
      return undefined;
    }
  };

  return {
    ready: run().then((result) => {
      if (!result) throw new Error("the boot pass failed; see onError");
      return result;
    }),
    kick: () => run(),
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
