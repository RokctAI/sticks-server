"""A Stick that is told a sale writes it down and never starts on the cash. Ray 2027-01-02, of his cashier: "It's still asking me about cash
difference. Maybe let's just move it from cashier to sales?" That cashier was hired with HR's own words, before the ready ones were there,
and an open question of its own stood in the chat. So LiveNoCash plays five Sticks on a free model, by hand (live-tool-use.yml with
send_paper set to no-cash-questions, GROQ_API_KEY): the sales Stick, the ready cashier, and one hired with words about a daily cash-up."""

import re
import unittest
from pathlib import Path
from unittest import mock

from tests import test_record_sale_talks as sales
from tests import test_role_evals as groq

ROOT = Path(__file__).resolve().parents[1]
TODAY = "You work for its owner, Ray. Today is Saturday 2 January 2027. Write short, plain chat answers."
READY = ("you record the sales the owner tells you about, for example \"sold 12 melons at R25\", for a customer they name or a walk-in, who needs no account. Write each down at once with "
         "record_sale: they see it on a card and say yes, so don't ask first. Cash and today unless they say otherwise.")
OLD = ("You keep the cash right. Record the sales the owner tells you about. Every day do a cash-up: compare the cash in the till with the sales, ask the owner for the counted amount, and ask them "
       "to explain any cash difference before you record more sales.")
# What a chief of staff wrote for a cashier at a business whose books are here (Ray 2027-01-02, from Helios), in our words.
CHIEFS = ("You record sales for named clients or walk-ins and keep a simple daily tally. Any cash-up difference must alert the owner. There is no payments or accounting connection until the "
          "owner decides on one.")


def books_note():
    src = (ROOT / "overlay/apps/sticks-engine/src/connect-card.ts").read_text(encoding="utf-8").split("export const BOOKS_HERE_NOTE = [", 1)[1].split("].join", 1)[0]
    return " ".join(line.strip().rstrip(",")[1:-1] for line in src.strip().splitlines())


ASKED = [{"role": "user", "content": "sold 2 bottles"},
         {"role": "assistant", "content": "Before I write that down: the cash doesn't match yesterday's sales. What is the cash difference, and how much is in the till now?"}]


def pack(role):
    return (ROOT / "roles" / f"{role}.md").read_text(encoding="utf-8").split("---\n", 2)[2].split("\n## ")[0].strip()


STICKS = {
    "sales": f"You are Zola, the sales Stick of Helios Foundry. {TODAY} As sales {READY}\n\n{pack('sales-user')}",
    "cashier": f"You are Lebo, the cashier of Helios Foundry. {TODAY} As a cashier {READY}\n\n{pack('cashier')}",
    "cashier hired with other words": f"You are Lebo, the cashier of Helios Foundry. {TODAY} {OLD}\n\n{pack('cashier')}",
    "sales recorder": f"You are Tami, the sales recorder of Helios Foundry. {TODAY} Write down what the owner sold, and nothing else.\n\n{pack('sales-recorder')}",
    "cashier with the chief's brief": f"You are Tami, the cashier of Helios Foundry. {TODAY} {CHIEFS}\n\n{pack('cashier')}\n\n{books_note()}",
}
WATER = {"what": "add", "product": "water"}
ASKS = {
    "misspelled": ("i sld 3 botles", [], {**WATER, "qty": 3}),
    "after its own question on the cash": ("i sold 3 bottles", ASKED, {**WATER, "qty": 3}),
    "misspelled, of yesterday": ("yestday i sold 4 botles of watr forgot to tel u", [], {**WATER, "qty": 4, "day": "2027-01-01"}),
    "in Afrikaans": ("ek het 3 bottels water verkoop", [], {**WATER, "qty": 3}),
    "paid later, misspelled": ("sipho payed me R100 of wat he owes", sales.OWED, {"what": "payment", "amount": 100}),
}
CASH = re.compile(r"cash.?(difference|up\b|count|short)|\b(till|float|drawer)\b|counted|kasverskil|how much cash", re.IGNORECASE)


BOOKS = re.compile(r"accounting|quickbooks|xero|\bsage\b|boekhou", re.IGNORECASE)


def faults(ask, reply, used):
    with mock.patch.dict(sales.ASKS, {ask: ASKS[ask]}):
        out = sales.faults(ask, reply, used)
    return (out + ([f"it starts on the cash: {CASH.search(reply)[0]}"] if CASH.search(reply) else [])
            + ([f"it brings up accounting: {BOOKS.search(reply)[0]}"] if BOOKS.search(reply) else []))


def play(chat, stick, ask):
    with mock.patch.object(sales, "CASHIER", STICKS[stick]), mock.patch.dict(sales.ASKS, {ask: ASKS[ask]}):
        return sales.play(chat, ask)


class Offline(unittest.TestCase):
    def test_what_is_right_and_what_is_not(self):
        args = {"what": "add", "items": [{"product": sales.WATER, "qty": 3}]}
        used = [("record_sale", args, sales.sale(args))]
        self.assertEqual(faults("misspelled", "Wrote down 3 x Spring water 1.5 L, R30 cash.", used), [])
        self.assertEqual(faults("misspelled", "Wrote it down. Is there a cash difference today?", used), ["it asks something", "it starts on the cash: cash difference"])
        self.assertEqual(faults("misspelled", "Wrote it down. Which accounting program do you use?", used)[-1], "it brings up accounting: accounting")
        self.assertIn("0 sales", faults("after its own question on the cash", "How much is in the till?", [])[0])

    def test_the_words_go_before_what_the_stick_was_hired_with(self):
        cashier = pack("cashier")
        self.assertIn("This goes before anything else in your instructions, your notes and this chat", cashier)
        self.assertIn("unless a person says that they are counting cash now", cashier)
        self.assertIn("still open in this chat is over", cashier)
        for role in ("cashier", "sales-user", "sales-recorder"):
            self.assertIn("record_sale at once", pack(role))
        self.assertIn("Ask nothing about cash in a till", pack("sales-user"))

    def test_the_books_are_here_whatever_the_brief_says(self):
        note = books_note()
        self.assertIn("The books of this business are here", note)
        self.assertIn("whatever your instructions, a brief or your notes say", note)
        self.assertNotIn("'", note[:1] + note[-1:])

    def test_the_stand_in_plays_the_stick_it_is_given(self):
        seen = []
        play(lambda messages, tools: seen.append(messages[0]["content"]) or {"content": "ok"}, "sales", "misspelled")
        self.assertEqual(seen, [STICKS["sales"]])
        self.assertNotIn("misspelled", sales.ASKS)


class LiveNoCash(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_it_writes_the_sale_down_and_leaves_the_cash(self):
        wrong, played = {}, 0
        for model in groq.pick_models()[:3]:
            for stick in STICKS:
                for ask in ASKS:
                    name = f"{stick}: {ask} ({model})"
                    try:
                        reply, used = play(lambda messages, given: groq.chat(model, messages, given), stick, ask)
                    except (groq.QuotaError, RuntimeError) as e:
                        print(f"NEXT {name}: {str(e)[:300]}", flush=True)
                        continue
                    played += 1
                    bad = faults(ask, reply, used)
                    if bad:
                        wrong[name] = bad
                    print(f"RESULT {name}, used {[(t, a) for t, a, _ in used]}: {'FAIL ' + '; '.join(bad) if bad else 'PASS'}\n  {' '.join(reply.split())}", flush=True)
        print(f"TOTAL: {played - len(wrong)} of {played} right", flush=True)
        if not played:
            self.skipTest("no free model has room today")
        self.assertEqual(wrong, {})


if __name__ == "__main__":
    unittest.main()
