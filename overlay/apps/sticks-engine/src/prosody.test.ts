import { describe, expect, it } from "vitest";
import { runCall, type CallMedia, type Heard } from "./call-loop.js";
import { lineForModel, measure, ToneTracker, type UtteranceAudio } from "./prosody.js";
import { forSpeech } from "./speech-style.js";

const RATE = 8000;
/** A voiced tone (fundamental plus two harmonics) with a gap of silence in the middle. */
function voice(hz: number, amp: number, sec: number, gapSec = 0): UtteranceAudio {
  const n = Math.floor(sec * RATE);
  const g0 = Math.floor((n - gapSec * RATE) / 2);
  const g1 = g0 + Math.floor(gapSec * RATE);
  const s = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    if (i >= g0 && i < g1) continue;
    const t = i / RATE;
    s[i] = amp * (Math.sin(2 * Math.PI * hz * t) + 0.5 * Math.sin(4 * Math.PI * hz * t) + 0.25 * Math.sin(6 * Math.PI * hz * t));
  }
  return { samples: s, sampleRate: RATE };
}

describe("prosody", () => {
  it("measures pitch, loudness, rate and pauses", () => {
    const p = measure(voice(150, 4000, 2, 0.5), "one two three four five six");
    expect(p.pitchHz).toBeGreaterThan(140);
    expect(p.pitchHz).toBeLessThan(160);
    expect(p.voicedSec).toBeCloseTo(1.5, 0);
    expect(p.wordsPerSec).toBeCloseTo(4, 0);
    expect(p.pauseRatio).toBeGreaterThan(0.2);
  });

  it("tags only changes against this caller's own baseline", () => {
    const t = new ToneTracker();
    expect(t.observe(voice(120, 3000, 2.5), "hi I am calling about my order")).toBeUndefined();
    expect(t.observe(voice(122, 3000, 2.5), "it was meant to come on Monday ok")).toBeUndefined();
    expect(t.baseline?.pitchHz).toBeGreaterThan(110);
    // Same voice: no tag.
    expect(t.observe(voice(121, 3100, 2), "can you check it for me")).toBeUndefined();
    // Higher, louder, faster: tagged.
    const tag = t.observe(voice(155, 9000, 1), "fine just refund me then now please");
    expect(tag).toMatch(/pitch \+2\d% vs this caller's normal/);
    expect(tag).toMatch(/louder \+\d+ dB/);
    expect(tag).toMatch(/faster/);
  });

  it("a deep voice and a high voice each set their own normal", () => {
    const low = new ToneTracker();
    const high = new ToneTracker();
    low.observe(voice(100, 3000, 4.5), "a b c d e f g h i j k l m n o p q r");
    high.observe(voice(220, 3000, 4.5), "a b c d e f g h i j k l m n o p q r");
    expect(high.observe(voice(220, 3000, 2), "a b c d e f g h")).toBeUndefined();
    expect(low.observe(voice(220, 3000, 2), "a b c d e f g h")).toMatch(/pitch \+\d+%/);
  });

  it("shows the tag to the model after the words", () => {
    expect(lineForModel({ who: "caller", text: "fine", tone: "pitch +25% vs this caller's normal" })).toBe("caller: fine [tone: pitch +25% vs this caller's normal]");
    expect(lineForModel({ who: "caller", text: "fine" })).toBe("caller: fine");
  });
});

describe("speech style", () => {
  it("keeps replies short, with one question", () => {
    expect(forSpeech("Sure. I can help. Your order shipped Monday. It arrives Friday.")).toBe("Sure. I can help.");
    expect(forSpeech("What is your order number? And your email?")).toBe("What is your order number?");
    expect(forSpeech("- **Booked** for Tuesday.")).toBe("Booked for Tuesday.");
  });
});

describe("call loop with tone and fillers", () => {
  it("tags caller lines from audio and fills slow turns", async () => {
    const heard: Array<Heard | "hangup"> = [
      { text: "hi I am calling about my order", audio: voice(120, 3000, 2.5) },
      { text: "it was meant to come on Monday ok", audio: voice(120, 3000, 2.5) },
      { text: "fine just refund me then now please", audio: voice(156, 9000, 1) },
      "hangup",
    ];
    const said: string[] = [];
    const m: CallMedia = { listen: async () => heard.shift() ?? "hangup", say: async (t) => void said.push(t), hangup: async () => undefined };
    const seen: string[] = [];
    let slow = true;
    const r = await runCall({
      media: m, stick: { id: "s1", name: "Thandi", role: "care", company: "South River" }, objective: "help", isCompany: false, callSticks: ["s1"], fillerMs: 10,
      turn: async (i) => {
        seen.push(lineForModel(i.transcript[i.transcript.length - 1]!));
        if (slow) { slow = false; await new Promise((res) => setTimeout(res, 40)); }
        return { kind: "say", text: "I hear you. Let me sort that out. It will take a day or two to process." };
      },
    });
    expect(r.outcome).toBe("hangup");
    expect(said[1]).toBe("One moment, let me check that.");
    expect(said[2]).toBe("I hear you. Let me sort that out.");
    expect(seen[2]).toMatch(/^caller: fine just refund me then now please \[tone: pitch \+\d+%/);
    expect(seen[0]).not.toContain("[tone");
  });
});
