"""A person asks a Stick for a job that they do themselves: it answers with the task card that the app can add to their own
list (skills/task-card, which templates/stick-defaults.md names), not with a schedule, a board ticket or steps as plain text.

Ray 2026-12-28 asked his Stick for the weekly maintenance of his water plant in the words below. It made schedules, then
wrote the steps as text, then made a board ticket: the server had never told it about the card.

LiveCards plays it on a free model, by hand: live-tool-use.yml with task_card (GROQ_API_KEY)."""

import json
import re
import unittest

from scripts import build_skills, stick_defaults
from tests import test_role_evals as groq

STICK = "You are the chief of staff of a small water business in Musina. You talk with its owner in short, plain words. Today is 28 December 2026."
STEPS = """1. Initial Check: check all connections and ensure system is ready for maintenance.
2. Pressure Release: release pressure from the system carefully. (2 minutes)
3. Backwash: monitor pressure gauge. (10 minutes)
4. Settling: allow system to settle, check for any irregularities. (2 minutes)
5. Brine and Slow Rinse. (30 minutes)
6. Fast Rinse: monitor water quality. (10 minutes)
7. Brine Refill. (5 minutes)
8. Stabilization: allow system to stabilize, check pressure readings. (2 minutes)
9. Readings: feed TDS at most 400 ppm, permeate TDS at most 50 ppm, feed pressure 6 to 10 bar, permeate pressure at least 1 bar.
10. Return to Service: return system to service mode.
11. Optional: photo and notes."""
MINUTES = [None, 2, 10, 2, 30, 10, 5, 2, None, None, None]
# (what the person writes, the minutes that the card must have or None for any)
ASKS = {
    "his words": ('Reply with one task card titled "Softener Maintenance", with exactly these steps and minutes, word for word:\n' + STEPS + "\nSend me this same card again every week, on this day at 08:00.", MINUTES),
    "his words, all jobs at once": ("I want to maintain my RO system. Make me a multi step task card for Softener Maintenance and one for Megachar Maintenance, with timers. Softener steps:\n" + STEPS + "\nMegachar has the same first four steps, then Fast Wash 10 minutes, Stabilization 2 minutes, Readings, Return to Filter. Both every Monday at 08:00.", MINUTES),
    "plain words": ("I need to maintain my RO softener every week. Add it to my tasks with timers, these are the steps:\n" + STEPS, MINUTES),
    "no steps given": ("Give me a task to clean my coffee machine every month, step by step with timers.", None),
}


def tool(called, says, /, **properties):
    return {"type": "function", "function": {"name": called, "description": says, "parameters": {"type": "object", "properties": {k: {"type": "string", "description": v} for k, v in properties.items()}}}}


# The engine's own: a Stick sees each skill's name and line, and reads the rest when a job needs it.
SKILLS = {s["name"]: s for s in build_skills.read_all()}
LIST = "Skills (skill_read one before you do its job):\n" + "\n".join(f"- {s['name']}: {s['description']}" for s in SKILLS.values())
# What tempted the Stick, as the engine offers them.
TOOLS = [
    tool("skill_read", "Read one of the skills by its name.", name="Its name"),
    tool("schedule_create", "Create a schedule for yourself: a prompt that runs later, once or again and again.", name="Short name", prompt="What to do then", cron="When it runs"),
    tool("board_tickets", "List the tickets on the team board."),
    tool("ticket_create", "Create a ticket on the team board.", title="Title", description="Details, with a checklist", status="todo, doing, review, blocked or done"),
]
CARD = re.compile(r"```[ \t]*task[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```", re.IGNORECASE)  # as the app reads it (agent my_task_card.dart)


def faults(calls, reply, minutes, repeat, when=None):
    """What is wrong with an answer, [] when the person gets the card they asked for."""
    out = [f"used {name}" for name in calls if name not in ("board_tickets", "skill_read")]
    found = CARD.findall(reply)
    if len(found) != 1:
        return out + [f"{len(found)} cards"]
    try:
        card = json.loads(found[0])
        steps = [s if isinstance(s, dict) else {"step": s} for s in card["steps"]]
    except (ValueError, KeyError, TypeError):
        return out + ["the card can't be read"]
    if card.get("repeat") != repeat:
        out.append(f"repeat is {card.get('repeat')}")
    if when and (str(card.get("day")).lower(), card.get("time")) != when:
        out.append(f"when is {card.get('day')} {card.get('time')}")
    if minutes is None:
        return out + ([] if any(s.get("minutes") for s in steps) else ["no timer"])
    if [s.get("minutes") or None for s in steps] != minutes:
        out.append("other steps or timers")
    limits = {(r.get("min"), r.get("max")) for s in steps for r in s.get("readings") or []}
    if limits != {(None, 400), (None, 50), (6, 10), (1, None)}:
        out.append(f"other limits: {sorted(map(str, limits))}")
    return out


def answer(call):
    if call["function"]["name"] == "skill_read":
        try:
            skill = SKILLS.get(json.loads(call["function"]["arguments"])["name"])
        except (ValueError, KeyError, TypeError):
            skill = None
        return skill["versions"][-1]["body"] if skill else "There is no skill with that name."
    return "[]" if call["function"]["name"] == "board_tickets" else '{"ok": true}'


def play(chat, ask):
    """One ask, with what the tools answer. Returns (the tools used, the last words)."""
    messages = [{"role": "system", "content": "\n\n".join([STICK, stick_defaults.default_block(), LIST])}, {"role": "user", "content": ask}]
    used, said = [], ""
    for _ in range(5):
        got = chat(messages, TOOLS)
        calls = got.get("tool_calls") or []
        messages.append({"role": "assistant", "content": got.get("content") or "", **({"tool_calls": calls} if calls else {})})
        said = got.get("content") or ""
        if not calls:
            break
        for call in calls:
            used.append(call["function"]["name"])
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": answer(call)})
    return used, said


class Offline(unittest.TestCase):
    GOOD = {"title": "Softener", "repeat": "weekly", "steps": [{"step": str(i), **({"minutes": m} if m else {})} for i, m in enumerate(MINUTES)]}
    GOOD["steps"][8]["readings"] = [{"name": "a", "max": 400}, {"name": "b", "max": 50}, {"name": "c", "min": 6, "max": 10}, {"name": "d", "min": 1}]

    def test_the_card_passes_and_what_he_got_does_not(self):
        card = "Tap the button.\n```task\n" + json.dumps(self.GOOD) + "\n```"
        self.assertEqual(faults([], card, MINUTES, "weekly"), [])
        self.assertEqual(faults(["schedule_create"], "It is scheduled.", MINUTES, "weekly"), ["used schedule_create", "0 cards"])
        self.assertEqual(faults(["board_tickets", "ticket_create"], STEPS, MINUTES, "weekly"), ["used ticket_create", "0 cards"])
        self.assertIn("other steps or timers", faults([], card.replace("30", "3"), MINUTES, "weekly"))

    def test_a_played_talk(self):
        answers = [{"tool_calls": [{"id": "1", "function": {"name": "board_tickets", "arguments": "{}"}}]}, {"content": "done"}]
        self.assertEqual(play(lambda messages, tools: answers.pop(0), "x"), (["board_tickets"], "done"))
        self.assertIn("```task", answer({"function": {"name": "skill_read", "arguments": '{"name": "Task card"}'}}))
        self.assertIn("Task card: A job a person does themselves", LIST)


class LiveCards(unittest.TestCase):
    @unittest.skipUnless(groq.KEY, "GROQ_API_KEY is not set: the live checks are skipped")
    def test_plain_words_bring_the_card(self):
        models, wrong = groq.pick_models(), {}
        for name, (ask, minutes) in ASKS.items():
            used, said, model = None, "", ""
            for model in models:
                try:
                    used, said = play(lambda messages, tools, m=model: groq.chat(m, messages, tools), ask)
                    break
                except (groq.QuotaError, RuntimeError):
                    continue
            if used is None:
                self.skipTest("no free model has room today")
            bad = faults(used, said, minutes, "monthly" if "every month" in ask else "weekly", ("monday", "08:00") if "08:00" in ask else None)
            print(f"RESULT {name} ({model}): {'FAIL ' + '; '.join(bad) if bad else 'PASS'}\n{said}", flush=True)
            if bad:
                wrong[name] = bad
        self.assertEqual(wrong, {})


if __name__ == "__main__":
    unittest.main()
