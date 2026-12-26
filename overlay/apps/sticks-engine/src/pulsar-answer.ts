/**
 * What Pulsar's gateway said to one command, for the engine's own code: the command's answer, or
 * {status: "error", message} with Pulsar's reason in plain words when it refused. Pulsar gives a reason as `error`, and
 * as `message` beside the details of a field that is wrong. A crash (500) has no words for a person, so it stays a number.
 */
export function gatewayAnswer(res: { ok: boolean; status: number }, text: string): unknown {
  let out: unknown;
  try {
    out = JSON.parse(text);
  } catch {
    // not Pulsar's own answer: a page of the web server in front of it, say
    return res.ok ? text : { status: "error", message: `HTTP ${res.status}` };
  }
  const body = out && typeof out === "object" ? (out as { message?: unknown; error?: unknown }) : undefined;
  const said = body && "message" in body && !("status" in body) ? body.message : out;
  if (res.ok) return said;
  const reason = [said, body?.error].find((v) => typeof v === "string" && v.trim());
  return { status: "error", message: reason && res.status !== 500 ? reason : `HTTP ${res.status}` };
}
