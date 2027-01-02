// How a private chat (private-stick.ts) is told from the Sticks of a business, with nothing imported, so that any pass over
// all Sticks can leave it out.

/** The spaces of private chats, one each; the app knows them by it too (agent/dart). */
export const PRIVATE_SPACE_PREFIX = "sticks-private-";
/** bots."spawnKey" of the one Stick in such a space. */
export const PRIVATE_SPAWN_PREFIX = "sticks-private:";

export const isPrivateSpace = (spaceId: unknown): boolean => typeof spaceId === "string" && spaceId.startsWith(PRIVATE_SPACE_PREFIX);
export const isPrivateStick = (spawnKey: string | null | undefined): boolean => (spawnKey ?? "").startsWith(PRIVATE_SPAWN_PREFIX);

/** SQL: leaves the Stick of a private chat out. `spawnKey` is the column, as the query names it. */
export const notPrivateSql = (spawnKey: string): string => `NOT starts_with(COALESCE(${spawnKey}, ''), '${PRIVATE_SPAWN_PREFIX}')`;
