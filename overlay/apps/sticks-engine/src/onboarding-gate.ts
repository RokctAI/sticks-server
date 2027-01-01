// Meetings wait for onboarding (Ray 2026-12-18: "those things we do during onboarding with onboarding stick if not in a
// tenant meetings for that tenant business can't happen"). Onboarding is where the owner answers the Plan On A Page
// questions; the hub hands those answers to the business's site (agent SDK api.plan_builder.commit_onboarding_answers,
// stored as Plan Answer rows). Board sittings and the Monday and huddle meetings read that plan, so they start only once
// the business has finished onboarding (agent SDK api.sticks.onboarding_status). The morning brief and the Friday
// report are not meetings and keep running. Sittings already open still close as usual.
//   - done: meetings run as before.
//   - waiting: no new board sitting, and the Monday meeting and huddle are paused (and come back once it is done).
//     The chief of staff asks the questions in its own chat (first-hello.ts, plan-answers.ts). Where it didn't start that
//     by itself, its chat gets one note saying so, once per business, and again only if onboarding is undone.
//   - unknown (Pulsar could not be asked, or the site does not have the command yet): no new board sitting this pass,
//     meeting routines are left as they are. The next pass asks again.
import type { Lead } from "./board-notes.js";
import { endSetup, type SetupState } from "./first-hello.js";
import { ONBOARDING_WAIT_SQL, ONBOARDING_WAIT_WORDS, ONBOARDING_WAIT_WORDS_SQL } from "./onboarding-wait-table.js";
import type { SqlQuery } from "./plugin-draft-store.js";

export type OnboardingState = "done" | "waiting" | "unknown";

/** Meetings that read the plan and wait for onboarding (rhythm.ts names). The Friday report is not one. */
export const WAITS_FOR_ONBOARDING = new Set(["Monday team meeting", "Morning huddle"]);

export const ONBOARDING_WAIT_NOTE =
  "Board meetings, the Monday team meeting and the morning huddle start once this business has finished onboarding, " +
  "because they work from the plan that onboarding sets up. If nobody has asked you those questions yet, tell me here " +
  "\"set up our business plan\" and I will ask them, then save your answers once you have read them. " +
  "The morning brief and the Friday report keep coming as usual.";

/** What the meetings do with it. Somebody's own account has no business plan: no meetings, and nobody is told of any. Pure; tested. */
export function onboardingStateOf(state: SetupState | undefined): OnboardingState {
  if (!state || state.personal) return "unknown";
  return state.done ? "done" : "waiting";
}

/**
 * Posts the waiting note into the lead's chat once per space while it waits, and forgets it once onboarding is done,
 * so the note comes again only if onboarding is undone later. Returns whether a note was posted.
 */
export async function noteOnboardingWait(
  query: SqlQuery,
  lead: Lead,
  state: OnboardingState,
  postNote: (stick: Lead, text: string) => Promise<void>,
): Promise<boolean> {
  await query(ONBOARDING_WAIT_SQL, []);
  await query(ONBOARDING_WAIT_WORDS_SQL, []);
  if (state === "done") {
    await endSetup(query, lead.spaceId);
    await query(`DELETE FROM sticks_onboarding_wait WHERE space_id = $1`, [lead.spaceId]);
    return false;
  }
  if (state !== "waiting") return false;
  const noted = (await query(`SELECT space_id FROM sticks_onboarding_wait WHERE space_id = $1 AND words >= ${ONBOARDING_WAIT_WORDS}`, [lead.spaceId])) as unknown[];
  if (noted.length) return false;
  // Posted before it is recorded, so a failed post is tried again on the next pass.
  await postNote(lead, ONBOARDING_WAIT_NOTE);
  await query(`INSERT INTO sticks_onboarding_wait (space_id, words) VALUES ($1, ${ONBOARDING_WAIT_WORDS}) ON CONFLICT (space_id) DO UPDATE SET words = EXCLUDED.words, noted_at = now()`, [lead.spaceId]);
  return true;
}
