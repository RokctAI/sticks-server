#!/usr/bin/env python3
"""Run upstream's own test suite on plain upstream and on our engine, and fail on any new difference.

Proves our patches keep upstream's behaviour, except where we changed it on purpose.

Steps:
  1. clone the tag the Sticks app pins into <workdir>/plain, drop the upstream apps our engine never builds
     (build_engine.NOT_BUILT, so their tests are not counted as missing on ours), install, `pnpm run check`,
     `vitest run`;
  2. build our engine into <workdir>/ours with scripts/build_engine.py --no-tests, `vitest run`;
  3. compare test by test. Two kinds are judged: a test that PASSES on plain upstream (so upstream's own
     environment failures never count against us), and a test that plain upstream doesn't have: one of our patches
     brought or renamed it, and nobody else runs it (agent queue item 1158). Our overlay's own tests are not judged
     here: the Engine job runs them, and a failure stops it.

A test that passes on plain and fails on ours is:
  - fine if it is listed in contracts/upstream-test-differences.txt (a change we made on purpose);
  - otherwise re-run once alone. Passing alone = reported as FLAKY UNDER LOAD (not a failure);
    failing alone = a REGRESSION (exit 1).
A test that a patch brings and that fails is treated the same way (OUR OWN PATCH TEST FAILS, exit 1). So is a test file
of a patch that doesn't even load: it has no tests to name, so the file itself is named.
A listed test that now passes on ours is STALE (exit 1): remove its line.

Usage:
  python scripts/upstream_suite.py --workdir <empty or missing folder> [--report report.md]
  python scripts/upstream_suite.py --compare plain.json ours.json   (offline compare, for tests)
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import build_engine  # noqa: E402
import sync_upstream as sync  # noqa: E402
DIFFS = ROOT / "contracts" / "upstream-test-differences.txt"


def read_differences(text: str) -> dict[tuple[str, str], tuple[str, str]]:
    out = {}
    for line in text.splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        parts = [p.strip() for p in line.split(" | ")]
        if len(parts) != 4:
            raise ValueError(f"bad line in {DIFFS.name}: {line}")
        patch, file, name, reason = parts
        out[(file, name)] = (patch, reason)
    return out


# The name a test file itself goes by when it fails without any of its tests failing (it doesn't load, or a hook fails).
WHOLE_FILE = "(the file itself)"
# What a test of ours that nobody has on plain upstream may be besides passed: left out on purpose.
NOT_RUN = ("skipped", "pending", "todo", "disabled")


def results(report: dict, root: str) -> dict[tuple[str, str], str]:
    root = root.rstrip("/") + "/"
    out = {}
    for f in report.get("testResults", []):
        rel = f["name"].replace(root, "", 1)
        for a in f.get("assertionResults", []):
            out[(rel, a["fullName"].replace(root, ""))] = a["status"]
        if f.get("status") == "failed" and not any(a["status"] == "failed" for a in f.get("assertionResults", [])):
            out[(rel, WHOLE_FILE)] = "failed"
    return out


def compare(plain: dict, ours: dict, diffs: dict, overlay: frozenset[str] = frozenset()) -> dict[str, list]:
    """`overlay`: the files our overlay puts in, whose tests the Engine job judges."""
    new_fail = sorted(k for k, s in plain.items() if s == "passed" and ours.get(k) not in ("passed", None) and k not in diffs)
    missing = sorted(k for k, s in plain.items() if s == "passed" and k not in ours and k not in diffs)
    own_fail = sorted(
        k for k, s in ours.items() if k not in plain and s != "passed" and s not in NOT_RUN and k not in diffs and k[0] not in overlay
    )
    stale = sorted(k for k in diffs if ours.get(k) == "passed")
    expected = sorted(k for k in diffs if ours.get(k) not in ("passed", None))
    return {"new_fail": new_fail, "own_fail": own_fail, "missing": missing, "stale": stale, "expected": expected}


def passed_alone(k: tuple[str, str], again: dict) -> bool:
    """Whether a test that failed in the full run passed on its own. A file passed when its tests ran and it didn't fail."""
    if k[1] == WHOLE_FILE:
        return k not in again and any(f == k[0] and s == "passed" for (f, _), s in again.items())
    return again.get(k) == "passed"


def run(cmd: list[str], cwd: Path) -> int:
    print("$", " ".join(cmd), flush=True)
    return subprocess.run(cmd, cwd=cwd).returncode


def vitest(cwd: Path, out: Path, files: list[str] | None = None) -> dict:
    run(["pnpm", "exec", "vitest", "run", *(files or []), "--reporter=json", f"--outputFile={out}"], cwd)
    return json.loads(out.read_text())


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--workdir")
    ap.add_argument("--report")
    ap.add_argument("--compare", nargs=2, metavar=("PLAIN_JSON", "OURS_JSON"))
    args = ap.parse_args()
    diffs = read_differences(DIFFS.read_text())
    overlay = frozenset(build_engine.overlay_files(build_engine.OVERLAY))

    if args.compare:
        p, o = (json.loads(Path(x).read_text()) for x in args.compare)
        plain_root = os.path.commonpath([f["name"] for f in p["testResults"]]) if p["testResults"] else ""
        ours_root = os.path.commonpath([f["name"] for f in o["testResults"]]) if o["testResults"] else ""
        r = compare(results(p, plain_root), results(o, ours_root), diffs, overlay)
        flaky: list = []
    else:
        if not args.workdir:
            ap.error("--workdir is required")
        work = Path(args.workdir).resolve()
        work.mkdir(parents=True, exist_ok=True)
        pin = sync.current_pin()
        plain_dir, ours_dir = work / "plain", work / "ours"
        if run(["git", "clone", "-q", "--depth", "1", "-b", pin["TAG"], pin["UPSTREAM_REPO"], str(plain_dir)], work):
            return 2
        build_engine.remove_not_built(plain_dir)
        for cmd in (["pnpm", "install", "--frozen-lockfile"], ["pnpm", "run", "check"]):
            if run(cmd, plain_dir):
                return 2
        if run([sys.executable, str(ROOT / "scripts" / "build_engine.py"), "--workdir", str(ours_dir), "--no-tests"], ROOT):
            return 2
        up = ours_dir / "up"
        plain = results(vitest(plain_dir, work / "plain.json"), str(plain_dir))
        ours = results(vitest(up, work / "ours.json"), str(up))
        r = compare(plain, ours, diffs, overlay)
        flaky = []
        failed = r["new_fail"] + r["own_fail"]
        if failed:
            again = results(vitest(up, work / "rerun.json", sorted({k[0] for k in failed})), str(up))
            flaky = [k for k in failed if passed_alone(k, again)]
            for key in ("new_fail", "own_fail"):
                r[key] = [k for k in r[key] if k not in flaky]

    lines = ["# Upstream suite on our engine", "",
             f"- Changed on purpose (listed): {len(r['expected'])}",
             f"- Regressions: {len(r['new_fail'])}",
             f"- Tests our patches bring that fail: {len(r['own_fail'])}",
             f"- Missing on ours: {len(r['missing'])}",
             f"- Stale list lines (now pass, remove them): {len(r['stale'])}",
             f"- Flaky under load (failed in the full run, passed alone): {len(flaky)}", ""]
    for title, key in (("Regressions", "new_fail"), ("Our own patch test fails", "own_fail"), ("Missing on ours", "missing"), ("Stale list lines", "stale")):
        for f, n in r[key]:
            lines.append(f"- {title}: {f} | {n}")
    for f, n in flaky:
        lines.append(f"- Flaky under load: {f} | {n}")
    text = "\n".join(lines) + "\n"
    print(text)
    if args.report:
        Path(args.report).write_text(text)
    return 1 if (r["new_fail"] or r["own_fail"] or r["missing"] or r["stale"]) else 0


if __name__ == "__main__":
    sys.exit(main())
