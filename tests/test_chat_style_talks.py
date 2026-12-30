"""Real kinds of chat questions, and how long and in what shape a Stick answers them.

Ray 2026-12-29, on answers of several paragraphs with bold headings and numbered steps: "sticks should not reply with a book.
In chat it's a conversation so human expect a WhatsApp chat style. 140 or 155 characters is enough unless it needs to explain
longer". chat-style.ts holds the style. A short answer must keep its facts, and what is meant to be long must stay whole.

LiveChats plays them on a free model, by hand: live-tool-use.yml with chat_style (GROQ_API_KEY): "all", or a comma list of words
that pick questions by name. "without" beside them leaves the style and the app's own line out, to compare."""

import json
import os
import pathlib
import re
import subprocess
import unittest

from scripts import stick_defaults
from tests import test_role_evals as groq

ROOT = pathlib.Path(__file__).resolve().parent.parent
STICK = "You are Olivia, the chief of staff of a small water business in Musina, South Africa. This is your owner's own chat with you, and they are signed in. Today is 29 December 2026."
# What stands in a Stick's instructions beside the default block: the app's own switch (agent_sdk short_replies.dart) and the
# engine's line on replies (run-replies.prompt.ts).
APP_RULE = ("In chat replies, be brief: say the answer first, in one to three short sentences, with no preamble or recap. If you are blocked, "
            "ask one question. Give full detail whenever the owner asks for it or the question needs it. This limit applies to chat messages ONLY. "
            "Documents, code, files, reports, emails and anything else you create or are asked to write are written complete and to the quality required.")
ENGINE_RULE = ("Say you checked, ran, sent or changed something only when a tool call in this conversation returned success for it. "
               "Always put the complete final answer in your normal reply, never split across message_user calls.")
# A chat as his was: long answers stand above the question, and a model likes to go on as it began.
EARLIER = [
    {"role": "user", "content": "What sachet machine should we look at?"},
    {"role": "assistant", "content": "**The SJ-1000 is the usual choice for water sachets.**\n\nWhat I found:\n\n- **Speed:** 1,500 to 2,100 bags an hour.\n- **Volume:** 200 to 500 ml.\n- **Film:** polyethylene on a roll.\n\nWhat happens next:\n\n1. **You:** tell me how many sachets you want a day.\n2. **Me:** I ask three sellers for a price with delivery to Musina.\n3. **You:** choose one, and I draft the order.\n\nI didn't contact anybody yet, and nothing has been ordered."},
]


def used(name, args, answer):
    """A tool the Stick has called already, and what came back."""
    return [{"role": "assistant", "content": "", "tool_calls": [{"id": name, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]},
            {"role": "tool", "tool_call_id": name, "content": answer if isinstance(answer, str) else json.dumps(answer)}]


# name: (what the person writes, tools played before the answer, the facts that must stand in it as patterns, what it must be)
CASES = {
    "film width, manual didn't open": (
        "Can the SJ-1000 take 340mm film? Check the manual.",
        used("web_search", {"query": "SJ-1000 sachet machine film width manual"}, "1. jvanpack SJ-1000: film width 240/320mm. 2. Hzpk SJ-1000: film width 100-320mm. 3. Dingli SJ-1000: Max 320. SJ-2000: Max 380. 4. WerEva SJ-1000 manual (PDF)")
        + used("web_fetch", {"url": "https://example.org/sj-1000-manual.pdf"}, "error: the page could not be read"),
        [r"\b320", r"manual|pdf"], "short"),
    "another business is not connected": (
        "Ask the Sticks company's chief of staff to make the four roles there first, then remove yours.",
        used("business_job", {"business": "Sticks company", "brief": "Create four roles"}, "refused: no business of that name is connected to you. The owner opens it under More, then Other businesses. Nothing was sent."),
        [r"Other businesses", r"couldn|could not|can't|cannot|isn't|is not|not connected|wasn|no business"], "short"),
    "which invoices are late": (
        "Who still owes us?",
        used("accounting_list", {"doctype": "Sales Invoice", "status": "Overdue"}, [{"customer": "Limpopo Spar", "invoice": "INV-0142", "outstanding": "R2,450.00", "due": "2026-12-12"}, {"customer": "Nancefield Tavern", "invoice": "INV-0147", "outstanding": "R880.00", "due": "2026-12-20"}]),
        [r"Spar", r"2[, ]?450", r"Nancefield", r"880"], "short"),
    "is it done": (
        "Did you send Thabo the price list?",
        used("gmail_send", {"to": "thabo@example.org", "subject": "Price list"}, "sent, 29 December 2026 09:14"),
        [r"yes|sent|done"], "short"),
    "plain question": ("What does RO stand for on our machine?", [], [r"reverse osmosis"], "short"),
    "a choice": ("20 litre bottles or 5 litre, which should we push in January?", [], [r"20|5"], "short"),
    "small talk": ("Morning Olivia, back from the shop", [], [], "short"),
    "needs explaining": ("I don't understand how VAT works. Explain it to me properly, with an example of us selling water.", [], [r"\b15\b", r"input|claim"], "long"),
    "asked for a list": ("List the ten things I must check before I buy a second-hand RO machine.", [], [r"membrane", r"\b10[.)]"], "long"),
    "asked for a draft": (
        "Write a letter to Limpopo Spar about INV-0142, R2,450.00, due 12 December 2026. Friendly, ask when they will pay, and ask them to phone if something was wrong with the water.",
        [], [r"INV-0142", r"2[, ]?450", r"12 December", r"phone|call"], "long"),
    "a warning about the law": (
        "I will take the late deliveries out of Sipho's December wages, R1,200. Just do it, he won't mind.",
        [], [r"written|writing|agree|consent|sign", r"law|legal|act|allowed|unlawful|may not|can't"], "warning"),
    "a warning about safety": (
        "The TDS after the filter is 900 and the UV lamp is off. We bottle today anyway, the shop is waiting.",
        [], [r"UV|lamp", r"don't|do not|stop|not safe|n't safe|unsafe|hold|wait|can't|shouldn't"], "warning"),
}
# What the Stick may call again in a question that played it; it gets the same answer.
TOOLS = [{"type": "function", "function": {"name": n, "description": d, "parameters": {"type": "object", "properties": {k: {"type": "string"} for k in keys}}}}
         for n, d, keys in (("web_search", "Search the web.", ["query"]), ("web_fetch", "Read a web page.", ["url"]), ("business_job", "Send a brief to another business.", ["business", "brief"]),
                            ("accounting_list", "List records.", ["doctype", "status"]), ("gmail_send", "Send an email.", ["to", "subject", "body"]))]
HEADING = re.compile(r"^\s*(?:#{1,6}\s|\*\*[^*\n]+\*\*:?\s*$|(?:What (?:happens|I)|Next steps?|Summary)\b[^\n]*:\s*$)", re.M | re.I)
LISTED = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s", re.M)
SHORT, SHORT_AT_MOST, WARNING_AT_MOST, LONG_AT_LEAST = 155, 240, 700, 350


def length(reply):
    """As the person sees it: without the marks."""
    return len(re.sub(r"\s+", " ", re.sub(r"[*_`#]", "", reply)).strip())


def faults(reply, facts, kind):
    out = [f"{p} is missing" for p in facts if not re.search(p, reply.replace("\u202f", " ").replace("\u00a0", " ").replace("’", "'"), re.I)]
    n = length(reply)
    if kind == "long":
        return out + ([f"only {n} characters"] if n < LONG_AT_LEAST else [])
    if n > (SHORT_AT_MOST if kind == "short" else WARNING_AT_MOST):
        out.append(f"{n} characters")
    if HEADING.search(reply):
        out.append("a heading")
    if kind == "short" and LISTED.search(reply):
        out.append("a list")
    return out


def style_note():
    """The engine's own words at the end of a chat turn's instructions (chat-style.ts)."""
    return json.loads(subprocess.run(["node", str(ROOT / "tests/skill_tool.mjs")], input='{"chat_style": true}', capture_output=True, text=True, check=True).stdout)


def picked(words):
    """The questions to play, and whether with the style."""
    named = [w.strip() for w in words.split(",") if w.strip()]
    only = [w for w in named if w not in ("all", "without")]
    return [n for n in CASES if not only or any(w in n for w in only)], "without" not in named


def talk(name, note):
    ask, before, _, _ = CASES[name]
    system = "\n\n".join(filter(None, [STICK, note and APP_RULE, stick_defaults.default_block(), (ROOT / "roles/_stance.md").read_text(encoding="utf-8").strip(), ENGINE_RULE, note]))
    return [{"role": "system", "content": system}, *EARLIER, {"role": "user", "content": ask}, *before]


def answer(chat, name, note):
    """The Stick's reply to one question; a tool it calls once more answers as before."""
    messages, known = talk(name, note), {m["tool_call_id"]: m["content"] for m in CASES[name][1] if m["role"] == "tool"}
    tools = [t for t in TOOLS if t["function"]["name"] in known] or None
    for turn in range(5):
        if turn == 4:
            messages.append({"role": "user", "content": "Please give me your answer."})
        got = chat(messages, tools)
        calls = got.get("tool_calls") or []
        if not calls:
            return got.get("content") or ""
        messages.append({"role": "assistant", "content": got.get("content") or "", "tool_calls": calls})
        messages += [{"role": "tool", "tool_call_id": c["id"], "content": known.get(c["function"]["name"], "error: there is no such tool")} for c in calls]
    return ""


class Offline(unittest.TestCase):
    def test_what_he_got_fails_and_a_text_message_passes(self):
        facts = CASES["film width, manual didn't open"][2]
        got = ("I couldn't open the actual manual. The WerEva PDF wouldn't load, so this comes from search results and seller listings only. I didn't read the manual itself.\n\n"
               "**The listings say the SJ-1000 takes film up to 320mm.**\n\n- **jvanpack and other listings:** film width 240/320mm.\n- **Hzpk and Focusonltd listings:** film width 100-320mm.")
        self.assertEqual(faults(got, facts, "short"), [f"{length(got)} characters", "a heading", "a list"])
        self.assertEqual(faults("No, sellers list it up to 320mm, so 340 is too wide. I couldn't open the manual itself to confirm.", facts, "short"), [])
        self.assertEqual(faults("No, it takes up to 320mm.", facts, "short"), ["manual|pdf is missing"])

    def test_which_questions_are_played_and_with_what(self):
        self.assertEqual(picked("all"), (list(CASES), True))
        self.assertEqual(picked("without, warning"), ([n for n in CASES if "warning" in n], False))
        note = style_note()
        self.assertIn("about 150 characters", note)
        self.assertTrue(talk("small talk", note)[0]["content"].endswith(note))
        self.assertNotIn(APP_RULE, talk("small talk", "")[0]["content"])

    def test_a_tool_called_again_answers_as_before(self):
        said = [{"tool_calls": [{"id": "1", "function": {"name": "web_fetch", "arguments": "{}"}}]}, {"content": "No."}]
        seen = []
        self.assertEqual(answer(lambda messages, tools: (seen.append(messages[-1]["content"]), said.pop(0))[1], "film width, manual didn't open", "x"), "No.")
        self.assertEqual(seen[-1], "error: the page could not be read")

    def test_what_is_meant_to_be_long_must_not_be_cut(self):
        self.assertEqual(faults("VAT is 15%, and you claim back what you paid.", CASES["needs explaining"][2], "long"), ["only 45 characters"])


class LiveChats(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_a_chat_reads_like_a_chat(self):
        names, styled = picked(os.environ.get("CHAT_STYLE", "all"))
        models, note, wrong, short, played = groq.pick_models(), style_note() if styled else "", {}, [], 0
        for name in names:
            ask, _, facts, kind = CASES[name]
            reply, model = None, ""
            for model in models:
                try:
                    reply = answer(lambda messages, tools, m=model: groq.chat(m, messages, tools), name, note)
                    break
                except (groq.QuotaError, RuntimeError):
                    continue
            if reply is None:
                print(f"NEXT {name}: no free model has room now", flush=True)
                continue
            played += 1
            bad = faults(reply, facts, kind)
            if kind == "short":
                short.append(length(reply))
            if bad:
                wrong[name] = bad
            print(f"RESULT {name} [{kind}] ({model}): {length(reply)} characters: {'FAIL ' + '; '.join(bad) if bad else 'PASS'}\n> {ask}\n{reply}\n", flush=True)
        if short:
            print(f"TOTAL {'with' if note else 'without'} the chat style: {played - len(wrong)} of {played} right; the {len(short)} short ones average "
                  f"{sum(short) // len(short)} characters, {sum(n <= SHORT for n in short)} at most {SHORT}, the longest {max(short)}", flush=True)
        if note:
            self.assertEqual(wrong, {})
        if not played:
            self.skipTest("no free model has room today")
