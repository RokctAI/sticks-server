// Keeps what a Stick says on a call short and human: at most two short sentences and one question per reply,
// whatever the model wrote. Long answers on a phone lose people; several questions at once confuse them.
export const SPEECH_LIMITS = { sentences: 2, words: 40 };

export function forSpeech(text: string): string {
  const clean = text.replace(/[*_#`>]/g, "").replace(/^\s*[-•]\s*/gm, "").replace(/\s+/g, " ").trim();
  const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  const out: string[] = [];
  let words = 0;
  for (const s of sentences) {
    const w = s.split(" ").length;
    if (out.length && (out.length >= SPEECH_LIMITS.sentences || words + w > SPEECH_LIMITS.words)) break;
    out.push(s);
    words += w;
    if (s.endsWith("?")) break; // one question, then wait for the answer
  }
  return out.join(" ") || clean;
}
