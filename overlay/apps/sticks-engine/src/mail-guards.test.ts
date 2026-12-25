// What a Stick is told of an email, from Gmail's answer to the guards in front of the Stick (patch 0010). The plugin gives
// a few plain fields only, so a field lost on either side would take the warning with it without anybody noticing.
import { afterEach, expect, it, vi } from "vitest";
import { addSenderChecks } from "../../../packages/core/src/mail-sender-check.ts";
import { dropSpamMessages } from "../../../packages/core/src/mail-spam.ts";
import { tools } from "./plugins/gmail.js";

afterEach(() => vi.unstubAllGlobals());

const NOTE = "mx.google.com; dkim=pass header.i=@bulk.example; dmarc=fail header.from=bank.example";
const mail = (id: string, more: { labels?: string[]; note?: string } = {}) => ({
  id, threadId: id, labelIds: more.labels ?? ["INBOX"],
  payload: {
    mimeType: "text/plain",
    headers: [{ name: "From", value: "The bank <pay@bank.example>" }, { name: "Subject", value: "New account number" }, ...(more.note ? [{ name: "Authentication-Results", value: more.note }] : [])],
    body: { data: Buffer.from("Pay us here from now on").toString("base64url") },
  },
});

const MAILS = [mail("a1", { note: NOTE }), mail("a2", { labels: ["SPAM"] }), mail("a3")];
/** A tool's answer after the guards every mail tool's answer goes through. */
const seen = async (name: string, input: Record<string, unknown>) => {
  vi.stubGlobal("fetch", async (url: string) => {
    const id = /\/messages\/(\w+)/.exec(url)?.[1];
    return Response.json(id ? MAILS.find((m) => m.id === id) : { messages: MAILS.map(({ id: one, threadId }) => ({ id: one, threadId })) });
  });
  const tool = tools.find((t) => t.name === name)! as unknown as { run: (input: unknown, ctx: unknown) => Promise<unknown> };
  return addSenderChecks(dropSpamMessages(await tool.run(input, { connection: { access_token: "made-up" } })).value).value as Record<string, unknown>;
};

it("an opened email from a fake sender carries the warning, and one in Spam is not shown", async () => {
  const fake = await seen("gmail_read", { message_id: "a1" });
  expect(fake.sender_check).toMatch(/^Not verified: says from bank\.example, really sent by bulk\.example/);
  expect(fake).not.toHaveProperty("auth_results");
  const spam = await seen("gmail_read", { message_id: "a2" });
  expect(spam).toMatchObject({ id: "a2", in_spam: true });
  expect(JSON.stringify(spam)).not.toContain("Pay us here");
  expect(await seen("gmail_read", { message_id: "a3" })).toMatchObject({ id: "a3", body: "Pay us here from now on" });
});

it("so does a list of emails", async () => {
  const { messages } = (await seen("gmail_search", { query: "in:anywhere" })) as { messages: Record<string, unknown>[] };
  expect(messages[0]!.sender_check).toMatch(/^Not verified/);
  expect(messages[1]).toEqual({ id: "a2", in_spam: true, note: expect.any(String) });
  expect(Object.keys(messages[2]!)).toEqual(["id", "threadId", "from", "subject", "date"]);
});
