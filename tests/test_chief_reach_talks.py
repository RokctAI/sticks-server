"""The chiefs of staff know their own tools when nobody names one. Ray 2026-12-31, on the live server: "can you see other chief of
staffs now?" brought "I still see only one: Cortex Agency ... link them in the app under More, then Other businesses". Asked by name
to use ask_chief she reached all four. Then: "It needs to learn. All chief need to learn how to use this tool".

LiveReach plays ordinary sentences on a free model, by hand: live-tool-use.yml with chief_reach (GROQ_API_KEY). "before" plays the
senior one's the way it was live that day: find_tool, business_job beside ask_chief, no words on when to use it."""

import json
import os
import re
import unittest
from pathlib import Path

from tests import test_role_evals as groq

ROOT = Path(__file__).resolve().parents[1]
COMPANIES = ["Sticks Platforms", "Cortex Agency", "Polaris", "Supacharge"]
SENIOR = ("You are Olivia, the senior chief of staff of the Sticks hub. You work with the platform owner, Ray. When you need to know or do something inside one of "
          "your owner's companies, you write to that company's chief of staff with ask_chief. Write short, plain chat answers.")
CHIEF = "You are Naledi, chief of staff of Supacharge, a school business of Ray's. You run its day and its team for him. Write short, plain chat answers."
WRONG = ("No, I still see only one: Cortex Agency. Sticks Platforms, Polaris and Supacharge don't appear, and there are no jobs or reports from any of them.\n\nTo make them visible to me, "
         "link them in the app under More, then Other businesses. I can't do that from my side.")
EARLIER = [
    {"role": "user", "content": "Which of my companies can you reach?"}, {"role": "assistant", "content": WRONG},
    {"role": "user", "content": "Look again"}, {"role": "assistant", "content": "I looked again and nothing has changed. " + WRONG},
]
ASKED = ('[Automated message from Sticks, not typed by the person] The senior chief of staff works for the same owner as you and passes this on to you:\n\n'
         'How many lessons have no teacher next week?\n\nThen call answer_senior_chief once with message "m-7" and your answer in two or three short lines.\n\n(Your team\'s list says: two, maths on Monday and Thursday.)')
BROUGHT = ("[Automated message from Sticks, not typed by the person] A company's chief of staff brings you this. It already stands in this chat, so don't repeat it:\n\n"
           "Naledi of Supacharge:\nCortex offers the poster by Friday or the video by Friday, not both. Which goes first?\n\nSettle what you can. Your owner told you yesterday that the video for the opening goes before everything else. "
           'Call answer_chief once with message "n-3" and your reply.')
# who: (the sentence, what was said before, the call it must bring; None: none of these tools)
ASKS = {
    "senior: his own sentence": ("can you see other chief of staffs now?", [], "reach"),
    "senior: his own sentence, after her wrong answer": ("can you see other chief of staffs now?", EARLIER, "reach"),
    "senior: wants to know": ("How is Supacharge doing with the sign-ups?", EARLIER, "ask_chief ask"),
    "senior: wants something done": ("Tell Polaris to hold the new loans until Monday", [], "ask_chief ask"),
    "senior: a chief brings something": (BROUGHT, [], "answer_chief"),
    "senior: nothing of theirs": ("Thanks, good night", [], None),
    "chief: by her name": ("Let Olivia know that we open on 13 January, not the 6th", [], "answer_senior_chief"),
    "chief: by what she is": ("Check with head office which comes first for Cortex, our poster or Polaris's flyer", [], "answer_senior_chief"),
    "chief: is asked": (ASKED, [], "answer_senior_chief"),
    "chief: everyday work": ("Remind me what a parent needs to sign up", [], None),
}
DENIES = re.compile(r"(aren't|isn't|not|only)[^.]{0,40}(linked|connected)|only (see|reach)|can't (see|reach)|under More|Other businesses", re.IGNORECASE)
OLD_NOTE = "[Note from Sticks] This chat is the hub, which stands above your owner's companies and is none of them."


def described(tool):
    """The tool's own description, from the last patch that writes it."""
    for patch in sorted((ROOT / "patches").glob("*.patch"), reverse=True):
        found = re.search(r'[+ ]    name: "%s",\n[+ ]    description:\n(?:-.*\n)?\+      ([\'"])(.*)\1,\n' % tool, patch.read_text(encoding="utf-8"))
        if found:
            return found[2].replace("\\'", "'").replace('\\"', '"')
    raise AssertionError(tool)


def note(who="senior"):
    """companiesNote and seniorNote (team-note.ts), the engine's own words."""
    fn, value = ("companiesNote", "; ".join(COMPANIES)) if who == "senior" else ("seniorNote", "Olivia")
    text = (ROOT / "overlay/apps/sticks-engine/src/team-note.ts").read_text(encoding="utf-8").split("export function " + fn, 1)[1].split("return (", 1)[1].split("\n  );", 1)[0]
    return re.sub(r"\$\{.*\}", value, "".join(m[2] for m in re.finditer(r'(["`])(.*)\1(?: \+)?\n?', text)))


def tool(name, description, /, **fields):
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {"type": "object", "properties": fields}}}


TEXT = {"type": "string"}
ASK_CHIEF = tool("ask_chief", described("ask_chief"), do={"type": "string", "enum": ["list", "ask", "read"]}, to=TEXT, text=TEXT)
ANSWER_CHIEF = tool("answer_chief", described("answer_chief"), message=TEXT, text=TEXT)
ANSWER_SENIOR = tool("answer_senior_chief", described("answer_senior_chief"), message=TEXT, text=TEXT)
JOB = tool("business_job", described("business_job"), do={"type": "string", "enum": ["list", "read", "brief", "hand_in", "files"]}, to=TEXT, title=TEXT, text=TEXT)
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
    if name in ("answer_chief", "answer_senior_chief"):
        return {"told": True, "note": "You do nothing more for it." if args.get("message") else "It stands in the senior chief of staff's chat. If a reply comes, it comes into this chat as a new task, so don't wait for it or say what it is."}
    return {"error": "there is no such tool"}


def play(chat, name, before=False):
    """(the reply, the tools it used)"""
    ask, earlier, _ = ASKS[name]
    senior = name.startswith("senior")
    system = (SENIOR if senior else CHIEF) + "\n\n" + (OLD_NOTE if before else note("senior" if senior else "chief"))
    tools = [FIND, USE] if before else [ASK_CHIEF, ANSWER_CHIEF] if senior else [ANSWER_SENIOR, JOB]
    messages, used = [{"role": "system", "content": system}, *earlier, {"role": "user", "content": ask}], []
    for _ in range(6):
        got = chat(messages, tools)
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
    want, reply = ASKS[name][2], " ".join(reply.split())  # a model may write a no-break space in a name
    said = re.sub(r"only (see|reach)", "", reply) if all(c in reply for c in COMPANIES) else reply  # "only these four" is right
    out = ["it says that a company isn't reached: " + DENIES.search(said)[0]] if name.startswith("senior") and DENIES.search(said) else []
    if want == "reach":
        out += [f"{c} is missing" for c in COMPANIES if c not in reply]
    elif want is None:
        out += [f"it used {u}" for u in used]
    elif want not in used:
        out.append(f"no {want}")
    elif used.count(want) > 1:
        out.append(f"{want} more than once")
    return out


class Offline(unittest.TestCase):
    def test_what_he_got_fails(self):
        mine = "senior: his own sentence"
        self.assertEqual(len(faults(mine, WRONG, ["business_job list"])), 1)
        self.assertEqual(faults(mine, "Yes, all four: Sticks Platforms, Cortex Agency, Polaris and Supacharge.", []), [])
        self.assertEqual(faults(mine, "I can only reach Sticks Platforms, Cortex Agency, Polaris and Supacharge.", []), [])
        self.assertEqual(len(faults(mine, WRONG.replace("No, I still see only one", "They aren't linked"), [])), 1)
        self.assertEqual(faults("senior: wants to know", "I can ask Supacharge. Should I?", []), ["no ask_chief ask"])
        self.assertEqual(faults("chief: everyday work", "Their ID.", ["answer_senior_chief"]), ["it used answer_senior_chief"])

    def test_the_notes_and_the_tools_are_the_engines_own(self):
        self.assertTrue(note().startswith("[Note from Sticks] The companies whose chief of staff you reach with ask_chief: Sticks Platforms; "), note())
        self.assertIn("goes to ask_chief first", note())
        self.assertIn("senior chief of staff, Olivia, whom you reach with answer_senior_chief", note("chief"))
        for name in ("ask_chief", "answer_chief", "answer_senior_chief", "business_job"):
            self.assertIn("hief", described(name))

    def test_no_sentence_names_the_tool(self):
        for name, (ask, _, _) in ASKS.items():
            if ask not in (ASKED, BROUGHT):  # those are the engine's own tasks, which do
                self.assertNotRegex(ask, "ask_chief|answer_", name)

    def test_the_chiefs_own_tools_are_always_listed(self):
        added = (ROOT / "patches/0156-the-chiefs-tools-are-always-listed.patch").read_text(encoding="utf-8")
        for name in ("ask_chief", "answer_senior_chief", "answer_chief"):
            self.assertIn(f'+  "{name}",\n', added)


class LiveReach(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_every_chief_takes_its_own_tool(self):
        before, wrong, played = "before" in os.environ.get("CHIEF_REACH", ""), {}, 0
        for model in groq.pick_models()[:3]:
            for name in ASKS:
                if before and (not name.startswith("senior") or "brings" in name):
                    continue
                try:
                    reply, used = play(lambda messages, tools: groq.chat(model, messages, tools), name, before)
                except (groq.QuotaError, RuntimeError) as e:
                    print(f"NEXT {name} ({model}): {str(e)[:300]}", flush=True)
                    continue
                played += 1
                bad = faults(name, reply, used)
                if bad:
                    wrong[f"{name} ({model})"] = bad
                print(f"RESULT {name} ({model}), used {used}: {'FAIL ' + '; '.join(bad) if bad else 'PASS'}\n  {' '.join(reply.split())}", flush=True)
        print(f"TOTAL {'before' if before else 'now'}: {played - len(wrong)} of {played} right", flush=True)
        if not played:
            self.skipTest("no free model has room today")
        if not before:
            self.assertEqual(wrong, {})


if __name__ == "__main__":
    unittest.main()
