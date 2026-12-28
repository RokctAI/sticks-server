// A picture that is already in a chat, for a plugin that posts one (LinkedIn, Ray 2026-12-28). Built by Claude Duet.
//
// Only a picture that stands in this very chat: the person saw it there, or sent it. So a Stick can't post a file by
// guessing its number, not one of another person, another chat or another business. A stored picture never changes; a
// new version gets a number of its own, so what the yes was for is what goes out.
import type { ArtifactStore } from "../../../packages/adapter-kit/src/interfaces.ts";
import { detectImageMimeType } from "../../../packages/adapters/src/media/image-mime-type.ts";
import { contentEncryptionOf } from "../../../packages/db/src/encryption/content-encryption.ts";
import type { PrismaClient } from "../../../packages/db/src/index.ts";

/** How far back in a chat a picture is looked for. */
const MESSAGES = 200;
/** Nothing larger is read into memory. */
export const MAX_PICTURE_BYTES = 10 * 1024 * 1024;

export type ChatPicture = { id: string; name: string; mimeType: string };
export type PictureDeps = { prisma: PrismaClient; artifacts: ArtifactStore; asSystem: <T>(fn: () => Promise<T>) => Promise<T> };
/** `threads`: the Stick's chat, and for a helper the chat of the Stick that sent it. */
export type PictureAt = { stick: string; threads: readonly string[]; id: unknown };

/** Whether one message shows this picture. Pure; tested. */
export function shows(blocks: unknown, id: string): boolean {
  return (Array.isArray(blocks) ? blocks : []).some((b) => (b?.kind === "image" || b?.kind === "file") && b.artifactId === id);
}

async function rowOf(deps: PictureDeps, at: PictureAt) {
  const id = typeof at.id === "string" ? at.id.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return undefined;
  const threads = await deps.prisma.thread.findMany({ where: { id: { in: [...at.threads] }, OR: [{ botId: at.stick }, { helperBotId: at.stick }, { memberBotId: at.stick }] }, select: { id: true, spaceId: true } });
  if (!threads.length) return undefined;
  const row = await deps.prisma.artifact.findFirst({
    where: { id, spaceId: { in: threads.map((t) => t.spaceId) }, mimeType: { startsWith: "image/" } },
    select: { id: true, name: true, mimeType: true, size: true, storageKey: true, spaceId: true, userId: true },
  });
  if (!row) return undefined;
  await contentEncryptionOf(deps.prisma)?.ring.all(row.spaceId);
  for (const thread of threads.filter((t) => t.spaceId === row.spaceId)) {
    const said = await deps.prisma.message.findMany({ where: { threadId: thread.id }, orderBy: { seq: "desc" }, take: MESSAGES, select: { blocks: true } });
    if (said.some((m) => shows(m.blocks, id))) return row;
  }
  return undefined;
}

/** The picture's name, when it stands in this chat. */
export const pictureInChat = (deps: PictureDeps, at: PictureAt): Promise<ChatPicture | undefined> =>
  deps.asSystem(async () => {
    const row = await rowOf(deps, at);
    return row && { id: row.id, name: row.name, mimeType: row.mimeType };
  });

/** Its bytes, with the kind they really are. Null when it isn't in this chat, is too large or is no picture. */
export const readChatPicture = (deps: PictureDeps, at: PictureAt): Promise<{ bytes: Uint8Array; mimeType: string } | null> =>
  deps.asSystem(async () => {
    const row = await rowOf(deps, at);
    if (!row || row.size > MAX_PICTURE_BYTES) return null;
    const bytes = await deps.artifacts.get(row.storageKey, {
      spaceId: row.spaceId, userId: row.userId, operationId: `picture:${row.id}`, traceId: `picture:${row.id}`, signal: AbortSignal.timeout(30_000),
    });
    const mimeType = detectImageMimeType(bytes);
    return mimeType ? { bytes, mimeType } : null;
  });
