import { describe, expect, it } from "vitest";
import { gatewayAnswer } from "./pulsar-answer.js";

// The shapes Pulsar's gateway answers in (core pulsar/http_api.py), so that a refusal reaches the person with its reason
// and not as "HTTP 417" (agent queue item 492).
const said = (status: number, body: unknown) => gatewayAnswer({ ok: status < 400, status }, typeof body === "string" ? body : JSON.stringify(body));

describe("what Pulsar's gateway said", () => {
  it("gives a command's own answer", () => {
    expect(said(200, { message: { sent: true, why: null } })).toEqual({ sent: true, why: null });
    expect(said(200, { message: null })).toBeNull();
    expect(said(200, { status: "success", message: "Saved" })).toEqual({ status: "success", message: "Saved" });
  });

  it("gives the reason of a refusal in Pulsar's words", () => {
    expect(said(417, { error: "The letter goes to the address on the customer's record. Nothing was sent." })).toEqual({
      status: "error", message: "The letter goes to the address on the customer's record. Nothing was sent.",
    });
    expect(said(417, { error: { type: "validation", field: "due_date" }, message: "Due date is wrong" })).toEqual({ status: "error", message: "Due date is wrong" });
  });

  it("gives the number when there are no words for a person", () => {
    for (const [status, body] of [[500, { error: "internal error", request_id: "r1" }], [502, "<html>Bad Gateway</html>"], [403, { error: { type: "x" } }]] as const) {
      expect(said(status, body)).toEqual({ status: "error", message: `HTTP ${status}` });
    }
  });
});
