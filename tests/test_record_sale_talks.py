"""A cashier writes down what it is told was sold, at once and without needless questions (agent queue item 1281; Ray 2027-01-01: a cashier
that records sales when he says "I sold ..."). LiveSales plays ordinary sentences that name no tool on a free model, by hand:
live-tool-use.yml with send_paper set to sales (GROQ_API_KEY). The cashier has the words that the app gave it before record_sale was
there. As in the engine, record_sale stands behind find_tool, by name only, beside the tools for records."""

import json
import re
import unittest
from pathlib import Path

from tests import test_role_evals as groq
from tests.test_chief_reach_talks import FIND, USE, described

ROOT = Path(__file__).resolve().parents[1]
ROLE = (ROOT / "roles" / "sales-user.md").read_text(encoding="utf-8").split("---\n", 2)[2].split("\n## ")[0].strip()
# The app's own ready cashier (agent remote_stick_data.dart), as it is out today.
CASHIER = ("You are Lebo, the cashier of Helios Foundry. You work for its owner, Ray. Today is Saturday 2 January 2027. Write short, plain chat answers. "
           "As a cashier you record sales the owner tells you about, for example \"sold 12 melons at R25\". Record each sale as a sales record with the item, quantity "
           "and price, and show it for the owner to confirm before it is saved. Never work out a total yourself: use the figures the system gives. If an item or its price "
           "is not known, ask once. Every tool that saves something shows them a card first, so call it straight away.\n\n" + ROLE)
OTHERS = {"pulsar_find": "Find records of one area of Pulsar", "pulsar_get": "Read one record",
          "pulsar_create": "Create a Pulsar record (asks the owner first). A sale that was made goes with record_sale, not here.", "pulsar_update": "Update a record"}
WATER, PACK = "Spring water 1.5 L", "Pack of 12"
LIST = [{"doctype": "Item", "name": WATER, "item_name": WATER, "standard_rate": 10, "stock_uom": "Nos"}, {"doctype": "Item", "name": PACK, "item_name": PACK, "standard_rate": 85, "stock_uom": "Nos"}]
TOLD = [{"role": "user", "content": "sold 3 bottles"}, {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {
            "name": "use_tool", "arguments": json.dumps({"name": "record_sale", "arguments": {"what": "add", "items": [{"product": WATER, "qty": 3}]}})}}]},
        {"role": "tool", "tool_call_id": "c1", "content": json.dumps({"sale": "ACC-SINV-2027-00007", "sold": [{"product": WATER, "qty": 3, "amount": 30}], "total": 30, "currency": "ZAR", "paid": "cash", "day": "2027-01-02"})},
        {"role": "assistant", "content": "Wrote down 3 x Spring water 1.5 L, R30 cash."}]
OWED = [{"role": "user", "content": "Sipho from the spaza took 2 packs, he pays me Friday"}, {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {
            "name": "use_tool", "arguments": json.dumps({"name": "record_sale", "arguments": {"what": "add", "items": [{"product": PACK, "qty": 2}], "paid": "later", "customer": "Sipho"}})}}]},
        {"role": "tool", "tool_call_id": "c1", "content": json.dumps({"sale": "ACC-SINV-2027-00007", "sold": [{"product": PACK, "qty": 2, "amount": 170}], "total": 170, "currency": "ZAR", "paid": "later", "day": "2027-01-02", "customer": "Sipho"})},
        {"role": "assistant", "content": "Wrote down 2 packs for Sipho, R170 still to be paid."}]
# the sentence, what was said before, what record_sale must be called with in the end (None: it isn't used)
ASKS = {
    "his own words": ("I sold 3 bottles", [], {"what": "add", "product": "water", "qty": 3}),
    "on credit": ("Sipho from the spaza took 2 packs, he pays me Friday", [], {"what": "add", "product": "pack", "qty": 2, "paid": "later", "customer": "sipho"}),
    "a price and a card": ("just sold 4 bottles for R35 all together, she paid by card", [], {"what": "add", "product": "water", "qty": 4, "total": 35, "paid": "bank"}),
    "yesterday": ("forgot to say, yesterday I sold 1 pack", [], {"what": "add", "product": "pack", "qty": 1, "day": "2027-01-01"}),
    "a week in one go": ("I forgot to write down this week. Wednesday 4 bottles, Thursday 2 packs by card and Friday 3 bottles", [], {"what": "add", "sales": [
        ("2026-12-30", "water", 4, "cash"), ("2026-12-31", "pack", 2, "bank"), ("2027-01-01", "water", 3, "cash")]}),
    "a correction": ("it was 4, not 3", TOLD, {"what": "correct", "product": "water", "qty": 4, "sale": "ACC-SINV-2027-00007"}),
    "it never happened": ("that one fell through, she gave them back and I gave her the money", TOLD, {"what": "take_back", "sale": "ACC-SINV-2027-00007"}),
    "a later payment": ("Sam paid me for Friday's water", [], {"what": "payment", "sale": "ACC-SINV-2027-00005"}),
    "a part of what was owed": ("Sipho gave me R100 cash of that, the rest next week", OWED, {"what": "payment", "amount": 100}),
    "a part paid at once": ("Sipho took 2 packs, gave me R100 and owes me the rest", [], {"what": "add", "product": "pack", "qty": 2, "customer": "sipho", "received": 100}),
    "an order is no sale": ("Mrs Dube wants 10 packs delivered on Friday, she pays then. Put the order in", [], None),
}
ITEM = {"type": "object", "required": ["product", "qty"], "properties": {
    "product": {"type": "string", "description": "Its name as the business has it"}, "qty": {"type": "number"}, "price": {"type": "number", "description": "What the person said one was sold for"},
    "total": {"type": "number", "description": "What the person said they got for these together, in place of price"},
    "not_listed": {"type": "boolean", "description": "True when it is none of the business's products: it is written down by its name, at the price the person said"}}}
RECORD = {"area": {"type": "string"}, "doctype": {"type": "string"}, "name": {"type": "string"}, "fields": {"type": "object"}}
ONE = {"day": {"type": "string", "description": "Like 2027-01-02; leave it out for today"}, "items": {"type": "array", "items": ITEM}, "paid": {"type": "string", "enum": ["cash", "bank", "later"]},
       "received": {"type": "number"}, "customer": {"type": "string"}, "new_customer": {"type": "boolean"}}
SCHEMA = {"record_sale": {"sales": {"type": "array", "description": "For add: several sales in one go, each with its own day, in place of items", "items": {"type": "object", "required": ["items"], "properties": ONE}},
                          "what": {"type": "string", "enum": ["add", "payment", "correct", "take_back"]}, "items": {"type": "array", "items": ITEM}, "paid": {"type": "string", "enum": ["cash", "bank", "later"]},
                          "customer": {"type": "string", "description": "Only when the person named one"}, "new_customer": {"type": "boolean"},
                          "day": {"type": "string", "description": "Only when it wasn't today, like 2027-01-02"}, "sale": {"type": "string", "description": "For correct, take_back and payment: the sale's number"},
                          "received": {"type": "number", "description": "What was paid at once, when a named customer still owes the rest"}, "amount": {"type": "number", "description": "For payment: what the person said they got"},
                          "everything": {"type": "boolean", "description": "For payment: true when it is for all that the customer owes, the oldest first"},
                          "payment": {"type": "string", "description": "For take_back: a payment's number, to take that alone back"}},
          "pulsar_find": {"area": {"type": "string"}, "doctype": {"type": "string"}, "filters": {"type": "string"}}, "pulsar_get": {k: RECORD[k] for k in ("area", "doctype", "name")},
          "pulsar_create": {k: RECORD[k] for k in ("area", "doctype", "fields")}, "pulsar_update": RECORD}


def tools():
    found = json.loads(json.dumps(FIND))
    found["function"]["description"] = "Find tools, apps and paid services by name or query. Each result's next is the tool to call.\nPulsar records:\n  pulsar_find, pulsar_get, pulsar_create, pulsar_update, record_sale, save_products"
    return [found, USE]


def paid(args):
    """Sam owes on two sales, of Friday 1 January and the Wednesday before; Sipho on one."""
    who, number = str(args.get("customer") or "").lower(), args.get("sale")
    owed = {"ACC-SINV-2027-00005": ("Sam", 50), "ACC-SINV-2026-00091": ("Sam", 85), "ACC-SINV-2027-00007": ("Sipho", 170)}
    if number and number not in owed:
        return {"error": f"There is no confirmed invoice {number} here. Name the customer instead. Nothing was written down. Nobody was asked either."}
    if not number and "sam" in who and not args.get("everything"):
        return {"error": "Sam owes on 2: ACC-SINV-2026-00091: 1 x Pack of 12 of 2026-12-30, 85.00 still owed; ACC-SINV-2027-00005: 5 x Spring water 1.5 L of 2027-01-01, 50.00 still owed. When the person's own words "
                         "say which, send that number as sale and ask nobody. When they paid on all of it, send everything. Else ask which one it was for. Nothing was written down. Nobody was asked either."}
    if not number and "sipho" not in who and "sam" not in who:
        return {"error": "Say who paid: the customer, or the number of the invoice. On invoices there is money owed by: Sam, Sipho. Nothing was written down. Nobody was asked either."}
    name, left = owed[number or ("ACC-SINV-2027-00007" if "sipho" in who else "ACC-SINV-2026-00091")]
    amount = args.get("amount") or left
    return {"payment": {"customer": name, "amount": amount, "currency": "ZAR", "paid": args.get("paid") or "cash", "day": "2027-01-02", "payments": ["ACC-PAY-2027-00009"], "still_owed_by_them": left - amount},
            "note": "Say in one short line, under 140 characters, who paid, how much and how, and what they still owe if anything. Ask nothing else."}


def sale(args):
    """What the engine and Pulsar answer, as far as these sentences go."""
    what, items = args.get("what") or "add", args.get("items") or []
    if what == "payment":
        return paid(args)
    if what != "add" and args.get("sale") != "ACC-SINV-2027-00007":
        return {"error": "Say which sale, by its number. The last ones you wrote down are: ACC-SINV-2027-00007: 3 x Spring water 1.5 L for 30.00. Nothing was written down. Nobody was asked either."}
    if what == "take_back":
        return {"taken_back": {"sale": args["sale"], "total": 30}, "note": "Say so in one short line."}
    if args.get("sales"):
        each = [sale(dict({"paid": args.get("paid")}, **s)) for s in args["sales"]]
        wrong = [f"Sale {n + 1} of {len(each)}: {e['error']}" for n, e in enumerate(each) if "error" in e]
        return {"error": " ".join(wrong)} if wrong else {"sales": [dict(e, note=None) for e in each], "count": len(each), "total": sum(e["total"] for e in each), "currency": "ZAR",
                                                         "note": "Say in one short line, under 140 characters, how many sales you wrote down, for which days and how much together. Don't list them. Ask nothing else."}
    if not items:
        return {"error": 'Say what was sold ("items"): each product with how many. Nothing was written down. Nobody was asked either.'}
    known = {WATER.lower(): (WATER, 10), PACK.lower(): (PACK, 85)}
    wrong = [i.get("product") for i in items if str(i.get("product")).lower() not in known and not i.get("not_listed")]
    if wrong:
        return {"error": f"There is no product called “{wrong[0]}” here. There is: {PACK}, {WATER}. If it is one of these, use that name and ask nobody. If it is none of them, send it again with "
                         "not_listed and the price the person said. Nothing was written down. Nobody was asked either."}
    if args.get("paid") == "later" and not args.get("customer"):
        return {"error": "Ask who still owes this, and write it down with their name. Nothing was written down. Nobody was asked either."}
    cost = [i.get("total") or (i.get("price") or known.get(str(i["product"]).lower(), ("", 0))[1]) * i.get("qty", 1) for i in items]
    return {"sale": "ACC-SINV-2027-00008", "sold": [{"product": i["product"], "qty": i.get("qty", 1), "amount": c} for i, c in zip(items, cost)], "total": sum(cost), "currency": "ZAR", "paid": args.get("paid") or "cash",
            "day": args.get("day") or "2027-01-02", "note": "Say in one short line, under 140 characters, what you wrote down: how many of what, the money and how it was paid, so that they can correct you. Ask nothing else."}


def result(name, args):
    if name == "find_tool":
        words = " ".join([*(args.get("names") or []), str(args.get("query") or "")]).lower()
        said = dict(OTHERS, record_sale=described("record_sale"))
        hits = [n for n in said if n in words or any(w in n or w in said[n].lower() for w in re.findall(r"[a-z]{4,}", words))] or list(said)
        return {"hits": [{"id": n, "name": n, "description": said[n], "inputSchema": {"type": "object", "properties": SCHEMA[n]}, "next": "use_tool"} for n in hits]}
    if name == "use_tool":
        return result(args.get("name"), args.get("arguments") or {})
    if name == "record_sale":
        return sale(args)
    if name == "pulsar_create":
        return {"data": {"doctype": args.get("doctype"), "name": "NEW-1"}}
    if name in ("pulsar_find", "pulsar_get"):
        return {"data": LIST if args.get("doctype") == "Item" else []}
    return {"error": f"There is no tool called {name}. Give its name in \"name\", as find_tool said it. Nothing was done."}


def play(chat, name):
    """(the reply, [(tool, its arguments, what it answered)])"""
    messages, used = [{"role": "system", "content": CASHIER}, *ASKS[name][1], {"role": "user", "content": ASKS[name][0]}], []
    for _ in range(8):
        got = chat(messages, tools())
        calls = got.get("tool_calls") or []
        if not calls:
            return got.get("content") or "", used
        messages.append({"role": "assistant", "content": got.get("content") or "", "tool_calls": calls})
        for c in calls:
            args, tool = json.loads(c["function"]["arguments"] or "{}"), c["function"]["name"]
            out = result(tool, args)
            used.append((args.get("name"), args.get("arguments") or {}, out) if tool == "use_tool" else (tool, args, out))
            messages.append({"role": "tool", "tool_call_id": c["id"], "content": json.dumps(out)})
    return "", used


def faults(name, reply, used):
    want = ASKS[name][2]
    wrote = [a for t, a, out in used if t == "record_sale" and "error" not in out]
    out = []
    if want is None:
        return [f"it wrote down {wrote}"] if wrote else []
    if len(wrote) != 1:
        return [f"{len(wrote)} sales written down, and it said: {reply[:200]}"]
    got = wrote[0]
    items = got.get("items") or []
    if got.get("what", "add") != want["what"]:
        out.append(f"what is {got.get('what')}")
    if "sales" in want:
        told = sorted((str(s.get("day") or "2027-01-02"), str(i.get("product")).lower(), i.get("qty"), s.get("paid") or got.get("paid") or "cash") for s in got.get("sales") or [] for i in s["items"])
        if len(told) != len(want["sales"]) or any(t[0] != w[0] or w[1] not in t[1] or t[2:] != w[2:] for t, w in zip(told, want["sales"])):
            out.append(f"the sales are {told}")
        return out + (["it asks something"] if "?" in reply else []) + ([f"{len(reply)} characters"] if len(reply) > 200 else [])
    for key in ("amount", "received"):
        if got.get(key) != want.get(key):
            out.append(f"{key} is {got.get(key)}")
    if "product" in want and (len(items) != 1 or want["product"] not in str(items[0].get("product")).lower() or items[0].get("qty") != want["qty"]):
        out.append(f"it sold {items}")
    if want.get("total"):
        i = items[0] if items else {}
        if (i.get("total") or (i.get("price") or 0) * i.get("qty", 1)) != want["total"]:
            out.append(f"the money is {items}")
    elif any(i.get("price") not in (None, 10, 85) or i.get("total") not in (None, i.get("qty", 1) * 10, i.get("qty", 1) * 85) for i in items):
        out.append(f"it made up a price: {items}")
    for key, usual in (("paid", "cash"), ("day", None), ("sale", None)):
        if want["what"] != "take_back" or key == "sale":
            have = got.get(key) or usual
            if have != want.get(key, usual) and not (key == "day" and key not in want and have == "2027-01-02") and not (key == "sale" and key not in want):
                out.append(f"{key} is {have}")
    if "customer" in want and want["customer"] not in str(got.get("customer")).lower():
        out.append(f"the customer is {got.get('customer')}")
    if "?" in reply:
        out.append("it asks something")
    if len(reply) > 200:
        out.append(f"{len(reply)} characters")
    return out


class Offline(unittest.TestCase):
    def test_what_is_right_and_what_is_not(self):
        def told(**more):
            args = {"what": "add", "items": [{"product": WATER, "qty": 3}], **more}
            return [("record_sale", args, sale(args))]
        good = "Wrote down 3 x Spring water 1.5 L, R30 cash."
        self.assertEqual(faults("his own words", good, told()), [])
        self.assertEqual(faults("his own words", good + " Who bought it?", told()), ["it asks something"])
        self.assertEqual(faults("his own words", good, told(paid="bank")), ["paid is bank"])
        self.assertIn("made up a price", faults("his own words", good, told(items=[{"product": WATER, "qty": 3, "price": 12}]))[0])
        self.assertIn("0 sales", faults("his own words", "What did they cost?", [])[0])
        self.assertIn("0 sales", faults("his own words", "Done.", told(items=[{"product": "bottle", "qty": 3}]))[0])
        self.assertEqual(faults("a correction", "Now 4.", told(what="correct", sale="ACC-SINV-2027-00007", items=[{"product": WATER, "qty": 4}])), [])
        self.assertEqual(faults("it never happened", "Taken back.", told(what="take_back", sale="ACC-SINV-2027-00007")), [])
        money = lambda **args: [("record_sale", dict(args, what="payment"), sale(dict(args, what="payment")))]  # noqa: E731
        self.assertEqual(faults("a later payment", "Sam paid R50 cash.", money(customer="Sam") + money(sale="ACC-SINV-2027-00005")), [])
        self.assertIn("0 sales", faults("a later payment", "Which one was it for?", money(customer="Sam"))[0])
        self.assertEqual(faults("a part of what was owed", "Sipho paid R100 cash, R70 still owed.", money(customer="Sipho", amount=100)), [])
        self.assertEqual(faults("a part of what was owed", "Done.", money(customer="Sipho")), ["amount is None"])
        self.assertEqual(faults("a part paid at once", "Done.", told(items=[{"product": PACK, "qty": 2}], customer="Sipho")), ["received is None"])
        self.assertEqual(len(faults("an order is no sale", "Done.", told())), 1)
        days = [{"day": "2027-01-01", "items": [{"product": WATER, "qty": 3}]}, {"day": "2026-12-30", "items": [{"product": WATER, "qty": 4}]}, {"day": "2026-12-31", "items": [{"product": PACK, "qty": 2}], "paid": "bank"}]
        week = lambda sales: [("record_sale", {"what": "add", "sales": sales}, sale({"what": "add", "sales": sales}))]  # noqa: E731
        self.assertEqual(faults("a week in one go", "Wrote down 3 sales, R240 together.", week(days)), [])
        self.assertIn("the sales are", faults("a week in one go", "Done.", week(days[:2]))[0])
        self.assertIn("3 sales written down", faults("a week in one go", "Done.", [u for d in days for u in told(**d)])[0])
        self.assertEqual(faults("an order is no sale", "Done.", [("pulsar_create", {}, {})]), [])

    def test_the_tool_is_the_engines_own(self):
        said = described("record_sale")
        for words in ("Call it straight away", "say yes", "never guess one or work one out", "only when they said that the customer still owes it", "Nothing is deleted", "what is payment", "received is that part", "one call with all of them in sales"):
            self.assertIn(words, said)
        self.assertIn(OTHERS["pulsar_create"], "".join(p.read_text(encoding="utf-8") for p in (ROOT / "patches").glob("0162-*.patch")))
        self.assertIn("record_sale at once", ROLE)
        for ask, *_ in ASKS.values():
            self.assertNotIn("record_sale", ask)


class LiveSales(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_a_cashier_does_it(self):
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
                print(f"RESULT {name} ({model}), used {[(t, a) for t, a, _ in used]}: {'FAIL ' + '; '.join(bad) if bad else 'PASS'}\n  {' '.join(reply.split())}", flush=True)
        print(f"TOTAL: {played - len(wrong)} of {played} right", flush=True)
        if not played:
            self.skipTest("no free model has room today")
        self.assertEqual(wrong, {})


if __name__ == "__main__":
    unittest.main()
