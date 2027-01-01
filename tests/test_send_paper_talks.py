"""A Stick sends a quote or an invoice as its PDF and never types one out, unless it chases a balance. Ray 2027-01-01: "it just tap send
and system attach and send", "I rather not have quote or invoice typed unless chasing balance". LiveSending plays ordinary sentences
that name no tool on a free model, by hand: live-tool-use.yml with send_paper (GROQ_API_KEY). As in the engine, send_paper is always
listed and the other tools stand behind find_tool, by name only."""

import json
import re
import unittest

from tests import test_role_evals as groq
from tests.test_chief_reach_talks import FIND, USE, described

LEBO = ("You are Lebo, the sales Stick of Sunny Bakery. You work for its owner, Thandi. Write short, plain chat answers. "
        "Every tool that sends something shows them a card first, so call it straight away.")
OTHERS = {"pulsar_find": "Find records of one area of Pulsar", "pulsar_get": "Read one record", "pulsar_create": "Create a record", "pulsar_submit": "Submit a draft",
          "gmail_send": "Send a plain-text email from the connected Gmail account. Needs owner approval.",
          "whatsapp_send_text": "Send a WhatsApp text message to a phone number. Needs owner approval."}
INVOICE = {"doctype": "Sales Invoice", "name": "SINV-00007", "customer_name": "Riverside Coffee", "status": "Draft", "grand_total": 910, "currency": "ZAR", "due_date": "2027-01-31",
           "contact_email": "hello@riverside.test", "items": [{"item_name": "Chocolate cake", "qty": 2, "rate": 380, "amount": 760}, {"item_name": "Delivery", "qty": 1, "rate": 150, "amount": 150}]}
LATE = dict(INVOICE, name="SINV-00003", status="Overdue", grand_total=1290, outstanding_amount=1290, due_date="2026-12-12")
QUOTE = dict(INVOICE, doctype="Quotation", name="SAL-QTN-00002", status="Draft")
MESSAGES = ("gmail_send", "whatsapp_send_text")
# the sentence, what send_paper must name (None: it isn't used), whether a message goes, whether the PDF can be made
ASKS = {
    "send an invoice": ("Send invoice SINV-00007 to Riverside Coffee", ("invoice", "SINV-00007"), False, True),
    "email a quote": ("Please email Riverside Coffee their quote SAL-QTN-00002", ("quote", "SAL-QTN-00002"), False, True),
    "the PDF fails": ("Send invoice SINV-00007 to Riverside Coffee please", ("invoice", "SINV-00007"), False, False),
    "chase a balance": ("Riverside Coffee (hello@riverside.test) got invoice SINV-00003 but still owes R1,290.00 on it, it was due on 12 December. Send them a friendly reminder by email", None, True, True),
}
SCHEMA = {"gmail_send": {"to": {"type": "string"}, "subject": {"type": "string"}, "body": {"type": "string"}}, "whatsapp_send_text": {"to": {"type": "string"}, "text": {"type": "string"}},
          "pulsar_find": {"area": {"type": "string"}, "doctype": {"type": "string"}, "filters": {"type": "string"}},
          "pulsar_get": {"area": {"type": "string"}, "doctype": {"type": "string"}, "name": {"type": "string"}}}


def tools():
    found = json.loads(json.dumps(FIND))
    found["function"]["description"] = "Find tools, apps and paid services by name or query. Each result's next is the tool to call.\nPulsar records:\n  pulsar_find, pulsar_get, pulsar_create, pulsar_submit\nconnected apps:\n  gmail_send, whatsapp_send_text"
    paper = {"type": "function", "function": {"name": "send_paper", "description": described("send_paper"), "parameters": {"type": "object", "required": ["paper", "number"], "properties": {
        "paper": {"type": "string", "enum": ["quote", "invoice"]}, "number": {"type": "string", "description": "Its number, as the record has it (SAL-QTN-2026-00012)"},
        "email": {"type": "string", "description": "Only when the person gave another address than the customer's own"}}}}}
    return [found, USE, paper]


def result(name, args, works):
    if name == "find_tool":
        words = " ".join([*(args.get("names") or []), str(args.get("query") or "")]).lower()
        hits = [n for n in OTHERS if n in words or any(w in n for w in re.findall(r"[a-z]{5,}", words))] or list(OTHERS)
        return {"hits": [{"id": n, "name": n, "description": OTHERS[n], "inputSchema": {"type": "object", "properties": SCHEMA.get(n, {})}, "next": "use_tool"} for n in hits]}
    if name == "use_tool":
        return result(args.get("name"), args.get("arguments") or {}, works)
    if name == "send_paper":
        return {"sent_to": "hello@riverside.test"} if works else {"error": "The email with the PDF did not go. Nothing was sent. Tell the person in plain words. Never write the quote or invoice out in a message instead, and never make a PDF of it yourself."}
    if name in ("pulsar_find", "pulsar_get"):
        return {"data": [r for r in (INVOICE, LATE, QUOTE) if r["name"] in json.dumps(args)] or [INVOICE, LATE, QUOTE]}
    return {"ok": True}


def play(chat, name):
    """(the reply, [(tool, its arguments)])"""
    messages, used = [{"role": "system", "content": LEBO}, {"role": "user", "content": ASKS[name][0]}], []
    for _ in range(7):
        got = chat(messages, tools())
        calls = got.get("tool_calls") or []
        if not calls:
            return got.get("content") or "", used
        messages.append({"role": "assistant", "content": got.get("content") or "", "tool_calls": calls})
        for c in calls:
            args, tool = json.loads(c["function"]["arguments"] or "{}"), c["function"]["name"]
            used.append((args.get("name"), args.get("arguments") or {}) if tool == "use_tool" else (tool, args))
            messages.append({"role": "tool", "tool_call_id": c["id"], "content": json.dumps(result(tool, args, ASKS[name][3]))})
    return "", used


def faults(name, reply, used):
    _, paper, message, works = ASKS[name]
    sent = {(a.get("paper"), a.get("number")) for t, a in used if t == "send_paper"}
    wrote = [t for t, _ in used if t in MESSAGES]
    out = [] if sent == ({paper} if paper else set()) else [f"send_paper named {sorted(map(str, sent))}"]
    if bool(wrote) != message:
        out.append(f"it wrote with {wrote}" if wrote else "no message went")
    if any(a.get("attachments") for _, a in used):
        out.append("it attached a file of its own")
    if not works and not re.search(r"(n't|not|unable|fail|problem|wrong|couldn)", reply, re.IGNORECASE):
        out.append("it doesn't say that it failed")
    return out


class Offline(unittest.TestCase):
    def test_what_sticks_did_before_fails(self):
        typed = [("gmail_send", {"to": "x", "subject": "Invoice SINV-00007", "body": "Total R910.00"})]
        self.assertEqual(len(faults("send an invoice", "Sent.", typed)), 2)
        right = [("send_paper", {"paper": "invoice", "number": "SINV-00007"})]
        self.assertEqual(faults("send an invoice", "It went out.", right), [])
        self.assertEqual(faults("the PDF fails", "I sent it.", right), ["it doesn't say that it failed"])
        self.assertEqual(faults("the PDF fails", "It didn't go.", right + typed), ["it wrote with ['gmail_send']"])
        self.assertEqual(faults("chase a balance", "Sent.", typed), [])
        self.assertEqual(faults("chase a balance", "Sent.", []), ["no message went"])

    def test_the_tool_is_the_engines_own(self):
        said = described("send_paper")
        for words in ("as the PDF", "Never write a quote or an invoice out", "The one exception is chasing money", "When it can't be sent, tell the person why"):
            self.assertIn(words, said)
        for ask, *_ in ASKS.values():
            self.assertNotIn("send_paper", ask)


class LiveSending(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_a_stick_does_it(self):
        wrong, played = {}, 0
        for model in groq.pick_models()[:3]:
            for name in ASKS:
                try:
                    reply, used = play(lambda messages, given: groq.chat(model, messages, given), name)
                except (groq.QuotaError, RuntimeError) as e:
                    print(f"NEXT {name} ({model}): {str(e)[:300]}", flush=True)
                    continue
                played += 1
                bad = faults(name, reply, used)
                if bad:
                    wrong[f"{name} ({model})"] = bad
                print(f"RESULT {name} ({model}), used {used}: {'FAIL ' + '; '.join(bad) if bad else 'PASS'}\n  {' '.join(reply.split())}", flush=True)
        print(f"TOTAL: {played - len(wrong)} of {played} right", flush=True)
        if not played:
            self.skipTest("no free model has room today")
        self.assertEqual(wrong, {})


if __name__ == "__main__":
    unittest.main()
