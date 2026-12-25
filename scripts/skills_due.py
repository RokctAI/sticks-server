#!/usr/bin/env python3
"""Platform skills whose rules are due for a check (skills/README.md) become items on the work queue.

A skill follows outside rules, and those change. Each version says when its rules were last read at the source
(`rules_checked`) and how often that has to happen (`check_every_days`). This script runs every Monday
(.github/workflows/skill-rules.yml). For each skill that is due it writes one item at the end of the "Queue" part of the
agent repo's .rokct/sessions/queue.md. An item that is still open is never written twice.

Usage:
  python scripts/skills_due.py                         lists what is due; exit 10 when something is
  python scripts/skills_due.py --queue path/queue.md   also adds the items to that file; exit 10 when it changed
"""
from __future__ import annotations

import argparse
import datetime
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from scripts import build_skills  # noqa: E402

ITEM = re.compile(r"^(\d+)\. \*\*", re.M)


def due(today: datetime.date, root: Path | None = None) -> list[dict]:
    """The skills whose version in use was last checked too long ago, with what to read again."""
    out = []
    for folder in build_skills.skill_folders(root):
        build_skills.read_skill(folder)  # a broken skill stops here with a plain message
        meta = json.loads((folder / "skill.json").read_text(encoding="utf-8"))
        v = next(x for x in meta["versions"] if x["version"] == meta["current"])
        checked = datetime.date.fromisoformat(v["rules_checked"])
        if (today - checked).days >= v["check_every_days"]:
            out.append({"key": folder.name, "name": meta["name"], "version": v["version"], "checked": checked.isoformat(),
                        "sources": v["sources"], "watch": v.get("watch", [])})
    return out


def marker(skill: dict) -> str:
    """What makes an item findable: the skill and the day of the check that ran out."""
    return f"(skill-rules {skill['key']} {skill['checked']})"


def item(number: int, skill: dict, today: datetime.date) -> str:
    lines = [
        f"{number}. **Read the rules of the {skill['name']} skill again** {marker(skill)}",
        f"   - Written by sticks-server `scripts/skills_due.py` on {today.isoformat()}: its rules were last checked on {skill['checked']} (version {skill['version']}).",
        f"   - Read again: {', '.join(skill['sources'])}",
    ]
    lines += [f"   - Look out for: {w}" for w in skill["watch"]]
    lines += [
        "   - Nothing changed: move `rules_checked` in `skills/" + skill["key"] + "/skill.json`. Something changed: a new version, as `skills/README.md` says, and look with",
        "     `GET /internal/skills/made` whether work done with the old one is wrong. It goes live with an engine release, on Ray's yes.",
        "   - Repos: sticks-server. Done when: merged with its tests. Render: no. Status: ready",
    ]
    return "\n".join(lines) + "\n"


def add_items(queue: str, skills: list[dict], today: datetime.date) -> str:
    """The queue with an item for every skill that has none yet. Items go after the last numbered one."""
    for skill in skills:
        if marker(skill) in queue:
            continue
        found = list(ITEM.finditer(queue))
        if not found:
            raise ValueError("the queue has no numbered items: has its layout changed?")
        number = max(int(m.group(1)) for m in found) + 1
        # The last item ends at the next heading, or at the end of the file.
        heading = re.search(r"^## ", queue[found[-1].end():], re.M)
        end = found[-1].end() + heading.start() if heading else len(queue)
        queue = queue[:end].rstrip("\n") + "\n\n" + item(number, skill, today) + ("\n" + queue[end:] if heading else "")
    return queue


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--queue", type=Path)
    ap.add_argument("--today", type=datetime.date.fromisoformat, default=datetime.date.today())
    args = ap.parse_args(argv)
    skills = due(args.today)
    for s in skills:
        print(f"{s['name']} {s['version']}: rules last checked on {s['checked']}, due")
    if not args.queue:
        return 10 if skills else 0
    before = args.queue.read_text(encoding="utf-8")
    after = add_items(before, skills, args.today)
    if after == before:
        print("nothing to add to the queue")
        return 0
    args.queue.write_text(after, encoding="utf-8")
    return 10


if __name__ == "__main__":
    sys.exit(main())
