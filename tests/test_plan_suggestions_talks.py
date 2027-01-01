"""Suggested answers for "Set up this business", from a real model (Ray 2027-01-02: "few info can make it recommend fill for
the rest"). The model gets exactly what it gets live: the engine's own plan-suggestion-words.ts writes the prompt and reads the
answer. Made-up businesses. The live part runs by hand only (live-tool-use.yml, input plan_suggestions)."""

import json
import subprocess
import unittest
from pathlib import Path

from tests import test_role_evals as groq

HERE = Path(__file__).parent
OPEN = [
    ("industry", "Which industry or sector does the venture operate in?", "idea"),
    ("vision_statement", "What is the venture's core vision?", "idea"),
    ("core_value_proposition", "What is the product or service's unique value statement?", "idea"),
    ("primary_products", "What are the core components of the product or service suite?", "idea"),
    ("customer_segments", "Who are the primary target customers?", "idea"),
    ("growth_strategy", "What is the key customer acquisition loop?", "idea"),
    ("key_operational_risks", "What are the top operational risks and their mitigations?", "idea"),
    ("primary_base", "What is the primary geographical base of operations?", "said"),
    ("key_suppliers", "Who are the primary strategic suppliers or vendors?", "said"),
    ("key_competitors", "Who else serves this customer today?", "said"),
]
# what is confirmed, what the owner wrote, what must come, what must not
TALKS = {
    "bakery": ({"Trading Name": "Sunny Bakery", "Jurisdiction": "ZA"},
               ["Hi", "We bake bread and cakes for guesthouses and two schools in Musina.", "Our flour comes from Golden Mill.",
                "Remind me tomorrow to call the plumber.", "What's the weather on Saturday?"],
               {"industry", "primary_products", "customer_segments", "vision_statement", "growth_strategy", "primary_base", "key_suppliers"}, {"key_competitors"}),
    "two answers": ({"Trading Name": "Kopano Repairs", "Jurisdiction": "ZA", "Primary Products": "We fix phones and laptops while the customer waits"}, [],
                    {"industry", "core_value_proposition", "customer_segments", "growth_strategy"}, {"primary_base", "key_suppliers", "key_competitors"}),
    "nothing of the business": ({"Trading Name": "Blue Door", "Jurisdiction": "ZA", "Industry": "Legal services"},
                                ["Good morning, please add milk to my list", "My sister Naledi lives in Polokwane and her firm is Ndlovu Transport"],
                                {"customer_segments"}, {"primary_base", "key_suppliers", "key_competitors"}),
}


def engine(talk, **more):
    known, words, _, _ = TALKS[talk]
    request = {"open": [{"key": k, "question": q, "how": h} for k, q, h in OPEN], "known": known, "words": words, **more}
    out = subprocess.run(["node", str(HERE / "plan_suggestions_talk.mjs")], input=json.dumps(request), capture_output=True, text=True, timeout=60)
    if out.returncode:
        raise RuntimeError(out.stderr)
    return json.loads(out.stdout)


class LiveSuggestions(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_a_few_answers_suggest_the_rest(self):
        wrong, played = [], 0
        for model in groq.pick_models()[:2]:
            for talk, (_, _, must, never) in TALKS.items():
                try:
                    said = groq.chat(model, [{"role": "user", "content": engine(talk)}])["content"]
                except (groq.QuotaError, RuntimeError) as error:
                    print("SKIPPED", model, talk, error)
                    continue
                played += 1
                got = engine(talk, said=said or "")
                missing, made_up = must - set(got), never & set(got)
                print("RESULT", model, talk, "WRONG" if missing or made_up else "right", "missing", sorted(missing), "made up", sorted(made_up))
                for key, one in got.items():
                    print("     ", key, one["from"], "|", one["answer"])
                if missing or made_up:
                    wrong.append((model, talk, sorted(missing), sorted(made_up)))
        self.assertTrue(played, "no model answered")
        self.assertLessEqual(len(wrong), played // 3, wrong)
