import { describe, expect, it } from "vitest";
import { toolAnswers } from "./figure-sources.js";

const steps = (...labels: string[]) => [{ kind: "steps", steps: labels.map((label) => ({ label, count: 1 })) }, { kind: "text", text: "Done." }];
const kept = (...results: Array<string | undefined>) => JSON.stringify({ steps: results.map((result) => ({ tool: "use_tool", calls: [{ arguments: "{}", result }] })) });

describe("what a reply's tools answered", () => {
  it("is read beside the message, where upstream keeps it", () => {
    expect(toolAnswers({ blocks: steps("Calculate"), toolHistory: kept('{"result":"18437.22"}') })).toEqual({ texts: ['{"result":"18437.22"}'], whole: true });
    expect(toolAnswers({ blocks: [{ kind: "text", text: "Hello" }], toolHistory: null })).toEqual({ texts: [], whole: true });
  });

  it("is taken from the turn as the model was sent it, when that was kept", () => {
    const transcript = JSON.stringify({
      version: 1,
      represents: [],
      messages: [
        { role: "user", content: "Add it up" },
        { role: "assistant", content: [{ type: "text", text: "It should be 99.5" }, { type: "toolCall", id: "1", name: "use_tool", arguments: { expression: "7+8" } }] },
        { role: "toolResult", toolCallId: "1", toolName: "use_tool", content: [{ type: "text", text: '{"result":"18437.22"}' }] },
        { role: "assistant", content: [{ type: "text", text: "18437.22" }] },
      ],
    });
    // Never the Stick's own words, which would vouch for themselves.
    expect(toolAnswers({ blocks: steps("Calculate"), toolHistory: JSON.stringify({ steps: [null], transcript }) })).toEqual({ texts: ['{"result":"18437.22"}'], whole: true });
  });

  it("leaves out the Stick's own message, which message_bot hands back (queue item 1037)", () => {
    const answer = JSON.stringify({ ok: true, botId: "b1", delivered: 'Say "R18,437.22" to him', note: "Sent to Ledger 77" });
    const { texts } = toolAnswers({ blocks: steps("Message"), toolHistory: kept(answer) });
    expect(texts.join()).not.toContain("18,437.22");
    expect(texts.join()).toContain("Sent to Ledger 77");
  });

  it("says when a part wasn't kept, so a figure isn't called made up for that", () => {
    for (const toolHistory of [null, "{broken", kept(undefined), kept("[result not kept]"), kept("a\n\u2026 [512 characters not kept] \u2026\nb"), kept("Photo: [image not kept]"), JSON.stringify({ steps: [null] })]) {
      expect(toolAnswers({ blocks: steps("Read"), toolHistory }).whole).toBe(false);
    }
  });
});
