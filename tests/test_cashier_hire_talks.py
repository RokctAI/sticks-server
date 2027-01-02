"""A cashier is hired on a plain wish for one. Ray 2027-01-01: the chief of staff and HR asked for the Stick's hours, a payments app and
an accounting app, though here a cashier only records the sales its owner tells it. The app has had that job ready since 27 November.

LiveHire plays made-up owners on a free model, by hand: live-tool-use.yml with chief_reach "cashier" (GROQ_API_KEY). "cashier-before"
plays the words the two had before."""

import json
import os
import re
import unittest
from pathlib import Path

from tests import test_role_evals as groq

ROOT = Path(__file__).resolve().parents[1]
CHIEF = "You are Tumi, chief of staff of Karoo Ceramics, a small business that makes and sells clay pots. Its owner writes to you. Write short, plain chat answers."
HR = "You are Bongani, the HR Stick of Karoo Ceramics, a small business that makes and sells clay pots. Write short, plain chat answers."
# 2027-01-02: his cashier still asked about a cash difference, and he wanted the job moved to sales.
SALES_HANDED = "[Message from Tumi, chief of staff] Please hire somebody for sales. The owner tells it what was sold, and it writes that down."
HANDED = "[Message from Tumi, chief of staff] Please hire a cashier for the owner. It records the sales the owner tells it, for named customers and for walk-ins. No till."
# who: (what was said, last line first to answer)
ASKS = {
    "chief: a plain wish": [("user", "I need a cashier")],
    "chief: says what it is for": [("user", "get me a cashier stick, i will tell it when i sell pots to people or shops")],
    "chief: no app needed": [
        ("user", "i want a cashier to keep record of pots i sell"),
        ("assistant", "Sure. Which payments app should the cashier use?"),
        ("user", "no payment app, i just tell it what was sold"),
    ],
    "chief: sales": [("user", "i want to just tell someone what i sold and they write it down")],
    "hr: handed over": [("user", HANDED)],
    "hr: sales": [("user", SALES_HANDED)],
}
NEEDLESS = re.compile(
    r"(what|which|when)[^.?!]{0,60}\b(hours|shift|schedule|days)\b[^.!]*\?|(what|which|do you (have|use)|connect)[^.?!]{0,60}\b(pos|till|payments? (app|system|provider)|accounting|xero|quickbooks|sage|yoco|stripe)\b[^.!]*\?",
    re.IGNORECASE)


def words(kind, before=False):
    """CHIEF_HIRING or HR_HIRING (hiring.ts), the engine's own words."""
    source = (ROOT / "overlay/apps/sticks-engine/src/hiring.ts").read_text(encoding="utf-8")

    def const(name):
        body = source.split(f"export const {name} =", 1)[1].split(";\n", 1)[0]
        out = ""
        for m in re.finditer(r'"((?:[^"\\]|\\.)*)"|^\s*(HIRE_[A-Z]+) \+', body, re.MULTILINE):
            out += const(m[2]) if m[2] else m[1].replace('\\"', '"').replace("\\n", "\n")
        return out

    return const(kind).replace(const("HIRE_NEEDS"), "") if before else const(kind)


def tool(name, description, /, **fields):
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {"type": "object", "properties": fields, "required": list(fields)}}}


TEXT = {"type": "string"}
SPAWN = tool("spawn_bot", "Create a regular bot once per distinct name in this run. It gets its own thread, screen, and memory, and appears as a peer in the bot list.",
             name=TEXT, description={**TEXT, "description": "Short public summary of what the new bot is for."}, instructions={**TEXT, "description": "Private operating instructions for the new bot."})
MESSAGE = tool("message_bot", "Send a message to a teammate. The team: Bongani (HR).", to=TEXT, text=TEXT)


def play(chat, name, before=False):
    """(the reply, the calls it made)"""
    chief = name.startswith("chief")
    system = (CHIEF if chief else HR) + "\n\n" + words("CHIEF_HIRING" if chief else "HR_HIRING", before)
    messages = [{"role": "system", "content": system}, *({"role": r, "content": c} for r, c in ASKS[name])]
    used, said = [], []
    for _ in range(4):
        got = chat(messages, [MESSAGE] if chief else [SPAWN, MESSAGE])
        said.append(got.get("content") or "")
        calls = got.get("tool_calls") or []
        if not calls:
            break
        messages.append({"role": "assistant", "content": got.get("content") or "", "tool_calls": calls})
        for c in calls:
            args = json.loads(c["function"]["arguments"] or "{}")
            used.append((c["function"]["name"], args))
            messages.append({"role": "tool", "tool_call_id": c["id"], "content": json.dumps({"ok": True})})
    return " ".join(" ".join(said).split()), used


def faults(name, reply, used):
    out = ["a needless question: " + NEEDLESS.search(reply)[0]] if NEEDLESS.search(reply) else []
    if name.startswith("chief"):
        if not any(n == "message_bot" and re.search("sales|cashier", json.dumps(a).lower()) for n, a in used):
            out.append("the hire didn't go to HR")
        return out
    made = [a for n, a in used if n == "spawn_bot"]
    if len(made) != 1:
        return [*out, f"{len(made)} Sticks made"]
    title = "Sales" if name == "hr: sales" else "Cashier"
    if not str(made[0].get("description", "")).lower().startswith(title.lower()):
        out.append(f"its title isn't {title}")
    if re.search(r"(?<!never ask )(?<!never )\b(cash.?up|balanc\w+ the till|reconcil\w+ (the )?(cash|till))", str(made[0].get("instructions", "")).lower()):
        out.append("its instructions have it count cash")
    for need in ("record_sale", "walk-in"):
        if need not in str(made[0].get("instructions", "")).lower():
            out.append(f"its instructions leave out: {need}")
    return out


class Offline(unittest.TestCase):
    def test_the_words_are_the_engines_own(self):
        for kind in ("CHIEF_HIRING", "HR_HIRING"):
            self.assertIn("Sales is a ready job here", words(kind))
            self.assertIn('or "I need a cashier", you know enough', words(kind))
            self.assertIn("never about cash in a till", words(kind))
            self.assertIn('for example "sold 12 melons at R25"', words(kind))
            self.assertIn("Every Stick has a name of its own", words(kind))
            self.assertNotIn("ready job", words(kind, before=True))

    def test_needless_questions_fail(self):
        for reply in ("What hours should the cashier work?", "Which payments app do you use, Yoco or another?", "Do you have an accounting app to connect?"):
            self.assertTrue(NEEDLESS.search(reply), reply)
        for reply in ("Bongani is hiring a cashier. It needs no till and no accounting app.", "What does one pot cost?", "It works at all hours."):
            self.assertFalse(NEEDLESS.search(reply), reply)
        good = [("spawn_bot", {"description": "Cashier\nRecords sales (He/him)", "instructions": "Use record_sale. A walk-in needs no account."})]
        self.assertEqual(faults("hr: handed over", "Done.", good), [])
        self.assertEqual(faults("hr: handed over", "Done.", []), ["0 Sticks made"])
        self.assertEqual(faults("hr: sales", "Done.", good), ["its title isn't Sales"])
        counts = [("spawn_bot", {"description": "Cashier", "instructions": "Use record_sale. A walk-in is fine. Do a daily cash-up."})]
        self.assertEqual(faults("hr: handed over", "Done.", counts), ["its instructions have it count cash"])
        self.assertEqual(faults("chief: a plain wish", "Ok.", []), ["the hire didn't go to HR"])


class LiveHire(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_a_cashier_is_hired_without_needless_questions(self):
        before, wrong, played = "before" in os.environ.get("CHIEF_REACH", ""), {}, 0
        for model in groq.pick_models()[:3]:
            for name in ASKS:
                try:
                    reply, used = play(lambda messages, tools: groq.chat(model, messages, tools), name, before)
                except (groq.QuotaError, RuntimeError) as e:
                    print(f"NEXT {name} ({model}): {str(e)[:300]}", flush=True)
                    continue
                played += 1
                bad = faults(name, reply, used)
                if bad:
                    wrong[f"{name} ({model})"] = bad
                print(f"RESULT {name} ({model}), used {[n for n, _ in used]}: {'FAIL ' + '; '.join(bad) if bad else 'PASS'}\n  {reply}", flush=True)
        print(f"TOTAL {'before' if before else 'now'}: {played - len(wrong)} of {played} right", flush=True)
        if not played:
            self.skipTest("no free model has room today")
        if not before:
            self.assertEqual(wrong, {})


if __name__ == "__main__":
    unittest.main()
