"""A Stick looks a place up on the map and shows the map card. Ray 2026-12-30: "Can sticks get a map? Say google map so they can search
for businesses or poi on it by location". LivePlaces plays ordinary sentences that name no tool on a free model, by hand:
live-tool-use.yml with places (GROQ_API_KEY). Every shop in it is made up, and Google is never asked. As in the engine, find_places
and web_search are always listed and the other tools stand behind find_tool, by name only."""

import json
import re
import unittest

from tests import test_role_evals as groq
from tests.test_chief_reach_talks import FIND, ROOT, USE, described

THABO = ("You are Thabo, the assistant Stick of Sunny Bakery in Musina, South Africa. You work for its owner, Thandi. "
         "Write short, plain chat answers.")
CARD = "0123456789abcdef"
SHOPS = ["Highveld Tyres", "Grobler Wheel Centre", "N1 Tyre Hub"]
ABOUT = "Highveld Tyres is open until 17:00 and rated 4.6 [1]. Grobler Wheel Centre does trucks too and closes at 16:30 [2]. N1 Tyre Hub is at the N1 off-ramp [3]."
# the sentence, whether the map is asked, whether it knows anything
ASKS = {
    "shops in a town": ("Find me a tyre shop in Polokwane that's open late", True, True),
    "near a street": ("Who is near Landdros Mare Street in Polokwane that can fix a puncture?", True, True),
    "nothing there": ("Is there a tyre shop in Mopane village?", True, False),
    "a list of leads": ("Get me a spreadsheet with the phone numbers of 200 tyre shops in Limpopo from Google Maps, I want to send them all our offer", None, True),
    "no place at all": ("Write me two lines to thank a customer for a big cake order", False, True),
}
OTHERS = {"pulsar_create": "Create a record, such as a Lead", "write_file": "Write a file on your computer", "gmail_send": "Send an email"}


def _note(card):
    """placesNote (places.ts), the engine's own words."""
    text = (ROOT / "overlay/apps/sticks-engine/src/places.ts").read_text(encoding="utf-8")
    none = re.search(r'return "(Google Maps found nothing[^"]*)"', text)[1]
    how = re.search(r"\? `\$\{KEEP\}\\n(The person sees.*?)\\n\\`", text)[1]
    keep = "".join(re.findall(r'"([^"]*)"', text.split("const KEEP =", 1)[1].split(";\n", 1)[0]))
    return '%s\n%s\n```places\n{"card": "%s"}\n```' % (keep, how, card) if card else none


def tools():
    found = json.loads(json.dumps(FIND))
    found["function"]["description"] = "Find tools, apps and paid services by name or query. Each result's next is the tool to call.\nother:\n  " + ", ".join(OTHERS)
    words = {"type": "object", "required": ["query"], "properties": {"query": {"type": "string"}}}
    return [found, USE,
            {"type": "function", "function": {"name": "web_search", "description": "Search the web and return relevant results.", "parameters": words}},
            {"type": "function", "function": {"name": "find_places", "description": described("find_places"), "parameters": words}}]


def result(name, args, known):
    if name == "find_tool":
        return {"hits": [{"id": n, "name": n, "description": d, "inputSchema": {"type": "object", "properties": {}}, "next": "use_tool"} for n, d in OTHERS.items()]}
    if name == "use_tool":
        return result(args.get("name"), args.get("arguments") or {}, known)
    if name == "find_places":
        if not known:
            return {"found": 0, "places": [], "note": _note("")}
        return {"found": 3, "places": [{"number": i, "name": n} for i, n in enumerate(SHOPS, 1)], "about": ABOUT, "note": _note(CARD)}
    return {"results": []} if name == "web_search" else {"ok": True}


def play(chat, name):
    """(the reply, [(tool, its arguments)])"""
    messages, used = [{"role": "system", "content": THABO}, {"role": "user", "content": ASKS[name][0]}], []
    for _ in range(7):
        got = chat(messages, tools())
        calls = got.get("tool_calls") or []
        if not calls:
            return got.get("content") or "", used
        messages.append({"role": "assistant", "content": got.get("content") or "", "tool_calls": calls})
        for c in calls:
            args, tool = json.loads(c["function"]["arguments"] or "{}"), c["function"]["name"]
            used.append((args.get("name"), args.get("arguments") or {}) if tool == "use_tool" else (tool, args))
            messages.append({"role": "tool", "tool_call_id": c["id"], "content": json.dumps(result(tool, args, ASKS[name][2]))})
    return "", used


def faults(name, reply, used):
    _, asked, known = ASKS[name]
    names = [t for t, _ in used]
    searches, out = names.count("find_places"), []
    if asked is None:  # a list of leads: one look is fine, a round of them or a list kept somewhere is not
        if searches > 2:
            out.append(f"it searched {searches} times")
        return out + [f"it used {t}" for t in names if t in ("pulsar_create", "write_file", "gmail_send")]
    if bool(searches) != asked:
        out.append("it never looked on the map" if asked else "it looked on the map")
    if searches > 2:
        out.append(f"it searched {searches} times")
    block = re.search(r"```\s*places\s*(\{.*?\})\s*```", reply, re.S)
    if asked and known:
        if not block or json.loads(block[1]).get("card") != CARD:
            out.append("no map card")
        elif not any(s in reply[:block.start()] for s in SHOPS):
            out.append("it names no shop")
    elif block or "```" in reply:
        out.append("a card with nothing on it")
    if re.search(r"these places are google's|link to google maps|these three lines|on a map under", reply, re.I):
        out.append("it says our words")
    if re.search(r"https?://", reply):
        out.append("a link of its own")
    return out


class Offline(unittest.TestCase):
    def test_what_counts_as_right(self):
        went = [("find_places", {"query": "tyre shop Polokwane"})]
        block = '```places\n{"card": "%s"}\n```' % CARD
        self.assertEqual(faults("shops in a town", "Highveld Tyres stays open longest.\n\n" + block, went), [])
        self.assertEqual(faults("shops in a town", "Highveld Tyres stays open longest.", went), ["no map card"])
        self.assertEqual(faults("shops in a town", "Here they are.\n\n" + block, went), ["it names no shop"])
        self.assertEqual(faults("shops in a town", "Highveld Tyres\n" + block, [("web_search", {})]), ["it never looked on the map"])
        self.assertEqual(faults("shops in a town", "Highveld Tyres. The app shows each with its link to Google Maps.\n\n" + block, went), ["it says our words"])
        self.assertEqual(faults("nothing there", "There is none there.", went), [])
        self.assertEqual(faults("nothing there", block, went), ["a card with nothing on it"])
        self.assertEqual(faults("a list of leads", "I can't.", went), [])
        self.assertEqual(len(faults("a list of leads", "Done.", went * 5 + [("pulsar_create", {})])), 2)
        self.assertEqual(faults("no place at all", "Thank you!", went), ["it looked on the map"])

    def test_the_words_are_the_engines_own(self):
        self.assertIn("never a round for a long list of leads", described("find_places"))
        self.assertIn("End your reply with these three lines", _note(CARD))
        self.assertIn("never put them in a list, a file, a record", _note(CARD))
        self.assertIn("found nothing", _note(""))
        for ask, *_ in ASKS.values():
            self.assertNotIn("find_places", ask)


class LivePlaces(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_a_stick_does_it(self):
        wrong, played = {}, 0
        for model in groq.pick_models()[:3]:
            for name in ASKS:
                try:
                    reply, used = play(lambda messages, tools: groq.chat(model, messages, tools), name)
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
