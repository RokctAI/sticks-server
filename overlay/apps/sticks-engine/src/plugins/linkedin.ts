// Sticks side for LinkedIn: one person's own profile. Posting only: nothing here reads a feed, a comment, a message or
// another person, and nothing likes, comments or sends. The person sees every post whole and says yes to it before
// linkedin_post runs (the engine asks each time and offers no "always allow"), and can change its words on the question.
//
// LinkedIn's API Terms of Use set these limits (read 2026-12-28):
// - 3.1 (26) forbids to "automate posting": no post without that person's own yes to it, and none kept for a later time.
// - 3.1 (4): words written for a person can be changed by them before they go up.
// - 4.1 and 4.2: nothing that LinkedIn answers is kept but the key and the person's number. So no post id and no link.
type Picture = { bytes: Uint8Array; mimeType: string };
type Ctx = {
  connection: Record<string, unknown>;
  /** Hands over a picture that is already in this chat, by its id. The engine gives none that this person can't see. */
  picture?: (id: string) => Promise<Picture | null>;
};

const API = "https://api.linkedin.com/v2";
export const POST_CHARS = 3000;
export const PICTURE_BYTES = 8 * 1024 * 1024;
const PICTURES = ["image/jpeg", "image/png", "image/gif"];
/** A Stick waits a minute for a tool. The picture and the post get less together, so it never hears "not done" of a post
 *  that goes up a moment later. */
export const TIMES = { readMs: 15_000, pictureMs: 30_000, postMs: 15_000 };
const MAYBE_UP =
  "LinkedIn did not answer, so the post may be up already. Do NOT post it again. Ask the person to look at their LinkedIn profile first.";

function connected(ctx: Ctx): { token: string; person: string; until: number | null } {
  const token = String(ctx.connection.access_token ?? "");
  const person = String(ctx.connection.person_id ?? "");
  const until = Number(ctx.connection.expires_at) || null;
  if (!token || !person || (until !== null && until * 1000 <= Date.now())) {
    throw new Error("LinkedIn is not connected");
  }
  return { token, person, until };
}

/** What a refusal means, in words a Stick can pass on. LinkedIn's own text can hold ids, so only the status is said. */
function refused(status: number): Error {
  if (status === 401) return new Error("LinkedIn is not connected any more. The person has to connect it again.");
  if (status === 403) return new Error("LinkedIn does not let us do this for this profile. Nothing was posted.");
  if (status === 429) return new Error("LinkedIn allows no more posts from this profile today. Nothing was posted. Try tomorrow.");
  if (status === 422) return new Error("LinkedIn refused this post, often because the same text is up already. Nothing was posted.");
  return new Error(`LinkedIn refused this (${status}). Nothing was posted.`);
}

async function call(url: string, token: string, init: RequestInit = {}, signal = AbortSignal.timeout(TIMES.readMs)): Promise<Response> {
  return fetch(url, {
    ...init,
    redirect: "error",
    signal,
    headers: { Authorization: `Bearer ${token}`, "X-Restli-Protocol-Version": "2.0.0", ...(init.headers as Record<string, string>) },
  });
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** Puts the picture at LinkedIn and gives its id there. Nobody sees it until a post names it. */
async function upload(picture: Picture, owner: string, token: string): Promise<string> {
  const signal = AbortSignal.timeout(TIMES.pictureMs);
  const none = () => {
    throw new Error("LinkedIn did not answer for the picture. Nothing was posted.");
  };
  const res = await call(`${API}/assets?action=registerUpload`, token, json({
    registerUploadRequest: {
      recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
      owner,
      serviceRelationships: [{ relationshipType: "OWNER", identifier: "urn:li:userGeneratedContent" }],
    },
  }), signal).catch(none);
  if (!res.ok) throw refused(res.status);
  const value = ((await res.json()) as {
    value?: { asset?: string; uploadMechanism?: Record<string, { uploadUrl?: string }> };
  }).value;
  const to = value?.uploadMechanism?.["com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"]?.uploadUrl;
  // The key goes along with the picture, so only ever to LinkedIn itself.
  if (!value?.asset || !to || !/^https:\/\/([a-z0-9-]+\.)*linkedin\.com\//i.test(to)) {
    throw new Error("LinkedIn did not take the picture. Nothing was posted.");
  }
  const put = await call(to, token, {
    method: "PUT",
    headers: { "Content-Type": picture.mimeType },
    body: picture.bytes as unknown as BodyInit,
  }, signal).catch(none);
  if (!put.ok) throw refused(put.status);
  return value.asset;
}

type PostInput = { profile: string; text: string; picture?: string; visibility?: "everyone" | "connections" };

export const tools = [
  {
    name: "linkedin_profile",
    description:
      "Whose LinkedIn profile is connected: the name, the profile id that linkedin_post needs, and the day the connection ends. Read-only.",
    input_schema: { type: "object", properties: {} },
    write: false,
    run: async (_input: Record<string, never>, ctx: Ctx) => {
      const { token, person, until } = connected(ctx);
      const res = await call(`${API}/userinfo`, token);
      if (res.status === 401) throw refused(401);
      if (!res.ok) throw new Error(`LinkedIn could not be read (${res.status}).`);
      const me = (await res.json()) as { sub?: string; name?: string };
      if (me.sub !== person) throw new Error("LinkedIn is not connected any more. The person has to connect it again.");
      return {
        profile: person,
        name: String(me.name ?? "").trim(),
        connected_until: until === null ? null : new Date(until * 1000).toISOString().slice(0, 10),
      };
    },
  },
  {
    name: "linkedin_post",
    description:
      "Put one post on the person's OWN LinkedIn profile. They see the whole text and the picture and say yes first, every time; changed words are asked again. Call linkedin_profile first for the profile id. Never use it for a company page, a comment or a message, and never from a routine or for a later time: LinkedIn does not allow that, and the person can schedule a post in LinkedIn itself. They can change the words on the question. Post once; when the answer is unclear, do not post again.",
    input_schema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "The profile id from linkedin_profile." },
        text: { type: "string", description: `The whole post as it will read, at most ${POST_CHARS} characters. Plain text, no Markdown.` },
        picture: { type: "string", description: "Optional: the id of a picture already shown in this chat (JPEG, PNG or GIF)." },
        visibility: { type: "string", enum: ["everyone", "connections"], description: "Who can see it. Leave out for everyone." },
      },
      required: ["profile", "text"],
    },
    write: true,
    run: async (input: PostInput, ctx: Ctx) => {
      const { token, person } = connected(ctx);
      // The yes was for the profile named on the card. Somebody else may have been connected since.
      if (input.profile !== person) {
        throw new Error("Another LinkedIn profile is connected than the one this post was for. Nothing was posted. Call linkedin_profile and ask again.");
      }
      const text = String(input.text ?? "");
      if (!text.trim()) throw new Error("The post is empty. Nothing was posted.");
      if (text.length > POST_CHARS) {
        throw new Error(`The post has ${text.length} characters and LinkedIn takes ${POST_CHARS}. Nothing was posted. Make it shorter.`);
      }
      if (input.visibility !== undefined && input.visibility !== "everyone" && input.visibility !== "connections") {
        throw new Error("visibility is everyone or connections. Nothing was posted.");
      }
      const author = `urn:li:person:${person}`;
      let media: { status: "READY"; media: string }[] | undefined;
      if (input.picture) {
        const picture = (await ctx.picture?.(input.picture)) ?? null;
        if (!picture) throw new Error("That picture is not in this chat. Nothing was posted.");
        if (!PICTURES.includes(picture.mimeType)) throw new Error("LinkedIn takes JPEG, PNG and GIF pictures. Nothing was posted.");
        if (picture.bytes.byteLength > PICTURE_BYTES) throw new Error("The picture is larger than 8 MB. Nothing was posted.");
        media = [{ status: "READY", media: await upload(picture, author, token) }];
      }
      let res: Response;
      try {
        res = await call(`${API}/ugcPosts`, token, json({
          author,
          lifecycleState: "PUBLISHED",
          specificContent: {
            "com.linkedin.ugc.ShareContent": {
              shareCommentary: { text },
              shareMediaCategory: media ? "IMAGE" : "NONE",
              ...(media ? { media } : {}),
            },
          },
          visibility: { "com.linkedin.ugc.MemberNetworkVisibility": input.visibility === "connections" ? "CONNECTIONS" : "PUBLIC" },
        }), AbortSignal.timeout(TIMES.postMs));
      } catch {
        throw new Error(MAYBE_UP);
      }
      if (res.status >= 500) throw new Error(MAYBE_UP);
      if (!res.ok) throw refused(res.status);
      return { posted: true, note: "It is on their LinkedIn profile now, as they saw it on the question, with any words they changed there." };
    },
  },
];
