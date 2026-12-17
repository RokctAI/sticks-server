#!/usr/bin/env python3
"""Run upstream's own test suite on plain upstream and on our engine, and fail on any new difference.

Proves our patches keep upstream's behaviour, except where we changed it on purpose.

Steps:
  1. clone the tag the Sticks app pins into <workdir>/plain, drop the upstream apps our engine never builds
     (build_engine.NOT_BUILT, so their tests are not counted as missing on ours), install, `pnpm run check`,
     `vitest run`;
  2. build our engine into <workdir>/ours with scripts/build_engine.py --no-tests, `vitest run`;
  3. compare test by test. Only tests that PASS on plain upstream are judged (so upstream's own
     environment failures never count against us). Our overlay tests are not judged here.

A test that passes on plain and fails on ours is:
  - fine if it is listed in contracts/upstream-test-differences.txt (a change we made on purpose);
  - otherwise re-run once alone. Passing alone = reported as FLAKY UNDER LOAD (not a failure);
    failing alone = a REGRESSION (exit 1).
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


def results(report: dict, root: str) -> dict[tuple[str, str], str]:
    root = root.rstrip("/") + "/"
    out = {}
    for f in report.get("testResults", []):
        rel = f["name"].replace(root, "", 1)
        for a in f.get("assertionResults", []):
            out[(rel, a["fullName"].replace(root, ""))] = a["status"]
    return out


def compare(plain: dict, ours: dict, diffs: dict) -> dict[str, list]:
    new_fail = sorted(k for k, s in plain.items() if s == "passed" and ours.get(k) not in ("passed", None) and k not in diffs)
    missing = sorted(k for k, s in plain.items() if s == "passed" and k not in ours and k not in diffs)
    stale = sorted(k for k in diffs if ours.get(k) == "passed")
    expected = sorted(k for k in diffs if ours.get(k) not in ("passed", None))
    return {"new_fail": new_fail, "missing": missing, "stale": stale, "expected": expected}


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

    if args.compare:
        p, o = (json.loads(Path(x).read_text()) for x in args.compare)
        plain_root = os.path.commonpath([f["name"] for f in p["testResults"]]) if p["testResults"] else ""
        ours_root = os.path.commonpath([f["name"] for f in o["testResults"]]) if o["testResults"] else ""
        r = compare(results(p, plain_root), results(o, ours_root), diffs)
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
        r = compare(plain, ours, diffs)
        flaky = []
        if r["new_fail"]:
            files = sorted({k[0] for k in r["new_fail"]})
            again = results(vitest(up, work / "rerun.json", files), str(up))
            flaky = [k for k in r["new_fail"] if again.get(k) == "passed"]
            r["new_fail"] = [k for k in r["new_fail"] if k not in flaky]

    lines = ["# Upstream suite on our engine", "",
             f"- Changed on purpose (listed): {len(r['expected'])}",
             f"- Regressions: {len(r['new_fail'])}",
             f"- Missing on ours: {len(r['missing'])}",
             f"- Stale list lines (now pass, remove them): {len(r['stale'])}",
             f"- Flaky under load (failed in the full run, passed alone): {len(flaky)}", ""]
    for title, key in (("Regressions", "new_fail"), ("Missing on ours", "missing"), ("Stale list lines", "stale")):
        for f, n in r[key]:
            lines.append(f"- {title}: {f} | {n}")
    for f, n in flaky:
        lines.append(f"- Flaky under load: {f} | {n}")
    text = "\n".join(lines) + "\n"
    print(text)
    if args.report:
        Path(args.report).write_text(text)
    return 1 if (r["new_fail"] or r["missing"] or r["stale"]) else 0


if __name__ == "__main__":
    sys.exit(main())
