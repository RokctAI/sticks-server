// One fixed clock for the whole engine, STICKS_TZ_OFFSET_MINUTES (UTC when unset). Only the tender round and the offers to
// clear an old project still go by it (agent queue item 1162); everything else goes by the business's own (day-limit.ts clockOf).

/** The zone offset from the environment (east positive), validated. Default 0. */
export function tzOffsetFromEnv(env: NodeJS.ProcessEnv): number {
  const offsetText = (env.STICKS_TZ_OFFSET_MINUTES ?? "0").trim();
  const offset = Number(offsetText);
  if (!/^-?\d+$/.test(offsetText) || !Number.isInteger(offset) || Math.abs(offset) > 14 * 60) {
    throw new Error(`STICKS_TZ_OFFSET_MINUTES must be a whole number of minutes within 14 hours, got ${offsetText}`);
  }
  return offset;
}
