// What Sticks feeds the hub-token SDK (@rokct/hub-token, brief task 25): its role names and the sender it expects.
// The verification itself lives in the SDK; only these Sticks choices stay in the engine.

/**
 * Sticks roles to upstream's. Owner and Member are clear. Admin maps to upstream's organization admin
 * (the space itself has only owner and member), a proposal, not settled by the spec.
 * Guest maps to member and is marked guest: the outer router lets a guest session only read (pulsar-session.ts).
 */
export const STICKS_ROLE_MAP: Readonly<Record<string, "owner" | "admin" | "member">> = {
  "Sticks Owner": "owner",
  "Sticks Admin": "admin",
  "Sticks Member": "member",
  "Sticks Guest": "member",
};

/** The Sticks role whose sessions may only read. */
export const GUEST_ROLE = "Sticks Guest";

/** The sender kind Pulsar signs with for a tenant's engine (settled 11-15, docs/pulsar-engine-interface.md). */
export const SETTLED_SENDER_KIND = "site";

/** The expected sender for this tenant: kind "site", id the tenant's site host name (STICKS_TENANT_SITE). */
export function senderFromTenantSite(siteHost: string): { kind: string; id: string } {
  const id = siteHost.trim();
  if (!id) throw new Error("STICKS_TENANT_SITE is empty");
  return { kind: SETTLED_SENDER_KIND, id };
}
