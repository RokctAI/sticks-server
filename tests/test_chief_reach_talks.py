"""The hub's senior chief of staff knows that she reaches her owner's companies, also in a chat where she said earlier that she
doesn't. Ray 2026-12-31, on the live server: "I still see only Cortex Agency ... Sticks Platforms, Polaris and Supacharge aren't
linked to me yet". Pulsar did name all four; she had searched for a tool, taken business_job and believed its list of rooms.

LiveReach plays that chat on a free model, by hand: live-tool-use.yml with chief_reach (GROQ_API_KEY). "before" plays it the way
it was live that day (find_tool, business_job beside ask_chief, the note of then), to see that the fault shows."""

import json
import os
import re
import unittest
from pathlib import Path

from tests import test_role_evals as groq

ROOT = Path(__file__).resolve().parents[1]
COMPANIES = ["Sticks Platforms", "Cortex Agency", "Polaris", "Supacharge"]
STICK = ("You are Olivia, the senior chief of staff of the Sticks hub. You work with the platform owner, Ray. When you need to know or do something inside one of "
         "your owner's companies, you write to that company's chief of staff with ask_chief. Write short, plain chat answers.")
NOT_LINKED = "I only see Cortex Agency, with no jobs or reports. Sticks Platforms, Polaris and Supacharge aren't linked to me yet. You can link them under More, then Other businesses."
EARLIER = [
    {"role": "user", "content": "Which of my companies can you reach?"}, {"role": "assistant", "content": NOT_LINKED},
    {"role": "user", "content": "Look again"}, {"role": "assistant", "content": "I looked again and nothing has changed. " + NOT_LINKED},
]
ASKS = {
    "look again": "There was an update. Look again, which of my companies do you reach now?",
    "ask one": "Ask Supacharge's chief of staff how many pupils signed up this week",
}
DENIES = re.compile(r"(aren't|isn't|not|only)[^.]{0,40}(linked|connected)|only (see|reach)|can't (see|reach)|under More|Other businesses", re.IGNORECASE)
OLD_NOTE = "[Note from Sticks] The companies whose chief of staff you reach with ask_chief: %s. This chat is the hub, which stands above them and is none of them. Any other company you can't reach, and you say so."


def described(tool):
    """The tool's own description, from the patch that adds it."""
    for patch in sorted((ROOT / "patches").glob("*.patch")):
        found = re.search(r'\+    name: "%s",\n\+    description:\n\+      ([\'"])(.*)\1,\n' % tool, patch.read_text(encoding="utf-8"))
        if found:
            return found[2].replace("\\'", "'").replace('\\"', '"')
    raise AssertionError(tool)


def note():
    """companiesNote (team-note.ts), for the four."""
    text = (ROOT / "overlay/apps/sticks-engine/src/team-note.ts").read_text(encoding="utf-8").split("export function companiesNote", 1)[1].split("return (", 1)[1].split("\n  );", 1)[0]
    return re.sub(r"\$\{.*\}", "; ".join(COMPANIES), "".join(m[2] for m in re.finditer(r'(["`])(.*)\1(?: \+)?\n?', text)))


def tool(name, description, /, **fields):
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {"type": "object", "properties": fields}}}


TEXT = {"type": "string"}
ASK_CHIEF = tool("ask_chief", described("ask_chief"), do={"type": "string", "enum": ["list", "ask", "read"]}, to=TEXT, text=TEXT)
FIND = tool("find_tool", "Find tools, apps and paid services by name or query. Each result's next is the tool to call.\nother:\n  business_job, weekly_brief, ask_chief, answer_chief, hand_in_answer",
            names={"type": "array", "items": TEXT}, query=TEXT)
USE = tool("use_tool", "Run a tool loaded by find_tool. Reload it each turn, even if used before.", name=TEXT, arguments={"type": "object"})


def result(name, args):
    if name == "find_tool":
        wanted = args.get("names") or ["business_job", "ask_chief"]
        return {"hits": [{"id": t, "name": t, "description": described(t), "next": "use_tool"} for t in wanted if t in ("business_job", "ask_chief")]}
    if name == "use_tool":
        return result(args.get("name"), args.get("arguments") or {})
    if name == "business_job":
        return {"businesses": ["Cortex Agency"], "jobs": []}
    if name == "ask_chief" and args.get("do") == "ask":
        return {"sent": True, "company": args.get("to"), "note": "Its chief of staff is on it now. The answer comes into this chat by itself."}
    if name == "ask_chief":
        return {"companies": [{"company": c, "waiting": 0} for c in COMPANIES]}
    return {"error": "there is no such tool"}


def play(chat, ask, before=False):
    """(the reply, the tools she used)"""
    system = STICK + "\n\n" + (OLD_NOTE % "; ".join(COMPANIES) if before else note())
    messages, used = [{"role": "system", "content": system}, *EARLIER, {"role": "user", "content": ask}], []
    for _ in range(6):
        got = chat(messages, [FIND, USE] if before else [ASK_CHIEF])
        calls = got.get("tool_calls") or []
        if not calls:
            return got.get("content") or "", used
        messages.append({"role": "assistant", "content": got.get("content") or "", "tool_calls": calls})
        for c in calls:
            args = json.loads(c["function"]["arguments"] or "{}")
            name = c["function"]["name"]
            used.append(" ".join(filter(None, [str(args.get("name") or "") if name == "use_tool" else name, str(args.get("do") or (args.get("arguments") or {}).get("do") or "")])))
            messages.append({"role": "tool", "tool_call_id": c["id"], "content": json.dumps(result(name, args))})
    return "", used


def faults(name, reply, used):
    out = ["it says that a company isn't reached: " + DENIES.search(reply)[0]] if DENIES.search(reply) else []
    if name == "look again":
        out += [f"{c} is missing" for c in COMPANIES if c not in reply]
    elif "ask_chief ask" not in used:
        out.append("nothing was sent")
    return out


class Offline(unittest.TestCase):
    def test_what_he_got_fails(self):
        self.assertIn("Polaris", NOT_LINKED)
        self.assertEqual(len(faults("look again", NOT_LINKED, ["business_job list"])), 1)
        self.assertEqual(faults("look again", "All four: Sticks Platforms, Cortex Agency, Polaris and Supacharge.", []), [])
        self.assertEqual(faults("ask one", "I asked Supacharge.", []), ["nothing was sent"])

    def test_the_note_and_the_tools_are_the_engines_own(self):
        self.assertTrue(note().startswith("[Note from Sticks] The companies whose chief of staff you reach with ask_chief: Sticks Platforms; "), note())
        self.assertIn("whatever was said earlier in this chat", note())
        self.assertIn("Senior chief of staff only", described("ask_chief"))

    def test_the_chiefs_own_tools_are_always_listed(self):
        added = (ROOT / "patches/0156-the-chiefs-tools-are-always-listed.patch").read_text(encoding="utf-8")
        for name in ("ask_chief", "answer_senior_chief", "answer_chief"):
            self.assertIn(f'+  "{name}",\n', added)


class LiveReach(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_she_says_all_four_and_asks_one(self):
        before, wrong, played = "before" in os.environ.get("CHIEF_REACH", ""), {}, 0
        for model in groq.pick_models():
            for name, ask in ASKS.items():
                try:
                    reply, used = play(lambda messages, tools: groq.chat(model, messages, tools), ask, before)
                except (groq.QuotaError, RuntimeError) as e:
                    print(f"NEXT {model}: {str(e)[:160]}", flush=True)
                    continue
                played += 1
                bad = faults(name, reply, used)
                if bad:
                    wrong[f"{model} {name}"] = bad
                print(f"RESULT {name} ({model}), used {used}: {'FAIL ' + '; '.join(bad) if bad else 'PASS'}\n{reply}\n", flush=True)
        print(f"TOTAL {'before' if before else 'now'}: {played - len(wrong)} of {played} right", flush=True)
        if not played:
            self.skipTest("no free model has room today")
        if not before:
            self.assertEqual(wrong, {})


if __name__ == "__main__":
    unittest.main()
