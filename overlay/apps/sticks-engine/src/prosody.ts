// Tone sensing for Stick calls, with no extra model. For each finished utterance we measure the caller's
// pitch, loudness, speaking rate and pauses from the raw audio. The first seconds of the call set this
// caller's own baseline (everyone's normal voice differs), and each later sentence is tagged with how far it
// moves from that baseline, e.g. "[tone: pitch +25%, louder +6 dB, faster +30%]". The text model reads the
// words plus the tag and judges mood itself: "fine" said much higher and louder than how the caller started
// reads as angry. Pure TypeScript, no native dependency; works on 16-bit PCM at any sample rate (8 kHz on SIP).

export type UtteranceAudio = { samples: Int16Array; sampleRate: number };

export type Prosody = {
  /** Median pitch of voiced frames in Hz, or null when nothing was voiced. */
  pitchHz: number | null;
  /** Loudness of voiced frames in dBFS. */
  loudnessDb: number;
  /** Words per second of speaking time (pauses excluded). */
  wordsPerSec: number;
  /** Share of the utterance that is silence between words, 0..1. */
  pauseRatio: number;
  /** Seconds of voiced speech. */
  voicedSec: number;
};

const FRAME_SEC = 0.03;
const MIN_HZ = 70;
const MAX_HZ = 400;
const SILENCE_DB = -45;

function frameDb(s: Int16Array, from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += (s[i]! / 32768) ** 2;
  return 10 * Math.log10(sum / Math.max(1, to - from) + 1e-12);
}

/** Pitch of one frame by normalised autocorrelation; null when the frame is not clearly voiced. */
function framePitch(s: Int16Array, from: number, to: number, rate: number): number | null {
  const minLag = Math.floor(rate / MAX_HZ);
  const maxLag = Math.min(Math.ceil(rate / MIN_HZ), to - from - 1);
  const rs: number[] = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let num = 0;
    let a = 0;
    let b = 0;
    for (let i = from; i + lag < to; i++) {
      num += s[i]! * s[i + lag]!;
      a += s[i]! * s[i]!;
      b += s[i + lag]! * s[i + lag]!;
    }
    rs.push(num / Math.sqrt(a * b + 1e-9));
  }
  const best = Math.max(0, ...rs);
  // The shortest lag that is nearly as good as the best one: avoids reading a multiple of the period
  // (an octave too low).
  let bestLag = 0;
  for (let k = 0; k < rs.length; k++) {
    const peak = (k === 0 || rs[k]! >= rs[k - 1]!) && (k === rs.length - 1 || rs[k]! >= rs[k + 1]!);
    if (peak && rs[k]! >= 0.9 * best) { bestLag = minLag + k; break; }
  }
  return best > 0.6 && bestLag ? rate / bestLag : null;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)]! : NaN;
};

export function measure(audio: UtteranceAudio, text: string): Prosody {
  const { samples: s, sampleRate: rate } = audio;
  const n = Math.max(1, Math.floor(rate * FRAME_SEC));
  const pitches: number[] = [];
  const louds: number[] = [];
  let voicedFrames = 0;
  let silentFrames = 0;
  let first = -1;
  let last = -1;
  const frames = Math.floor(s.length / n);
  const dbs: number[] = [];
  for (let f = 0; f < frames; f++) dbs.push(frameDb(s, f * n, (f + 1) * n));
  for (let f = 0; f < frames; f++) if (dbs[f]! > SILENCE_DB) { if (first < 0) first = f; last = f; }
  for (let f = Math.max(0, first); f <= last; f++) {
    if (dbs[f]! <= SILENCE_DB) { silentFrames++; continue; }
    voicedFrames++;
    louds.push(dbs[f]!);
    const p = framePitch(s, f * n, (f + 1) * n, rate);
    if (p) pitches.push(p);
  }
  const voicedSec = voicedFrames * FRAME_SEC;
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  return {
    pitchHz: pitches.length >= 3 ? median(pitches) : null,
    loudnessDb: louds.length ? 10 * Math.log10(louds.reduce((a, d) => a + 10 ** (d / 10), 0) / louds.length) : -100,
    wordsPerSec: voicedSec > 0 ? words / voicedSec : 0,
    pauseRatio: voicedFrames + silentFrames ? silentFrames / (voicedFrames + silentFrames) : 0,
    voicedSec,
  };
}

/** Thresholds below which a change is normal variation and gets no tag. */
export const TONE_THRESHOLDS = { pitchPct: 15, loudDb: 4, ratePct: 25, pauseDrop: 0.15 };
/** Seconds of voiced speech that make up the caller's baseline. */
export const BASELINE_SEC = 4;

/** One per call: builds the caller's baseline from their first speech, then tags later sentences. */
export class ToneTracker {
  private base: Prosody[] = [];
  private baseSec = 0;
  private ready: Prosody | null = null;

  /** Returns a tag such as "pitch +25% above this caller's normal, louder +6 dB", or undefined. */
  observe(audio: UtteranceAudio, text: string): string | undefined {
    const p = measure(audio, text);
    if (p.voicedSec < 0.3) return undefined;
    if (!this.ready) {
      this.base.push(p);
      this.baseSec += p.voicedSec;
      if (this.baseSec >= BASELINE_SEC) this.ready = this.average();
      return undefined;
    }
    return describe(p, this.ready);
  }

  get baseline(): Prosody | null {
    return this.ready;
  }

  private average(): Prosody {
    const w = (f: (p: Prosody) => number) => this.base.reduce((a, p) => a + f(p) * p.voicedSec, 0) / this.baseSec;
    const pitched = this.base.filter((p) => p.pitchHz);
    return {
      pitchHz: pitched.length ? median(pitched.map((p) => p.pitchHz!)) : null,
      loudnessDb: w((p) => p.loudnessDb),
      wordsPerSec: w((p) => p.wordsPerSec),
      pauseRatio: w((p) => p.pauseRatio),
      voicedSec: this.baseSec,
    };
  }
}

const signed = (x: number) => `${x >= 0 ? "+" : ""}${Math.round(x)}`;

export function describe(p: Prosody, b: Prosody): string | undefined {
  const parts: string[] = [];
  if (p.pitchHz && b.pitchHz) {
    const pct = ((p.pitchHz - b.pitchHz) / b.pitchHz) * 100;
    if (Math.abs(pct) >= TONE_THRESHOLDS.pitchPct) parts.push(`pitch ${signed(pct)}% vs this caller's normal`);
  }
  const db = p.loudnessDb - b.loudnessDb;
  if (Math.abs(db) >= TONE_THRESHOLDS.loudDb) parts.push(`${db > 0 ? "louder" : "quieter"} ${signed(db)} dB`);
  if (b.wordsPerSec > 0 && p.wordsPerSec > 0) {
    const pct = ((p.wordsPerSec - b.wordsPerSec) / b.wordsPerSec) * 100;
    if (Math.abs(pct) >= TONE_THRESHOLDS.ratePct) parts.push(`${pct > 0 ? "faster" : "slower"} ${signed(pct)}%`);
  }
  if (b.pauseRatio - p.pauseRatio >= TONE_THRESHOLDS.pauseDrop) parts.push("fewer pauses");
  return parts.length ? parts.join(", ") : undefined;
}

/** How a transcript line reads to the model: words, then the tone tag when there is one. */
export function lineForModel(line: { who: string; text: string; tone?: string }): string {
  return `${line.who}: ${line.text}${line.tone ? ` [tone: ${line.tone}]` : ""}`;
}

/** Added to a call Stick's instructions so it reads the tags and speaks like a person on the phone. */
export const VOICE_CALL_GUIDE = [
  "You are on a phone call. Speak like a person on the phone:",
  "- Keep each reply to one or two short sentences. No lists, no long explanations.",
  "- Ask one question at a time, then wait.",
  "- Caller lines may end with [tone: ...], measured against how this caller sounded at the start of the call.",
  "  Judge their mood from the words and the tone together: a jump in pitch or loudness on words like \"fine\"",
  "  or \"refund\" usually means they are upset. One tag alone can also mean excitement, so let the words decide.",
  "- If they seem upset, slow down, acknowledge it briefly, and be more careful before agreeing to refunds or",
  "  cancellations than to simple bookings. Offer a person if they stay upset.",
  "- Never mention the tags or that you measure their voice.",
].join("\n");
