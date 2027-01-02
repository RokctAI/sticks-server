// The engine's front door (brief task 9 session layer). It sits in front of upstream's app:
// - POST /internal/pulsar/sign-in turns a verified Pulsar token into a session;
// - every other upstream sign-in route (password, emailed code, passkey, SSO, sign-up) answers 404;
// - a guest session may only read;
// - so may a sign-in on a computer that a Stick uses, apart from talking to its Sticks (held-sign-ins.ts);
// - a pupil signed in to a live lesson may only write to its host and read their own chat with it (lesson-host.ts).
import { NO_STICK_ASSIGNED, hasAssignedStick, signInAllowed } from "./assigned-people.js";
import { envelopeFromAuthorization, HubTokenError, NonceCache, publicKeyFromRawBase64, verifyHubToken } from "@rokct/hub-token";
import { GUEST_ROLE, STICKS_ROLE_MAP } from "./sticks-roles.js";
import type { SqlQuery } from "./plugin-draft-store.js";
import { privateSpaceOpen } from "./private-stick.js";
import { isPrivateSpace } from "./private-stick-key.js";
import { DELETE_USER_PATH, guestMayDo, isClosedAuthPath, isHubAdminSession, isGuestSession, openPulsarSession, sessionTokenFrom, sessionTokensFrom } from "./pulsar-session.js";
import type { FetchApp, NodeEnv } from "./serve.js";
import { countStream } from "./activity.js";
import { bearerIs, revokeSessions, SessionRevokeError, type RevokeTarget } from "./session-revoke.js";
import { noteAccessor, sessionFingerprint } from "./access-log.js";
import { sessionIdentity } from "./drain.js";
import { heldAnswer, noteSignIn, signInOf } from "./held-sign-ins.js";
import { isLessonStudent, lessonStudentMayCall } from "./lesson-host.js";
import { engineUserId, knownTenant, ownsPlatform } from "./tenants.js";
import { notePlatformCaller, platformSiteIn } from "./platform-callers.js";
import { ensureLeadStick } from "./hub-lead-stick.js";
import { ensureNewBusinessTeam, isPlatformOwner } from "./new-business-chief.js";
import { ensureReliabilityEngineer } from "./reliability-engineer-stick.js";
import { ensureHubTeamSpace, ensureSeniorChiefOfStaff, hubTeamSpaceOn } from "./hub-team.js";

import { drainFlag, drainingOrgs, refusedWhileDraining, sessionOrg } from "./drain.js";

export const SIGN_IN_PATH = "/internal/pulsar/sign-in";
const SEND_PATH = "/rpc/threads/send";
export const REVOKE_SESSIONS_PATH = "/internal/sessions/revoke";

export type FrontDeps = {
  query: SqlQuery;
  authSecret: string;
  /** Read per request so a rotated key needs no restart; undefined when not provisioned. */
  publicKey: () => ReturnType<typeof publicKeyFromRawBase64> | undefined;
  sender: { kind: string; id: string };
  tenant: string;
  nonces?: NonceCache;
  now?: () => Date;
  /** The engine secret, read per request; only it may revoke sessions (session-revoke.ts). */
  engineSecret?: () => string | undefined;
  /** Read for switches such as STICKS_HUB_TEAM_SPACE; process.env when not given. */
  env?: NodeJS.ProcessEnv;
  /** Reads what a pupil of a live lesson just wrote to its host (lesson-help.ts). */
  pupilSaid?: (userId: string, text: string) => Promise<void>;
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function pulsarFront(inner: FetchApp, deps: FrontDeps): FetchApp {
  const nonces = deps.nonces ?? new NonceCache();
  const now = deps.now ?? (() => new Date());
  return {
    fetch: async (request: Request, env: NodeEnv) => {
      const url = new URL(request.url);
      if (url.pathname === SIGN_IN_PATH) {
        if (request.method !== "POST") return json(405, { error: "method not allowed" });
        const at = now();
        let verified;
        let registered: ReturnType<typeof knownTenant>;
        let platformSite: string | undefined;
        let signIn: ReturnType<typeof signInOf>;
        try {
          const envelope = envelopeFromAuthorization(request.headers.get("authorization") ?? undefined);
          // Many tenants (tenants.ts): the signing site names the tenant; its own key must verify the token.
          const site = (envelope as { sender?: { id?: unknown } })?.sender?.id;
          registered = typeof site === "string" ? knownTenant(site) : undefined;
          const key = registered ? publicKeyFromRawBase64(registered.publicKey) : deps.publicKey();
          if (!key) return json(401, { error: "unauthorized" });
          const checked = verifyHubToken(envelope, {
            publicKey: key,
            expectedSender: registered ? { kind: deps.sender.kind, id: registered.site } : deps.sender,
            tenant: registered ? registered.tenant : deps.tenant,
            nowSeconds: Math.floor(at.getTime() / 1000),
            nonces,
            roleMap: STICKS_ROLE_MAP,
          });
          verified = { user: checked.user, role: checked.role, tenant: checked.tenant, guest: checked.tokenRole === GUEST_ROLE };
          platformSite = platformSiteIn(envelope); // signed with the rest of the body, checked above
          signIn = signInOf(envelope);
        } catch (error) {
          if (error instanceof HubTokenError) return json(401, { error: error.code });
          return json(401, { error: "malformed" });
        }
        // User ids inside the engine carry the tenant ("acme/Administrator"), so a Pulsar user name with a slash could
        // land on another tenant's user id. Refused for every tenant.
        if (verified.user.includes("/")) return json(401, { error: "unauthorized" });
        noteAccessor({ user: registered ? engineUserId(registered, verified.user) : verified.user, org: registered?.orgId ?? verified.tenant });
        if (registered && drainingOrgs.has(registered.orgId)) return json(503, { error: "moving", retry: true });
        // Only the owner, admins and people with an assigned Stick sign in (Ray 2026-12-06; assigned-people.ts).
        if (!signInAllowed(verified.role, verified.role === "owner" || verified.role === "admin" ? false : await hasAssignedStick(deps.query, verified.user, registered?.spaceId))) {
          return json(403, { error: NO_STICK_ASSIGNED });
        }
        const session = await openPulsarSession(
          deps.query, verified, deps.authSecret, at,
          registered
            ? { orgId: registered.orgId, spaceId: registered.spaceId, userId: engineUserId(registered, verified.user), userPrefix: registered.userPrefix, platform: registered.platform }
            : undefined,
        );
        await noteSignIn(deps.query, session.sessionId, signIn);
        // Where this person's own Pulsar calls go from now on (platform-callers.ts).
        if (registered) await notePlatformCaller(deps.query, session.userId, platformSite);
        // A new business has no chief of staff yet (new-business-chief.ts): its owner's first sign-in makes it, and so does
        // that of the platform's own administrator in a business of theirs. The sign-in goes on when it can't be made.
        if (registered && !registered.platform && (verified.role === "owner" || (platformSite && isPlatformOwner(verified.user, deps.env)))) {
          await ensureNewBusinessTeam(deps.query, registered, session.userId, at).catch((error) =>
            console.error(JSON.stringify({ level: "error", event: "new_business_chief_failed", tenant: registered.tenant, error: String(error) })),
          );
        }
        // The platform's own business (the hub, Sticks Platforms) never signs up, so it gets no onboarding Stick: the
        // platform owner's first sign-in makes its lead Stick. Only theirs: another owner of that business belongs in it,
        // not in the hub's team (agent queue item 385).
        if (registered && verified.role === "owner" && ownsPlatform(registered, session.userId)) {
          const owner = session.userId;
          await ensureLeadStick(deps.query, registered.spaceId, owner, at);
          // The hub team's own space and its senior chief of staff (hub-team.ts), once switched on; the reliability
          // engineer below then lives there too (Ray 2026-12-18).
          if (hubTeamSpaceOn(deps.env)) {
            const hubSpace = await ensureHubTeamSpace(deps.query, registered.orgId, owner, at);
            await ensureSeniorChiefOfStaff(deps.query, hubSpace, owner, at);
          }
          // Also gives a reliability engineer still named after its role a person's name (Ray 2026-12-13), not only when errors wake it.
          await ensureReliabilityEngineer(deps.query, at);
        }
        return json(200, { token: session.bearer, expiresAt: session.expiresAt.toISOString() });
      }
      // Breach containment: end one user's sessions, or one session (session-revoke.ts). Engine secret only.
      if (url.pathname === REVOKE_SESSIONS_PATH && request.method === "POST") {
        if (!bearerIs(request.headers.get("authorization") ?? undefined, deps.engineSecret?.())) return json(401, { error: "unauthorized" });
        const body = (await request.json().catch(() => ({}))) as RevokeTarget;
        try {
          return json(200, { revoked: await revokeSessions(deps.query, body) });
        } catch (error) {
          if (error instanceof SessionRevokeError) return json(error.status, { error: error.message });
          throw error;
        }
      }
      // The hub admin's account is never deleted (Ray 2026-12-12), whatever the delete route's state below.
      if (url.pathname === DELETE_USER_PATH) {
        for (const raw of sessionTokensFrom(request.headers)) {
          if (await isHubAdminSession(deps.query, raw)) return json(403, { error: "hub_admin_cannot_delete" });
        }
      }
      if (isClosedAuthPath(url.pathname)) return json(404, { error: "not found" });
      // Who is asking goes on this request's access-log line (access-log.ts).
      const presented = sessionTokenFrom(request.headers);
      const who: { user?: string; org?: string } = presented ? await sessionIdentity(deps.query, presented).catch(() => ({})) : {};
      if (presented) noteAccessor({ session: sessionFingerprint(presented), ...who });
      // During a docker move nothing new starts; the app retries after resume (drain.ts).
      if (refusedWhileDraining(drainFlag.draining, request.method, url.pathname)) return json(503, { error: "moving", retry: true });
      // One tenant being moved (drain {site}): only its own writes are refused; other tenants keep working.
      if (drainingOrgs.size > 0 && refusedWhileDraining(true, request.method, url.pathname)) {
        const raw = sessionTokenFrom(request.headers);
        const org = raw ? await sessionOrg(deps.query, raw) : undefined;
        if (org && drainingOrgs.has(org)) return json(503, { error: "moving", retry: true });
      }
      // Every session the request presents is checked: the bearer and the cookie may disagree, and the upstream
      // may read either one, so a guest's cookie does not get writes by also sending another bearer.
      if (!guestMayDo(request.method)) {
        for (const raw of sessionTokensFrom(request.headers)) {
          if (await isGuestSession(deps.query, raw, now())) return json(403, { error: "guests may only read" });
        }
      }
      const held = await heldAnswer(deps.query, request);
      if (held) return held;
      if (!lessonStudentMayCall(url.pathname)) {
        for (const raw of sessionTokensFrom(request.headers)) {
          const user = raw === presented && who.user ? who.user : (await sessionIdentity(deps.query, raw)).user;
          if (isLessonStudent(user)) return json(403, { error: "only the lesson's chat is open to you" });
        }
      }
      // A private chat that is over is closed before its space is gone (private-stick.ts). Upstream would take a request to a
      // space that isn't there for somebody who isn't signed in, and the app would sign its person out.
      const at = request.headers.get("x-rakazo-space-id")?.trim();
      if (isPrivateSpace(at) && !(await privateSpaceOpen(deps.query, at!))) {
        const gone = { code: "NOT_FOUND", status: 404, message: "This private chat is over" };
        return json(404, url.pathname.startsWith("/rpc/") ? { json: { defined: false, ...gone } } : { error: gone.message });
      }
      if (deps.pupilSaid && url.pathname === SEND_PATH && isLessonStudent(who.user)) {
        const sent = request.clone().json().catch(() => undefined) as Promise<{ json?: { text?: unknown } } | undefined>;
        const answer = await inner.fetch(request, env);
        const text = (await sent)?.json?.text;
        // Beside the answer, never before it: the pupil's chat doesn't wait for an email.
        if (answer.ok && typeof text === "string") void deps.pupilSaid(who.user!, text);
        return countStream(answer, undefined, who.user);
      }
      return countStream(await inner.fetch(request, env), undefined, who.user);
    },
  };
}
