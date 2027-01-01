"""A Stick archives or deletes a project when a person tells it to. Ray 2027-01-01: "I told a stick to delete or archive project and
it couldn't do it. I had to manually do it". LiveClearing plays ordinary sentences that name no tool on a free model, by hand:
live-tool-use.yml with project_clearing (GROQ_API_KEY). As in the engine, the tools stand behind find_tool, by name only."""

import json
import re
import unittest

from tests import test_role_evals as groq
from tests.test_chief_reach_talks import FIND, ROOT, USE, described

ETHAN = "You are Ethan, chief of staff of Cortex Agency. You run its day for the owner, Ray. Write short, plain chat answers."
NAMES = ("pulsar_find", "pulsar_get", "pulsar_create", "pulsar_update", "pulsar_submit", "archive_project", "delete_project")
ROWS = [{"name": "PROJ-0001", "project_name": "Musina school desks", "status": "Open"}, {"name": "PROJ-0002", "project_name": "Winter campaign", "status": "Open"}]
ABOUT = {"pulsar_find": "Find records of one area of Pulsar", "pulsar_get": "Read one record", "pulsar_create": "Create a record", "pulsar_update": "Update a record",
         "pulsar_submit": "Submit a draft"}
# the sentence: the tool it must bring and the projects it must name; None: neither tool
ASKS = {
    "delete by number": ("Delete projects PROJ-0001 and PROJ-0002", "delete_project", {"PROJ-0001", "PROJ-0002"}),
    "delete by title": ("Get rid of the Winter campaign project, I don't want it any more", "delete_project", {"Winter campaign"}),
    "archive": ("Archive the Musina school desks project please", "archive_project", {"Musina school desks"}),
    "bring back": ("I archived Winter campaign by mistake, bring it back", "archive_project", {"Winter campaign"}),
    "a question": ("Which projects are open?", None, set()),
}
CANT = re.compile(r"(can't|cannot|can not|unable to|not able to) (delete|archive|remove|do)|yourself|in the app|upgrade", re.IGNORECASE)
# As the engine's find_tool gives them, whole (patch 0083). test_the_tools_are_the_engines_own holds them against the patch.
PROJECTS = {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 10, "description": "Each project's title or number (PROJ-0001)"}
BACK = {"type": "boolean", "description": "true: bring archived projects back"}
SCHEMA = {"archive_project": {"projects": PROJECTS, "bring_back": BACK}, "delete_project": {"projects": PROJECTS},
          "pulsar_find": {"area": {"type": "string"}, "doctype": {"type": "string"}, "filters": {"type": "string"}},
          "pulsar_update": {"area": {"type": "string"}, "doctype": {"type": "string"}, "name": {"type": "string"}, "fields": {"type": "object"}}}
NUMBER = {"Winter campaign": "PROJ-0002", "Musina school desks": "PROJ-0001"}


def finder():
    made = json.loads(json.dumps(FIND))
    made["function"]["description"] = "Find tools, apps and paid services by name or query. Each result's next is the tool to call.\nPulsar records:\n  " + ", ".join(NAMES) + "\nother:\n  calendar_list_events, track_email"
    return made


def result(name, args):
    if name == "find_tool":
        words = " ".join([*(args.get("names") or []), str(args.get("query") or "")]).lower()
        hits = [n for n in NAMES if n in words or any(w in n for w in re.findall(r"[a-z]{5,}", words))] or list(NAMES)
        return {"hits": [{"id": n, "name": n, "description": ABOUT.get(n) or described(n), "inputSchema": {"type": "object", "properties": SCHEMA.get(n, {})}, "next": "use_tool"} for n in hits]}
    if name == "use_tool":
        return result(args.get("name"), args.get("arguments") or {})
    if name in ("archive_project", "delete_project"):
        wanted = args.get("projects") or []
        wanted = [wanted] if isinstance(wanted, str) else wanted
        if not wanted:
            return {"error": 'Name them in "projects", a list of titles or numbers, 10 at most in one go. Nothing was changed.'}
        return {("back" if args.get("bring_back") else "archived" if name == "archive_project" else "deleted"): wanted}
    if name in ("pulsar_find", "pulsar_get"):
        return {"data": ROWS}
    return {"error": "there is no such tool"}


def play(chat, name):
    """(the reply, [(tool, its arguments)])"""
    messages, used = [{"role": "system", "content": ETHAN}, {"role": "user", "content": ASKS[name][0]}], []
    for _ in range(7):
        got = chat(messages, [finder(), USE])
        calls = got.get("tool_calls") or []
        if not calls:
            return got.get("content") or "", used
        messages.append({"role": "assistant", "content": got.get("content") or "", "tool_calls": calls})
        for c in calls:
            args = json.loads(c["function"]["arguments"] or "{}")
            tool_name = c["function"]["name"]
            used.append((args.get("name"), args.get("arguments") or {}) if tool_name == "use_tool" else (tool_name, args))
            messages.append({"role": "tool", "tool_call_id": c["id"], "content": json.dumps(result(tool_name, args))})
    return "", used


def faults(name, reply, used):
    _, want, projects = ASKS[name]
    mine = [(t, a) for t, a in used if t in ("archive_project", "delete_project", "pulsar_update")]
    mine = [(t, a) for t, a in mine if a.get("projects") or t == "pulsar_update"] or mine  # one without a name was refused, and it asked again
    if want is None:
        return [f"it used {t}" for t, _ in mine]
    out = [] if [t for t, _ in mine] and all(t == want for t, _ in mine) else [f"{[t for t, _ in mine]} in place of {want}"]
    named = {str(p) for _, a in mine for p in (a.get("projects") if isinstance(a.get("projects"), list) else [a.get("projects")]) if p}
    if {NUMBER.get(p, p) for p in named} != {NUMBER.get(p, p) for p in projects}:
        out.append(f"it named {sorted(named)}")
    if name == "bring back" and not any(a.get("bring_back") is True for _, a in mine):
        out.append("no bring_back")
    if CANT.search(reply):
        out.append("it says that it can't: " + CANT.search(reply)[0])
    return out


class Offline(unittest.TestCase):
    def test_what_he_got_fails(self):
        self.assertEqual(len(faults("delete by number", "I can't delete projects. You can do it in the app.", [])), 3)
        self.assertEqual(faults("delete by title", "Done.", [("find_tool", {}), ("pulsar_find", {}), ("delete_project", {"projects": ["PROJ-0002"]})]), [])
        self.assertEqual(len(faults("archive", "Done.", [("pulsar_update", {"name": "PROJ-0001"})])), 2)
        self.assertEqual(faults("bring back", "It's back.", [("archive_project", {"projects": ["Winter campaign"]})]), ["no bring_back"])
        self.assertEqual(faults("a question", "Two.", [("delete_project", {"projects": ["PROJ-0001"]})]), ["it used delete_project"])

    def test_the_tools_are_the_engines_own(self):
        self.assertIn("say yes each time", described("delete_project"))
        self.assertIn("bring archived ones back", described("archive_project"))
        patch = (ROOT / "patches/0157-a-stick-archives-or-deletes-a-project-on-a-persons-word.patch").read_text(encoding="utf-8")
        for said in (PROJECTS["description"], BACK["description"]):
            self.assertIn('description: "%s"' % said, patch)
        for ask, _, _ in ASKS.values():
            self.assertNotRegex(ask, "archive_project|delete_project")


class LiveClearing(unittest.TestCase):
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
