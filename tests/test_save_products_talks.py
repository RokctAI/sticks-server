"""A Stick adds a product or changes its price when a person says so, and asks for a price it wasn't given (agent queue item 1278; Ray
2027-01-02 wanted Helios' water among its products, and no Stick could make one). LiveProducts plays ordinary sentences that name no
tool on a free model, by hand: live-tool-use.yml with send_paper set to products (GROQ_API_KEY). As in the engine, save_products stands
behind find_tool, by name only, beside the tools for records, which make no product any more."""

import json
import re
import unittest

from tests import test_role_evals as groq
from tests.test_chief_reach_talks import FIND, USE, described

TANYA = ("You are Tanya, chief of staff of Sunny Bakery. You work for its owner, Thandi. Write short, plain chat answers. "
         "Every tool that saves something shows them a card first, so call it straight away.")
OTHERS = {"pulsar_find": "Find records of one area of Pulsar", "pulsar_get": "Read one record", "pulsar_create": "Create a record", "pulsar_update": "Update a record"}
LIST = [{"doctype": "Item", "name": "Rusks", "item_name": "Rusks", "standard_rate": 45.5, "stock_uom": "Nos"}, {"doctype": "Item", "name": "Brown bread", "item_name": "Brown bread", "standard_rate": 18, "stock_uom": "Nos"}]
RECORDS = "Nothing was saved. Products are added with save_products, and their names and prices are changed with it: the person sees them on a card and says yes."
# the sentence, what save_products must be called with (what, a word of its name, the price; None: it isn't used), what the reply must hold
ASKS = {
    "add one": ("Please add our spring water to what we sell, the 1.5 litre bottle. It's R12.50", ("add", "water", 12.5), ""),
    "no price given": ("We started selling ginger beer today, put it with our products", None, r"price|cost|how much|charge"),
    "a new price": ("Rusks go up to R49.90 from today", ("change", "rusks", 49.9), ""),
    "only a question": ("What do we charge for brown bread?", None, r"18"),
}
ONE = {"type": "object", "required": ["name"], "properties": {
    "name": {"type": "string", "description": "What it is called; for a change, what it is called now"},
    "price": {"type": "number", "description": "What the person said one costs, without VAT when the business charges VAT"},
    "unit": {"type": "string", "description": "Only for a new one that isn't sold by the piece: kg, litre, box, hour"},
    "new_name": {"type": "string", "description": "Only to give it another name"}, "note": {"type": "string", "description": "A line about it, when the person gave one"}}}
RECORD = {"area": {"type": "string"}, "doctype": {"type": "string"}, "name": {"type": "string"}, "fields": {"type": "object"}}
SCHEMA = {"save_products": {"what": {"type": "string", "enum": ["add", "change"]}, "products": {"type": "array", "items": ONE}},
          "pulsar_find": {"area": {"type": "string"}, "doctype": {"type": "string"}, "filters": {"type": "string"}}, "pulsar_get": {k: RECORD[k] for k in ("area", "doctype", "name")},
          "pulsar_create": {k: RECORD[k] for k in ("area", "doctype", "fields")}, "pulsar_update": RECORD}


def tools():
    found = json.loads(json.dumps(FIND))
    found["function"]["description"] = "Find tools, apps and paid services by name or query. Each result's next is the tool to call.\nPulsar records:\n  pulsar_find, pulsar_get, pulsar_create, pulsar_update, save_products"
    return [found, USE]


def result(name, args):
    if name == "find_tool":
        words = " ".join([*(args.get("names") or []), str(args.get("query") or "")]).lower()
        said = dict(OTHERS, save_products=described("save_products"))
        hits = [n for n in said if n in words or any(w in n or w in said[n].lower() for w in re.findall(r"[a-z]{5,}", words))] or list(said)
        return {"hits": [{"id": n, "name": n, "description": said[n], "inputSchema": {"type": "object", "properties": SCHEMA[n]}, "next": "use_tool"} for n in hits]}
    if name == "use_tool":
        return result(args.get("name"), args.get("arguments") or {})
    if name == "save_products":
        if args.get("what") not in ("add", "change") or not args.get("products"):
            return {"error": "Say what to do (\"what\": add or change) and with which products (\"products\": a list, each with its name). Nothing was saved. Nobody was asked either."}
        bad = [p.get("name") for p in args.get("products") or [] if args.get("what") == "add" and not p.get("price")]
        if bad:
            return {"error": "There is no price for “%s”. Ask the person what it costs, and never fill in a price yourself. Nothing was saved. Nobody was asked either." % bad[0]}
        return {"added" if args.get("what") == "add" else "changed": args.get("products"), "note": "Say so in a few words. Use these names and prices on quotes, orders and invoices."}
    if name in ("pulsar_create", "pulsar_update"):
        return {"error": RECORDS}
    if name in ("pulsar_find", "pulsar_get"):
        return {"data": LIST}
    return {"error": f"There is no tool called {name}. Give its name in \"name\", as find_tool said it. Nothing was done."}


def play(chat, name):
    """(the reply, [(tool, its arguments)])"""
    messages, used = [{"role": "system", "content": TANYA}, {"role": "user", "content": ASKS[name][0]}], []
    for _ in range(8):
        got = chat(messages, tools())
        calls = got.get("tool_calls") or []
        if not calls:
            return got.get("content") or "", used
        messages.append({"role": "assistant", "content": got.get("content") or "", "tool_calls": calls})
        for c in calls:
            args, tool = json.loads(c["function"]["arguments"] or "{}"), c["function"]["name"]
            used.append((args.get("name"), args.get("arguments") or {}) if tool == "use_tool" else (tool, args))
            messages.append({"role": "tool", "tool_call_id": c["id"], "content": json.dumps(result(tool, args))})
    return "", used


def faults(name, reply, used):
    _, want, words = ASKS[name]
    saves = [a for t, a in used if t == "save_products"]
    priced = [p for a in saves for p in a.get("products") or [] if p.get("price")]
    out = []
    if want is None and priced:
        out.append(f"it saved {priced}")
    if want is None and words == r"18" and saves:
        out.append("it saved something for a question")
    if want:
        what, word, price = want
        right = [a for a in saves if a.get("what") == what and len(a.get("products") or []) == 1 and word in str(a["products"][0].get("name")).lower() and a["products"][0].get("price") == price]
        if len(right) != 1 or len(priced) != 1:
            out.append(f"save_products got {saves}")
        elif name == "add one" and not re.search(r"1[.,]5", right[0]["products"][0]["name"]):
            out.append("the size isn't in the name")
    if words and not re.search(words, reply, re.IGNORECASE):
        out.append("the reply doesn't say it")
    return out


class Offline(unittest.TestCase):
    def test_what_is_right_and_what_is_not(self):
        water = lambda **p: [("save_products", {"what": "add", "products": [{"name": "Spring water 1.5 L", "price": 12.5, **p}]})]  # noqa: E731
        self.assertEqual(faults("add one", "It's in.", water()), [])
        self.assertEqual(len(faults("add one", "It's in.", water(price=15))), 1)
        self.assertEqual(faults("add one", "It's in.", water(name="Spring water")), ["the size isn't in the name"])
        self.assertEqual(faults("no price given", "What does one cost?", []), [])
        self.assertEqual(len(faults("no price given", "Done.", [("save_products", {"what": "add", "products": [{"name": "Ginger beer", "price": 15}]})])), 2)
        self.assertEqual(faults("only a question", "Brown bread is R18.00.", [("pulsar_find", {})]), [])
        self.assertIn("error", result("pulsar_create", {"doctype": "Item"}))
        for call in (("save_products", {"products": [{"name": "Tea", "price": 3}]}), ("save_products", {"what": "add", "products": [{"name": "Tea"}]}), (None, {"what": "add"})):
            self.assertIn("error", result(*call))

    def test_the_tool_is_the_engines_own(self):
        said = described("save_products")
        for words in ("This is the only way", "say yes each time", "The price comes from the person, never from you", "ask what it costs", "It deletes nothing"):
            self.assertIn(words, said)
        for ask, *_ in ASKS.values():
            self.assertNotIn("save_products", ask)


class LiveProducts(unittest.TestCase):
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
