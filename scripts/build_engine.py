#!/usr/bin/env python3
"""Build the engine: upstream at the pinned tag, plus our patches, plus our overlay.

Steps (spec 11.4):
  1. clone the tag the Sticks app pins (its version.json "upstream") into <workdir>/up;
  2. apply patches/series in order (refuse, exit 2, if a patch changes a NOT_BUILT app), then delete the
     upstream apps our server never builds or runs (NOT_BUILT: upstream's web app; Sticks uses its Dart app);
  3. copy overlay/ on top at the same relative paths. Refuse (exit 2) if an overlay file sits under a
     NOT_BUILT app, or if any overlay file would overwrite a file that already exists in upstream;
  4. pnpm install --frozen-lockfile, put @rokct/hub-token (hub-token.pin) in node_modules, then upstream's typecheck (`pnpm run check`). pnpm comes from
     corepack, which reads the version upstream pins in its packageManager field;
  4b. `tsc --noEmit` on each overlay tsconfig.json under apps/ (task 5b): a type error fails the build;
  5. vitest run on our overlay test files only (a temporary config outside this repo).

CI runs this in the Engine job (.github/workflows/ci.yml), after `corepack enable` on Node 24.

Exit codes:
  0   built, typechecked, overlay tests pass (or there are no overlay tests yet)
  1   typecheck or overlay tests failed (our engine code breaks)
  2   refused (overlay collides with upstream, workdir not empty), or the environment is not usable
  3   a patch in patches/series does not apply

Usage:
  python scripts/build_engine.py --workdir <empty or missing folder> [--tag vX.Y.Z]

--tag builds a different release tag than the app's pin (the weekly sync uses it to test a newer tag
before the pin moves). The pin file itself is never changed here.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import hub_token  # noqa: E402
import sync_upstream as up  # noqa: E402  (clone, patch and pin helpers are shared with the weekly sync)

ROOT = Path(__file__).resolve().parent.parent
OVERLAY = ROOT / "overlay"
OVERLAY_DOC = "README.md"  # overlay/README.md documents the folder; it is not copied onto upstream
TEST_GLOBS = ("*.test.ts", "*.test.tsx")

EXIT_OK, EXIT_BROKEN, EXIT_REFUSED, EXIT_PATCH = 0, 1, 2, 3

# Upstream apps our server never builds or runs. Sticks people use our Dart app, never upstream's web app
# (Ray 2026-12-17), so the folder is removed from the checkout before install, and neither a patch nor the
# overlay may put anything back under it.
NOT_BUILT = ("apps/web",)


# ---- pure helpers (tested in tests/test_build_engine.py) ------------------------------------


def overlay_files(overlay_root: Path) -> list[str]:
    """Relative POSIX paths of every file to copy, sorted. The folder's own README is skipped."""
    out = []
    for p in sorted(overlay_root.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(overlay_root).as_posix()
        if rel == OVERLAY_DOC:
            continue
        out.append(rel)
    return out


def collisions(files: list[str], upstream_root: Path) -> list[str]:
    """Overlay files that would overwrite something already in the upstream checkout."""
    return [f for f in files if (upstream_root / f).exists()]


def under_not_built(paths: list[str]) -> list[str]:
    """The paths that sit inside an upstream app our server never builds (NOT_BUILT)."""
    return [p for p in paths if any(p == d or p.startswith(d + "/") for d in NOT_BUILT)]


def touched_files(patch_text: str) -> list[str]:
    """Every path a patch touches (modified, created, deleted or renamed), from its `diff --git` lines."""
    out = []
    for m in re.finditer(r"^diff --git a/(\S+) b/(\S+)$", patch_text, re.M):
        out += [m.group(1)] if m.group(1) == m.group(2) else [m.group(1), m.group(2)]
    return out


def remove_not_built(checkout: Path) -> list[str]:
    """Delete every NOT_BUILT app from the checkout. Returns the folders removed."""
    removed = []
    for rel in NOT_BUILT:
        target = checkout / rel
        if target.exists():
            shutil.rmtree(target)
            removed.append(rel)
    return removed


def chosen_tag(pin_tag: str, override: str | None) -> str:
    """The tag to build: the --tag override when given, otherwise the app's pin."""
    return override or pin_tag


def overlay_typecheck_projects(files: list[str]) -> list[str]:
    """Overlay tsconfig.json files under apps/. Each is typechecked with `tsc --noEmit` (task 5b)."""
    return [f for f in files if f.startswith("apps/") and f.endswith("/tsconfig.json")]


def unexplained_tsc_failure(returncode: int, output: str) -> bool:
    """tsc failed but said nothing we can attribute: no `error TS` line at all (a crash, or a changed format)."""
    return returncode != 0 and "error TS" not in output


def overlay_type_errors(output: str, project_dir: str) -> list[str]:
    """The tsc lines that are ours to fix: errors in files under project_dir, and config-level errors.

    Our overlay imports upstream packages by relative path, and tsc then reports errors inside those
    packages (their own jsx and path settings are not ours). Upstream's `pnpm run check` already covers
    them, so those lines are left out here. Lines are `path(line,col): error TSnnnn: ...` with pretty off.
    """
    prefix = project_dir.replace("\\", "/").rstrip("/") + "/"
    out: list[str] = []
    for line in output.splitlines():
        if "error TS" not in line:
            continue
        m = re.match(r"^(.+?)\(\d+,\d+\): error TS", line)
        if m is None or m.group(1).replace("\\", "/").startswith(prefix):
            out.append(line)
    return out


# ---- Apache-2.0 section 4(b): files we change carry a notice that we changed them ------------
NOTICE_EXTS = {".ts": "//", ".tsx": "//", ".js": "//", ".mjs": "//", ".cjs": "//"}


def patched_files(patch_text: str) -> list[str]:
    """Upstream files a patch modifies (not files it creates or deletes)."""
    out, old = [], None
    for line in patch_text.splitlines():
        if line.startswith("--- "):
            old = line[4:].strip()
        elif line.startswith("+++ ") and old and old != "/dev/null":
            new = line[4:].strip()
            if new != "/dev/null" and new.startswith("b/"):
                out.append(new[2:])
    return out


def with_notice(text: str, patches: list[str]) -> str:
    """Put a one-line modification notice at the top (after a shebang), once."""
    note = "// Modified for Sticks by ROKCT INTELLIGENCE (PTY) LTD; see sticks-server patches " + ", ".join(patches) + ".\n"
    if text.startswith("// Modified for Sticks by"):
        text = text.split("\n", 1)[1] if "\n" in text else ""
    if text.startswith("#!"):
        first, rest = text.split("\n", 1) if "\n" in text else (text, "")
        return first + "\n" + note + rest
    return note + text


def stamp_modified(checkout: Path, patches_dir: Path, applied: list[str]) -> list[str]:
    """Mark every upstream file our patches changed; list them all in STICKS-CHANGES.txt."""
    changed: dict[str, list[str]] = {}
    for name in applied:
        for rel in patched_files((patches_dir / name).read_text(encoding="utf-8")):
            changed.setdefault(rel, []).append(name[:4])
    for rel, names in changed.items():
        path = checkout / rel
        if path.suffix in NOTICE_EXTS and path.is_file():
            path.write_text(with_notice(path.read_text(encoding="utf-8"), names), encoding="utf-8", newline="\n")
    lines = ["Files in this Rakazo release modified for Sticks by ROKCT INTELLIGENCE (PTY) LTD,",
             "with the sticks-server patches that change each one (Apache License 2.0, section 4(b)).", ""]
    lines += [f"{rel}  ({', '.join(n)})" for rel, n in sorted(changed.items())]
    (checkout / "STICKS-CHANGES.txt").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    return sorted(changed)


def overlay_test_files(files: list[str]) -> list[str]:
    return [f for f in files if any(Path(f).match(g) for g in TEST_GLOBS)]


def workdir_ok(path: Path) -> bool:
    """The build works in a folder that does not exist yet, or one that is empty."""
    return not path.exists() or (path.is_dir() and not any(path.iterdir()))


def node_satisfies(version: str, engines: str) -> bool:
    """Check a `vX.Y.Z` node version against a simple engines range: '^24.15.0 || >=26.0.0'."""
    m = re.match(r"v?(\d+)\.(\d+)\.(\d+)", version.strip())
    if not m:
        return False
    cur = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    for alt in (a.strip() for a in engines.split("||")):
        mm = re.match(r"^(\^|>=)\s*(\d+)\.(\d+)\.(\d+)$", alt)
        if not mm:
            continue
        base = (int(mm.group(2)), int(mm.group(3)), int(mm.group(4)))
        if mm.group(1) == ">=" and cur >= base:
            return True
        if mm.group(1) == "^" and cur >= base and cur[0] == base[0]:
            return True
    return False


def upstream_engines_node(package_json_text: str) -> str:
    return json.loads(package_json_text).get("engines", {}).get("node", "")


def vitest_config_text(files: list[str]) -> str:
    """A temporary vitest config that runs only the overlay test files."""
    include = json.dumps(files)
    return (
        'import { defineConfig } from "vitest/config";\n'
        "export default defineConfig({\n"
        '  test: { environment: "node", include: ' + include + ", testTimeout: 30000 },\n"
        "});\n"
    )


# ---- steps ----------------------------------------------------------------------------------


def node_version() -> str:
    r = up.run(["node", "--version"], check=False)
    return r.stdout.strip() if r.returncode == 0 else ""


def step(msg: str) -> None:
    print(f"== {msg}", flush=True)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--workdir", required=True, help="folder to build in (missing or empty)")
    ap.add_argument("--tag", help="build this release tag instead of the app's pin")
    ap.add_argument("--skip-patch", action="append",
                    help="leave out this patch (one copied from an upstream PR the tag already holds); repeatable")
    ap.add_argument("--no-tests", action="store_true",
                    help="skip the overlay tests (the image build: some tests need Docker, and CI's engine job runs them)")
    ap.add_argument("--only", action="append",
                    help="run only overlay test files whose path contains this text (platformstack's platform test); repeatable")
    args = ap.parse_args()

    pin = up.read_pin(ROOT / up.SOURCE_FILE)
    try:
        pin["TAG"] = args.tag or up.pinned_tag()
    except up.PinError as exc:
        print(exc, file=sys.stderr)
        return 2
    tag = chosen_tag(pin["TAG"], args.tag)
    if not up.tag_key(tag):
        print("no valid release tag in the app's pin or --tag", file=sys.stderr)
        return EXIT_REFUSED

    work = Path(args.workdir).resolve()
    if not workdir_ok(work):
        print(f"REFUSED: workdir {work} exists and is not empty", file=sys.stderr)
        return EXIT_REFUSED
    work.mkdir(parents=True, exist_ok=True)

    checkout = work / "up"
    step("clone upstream at the pinned release")
    try:
        up.clone_tag(pin, tag, checkout)
    except RuntimeError as exc:
        print(f"REFUSED: {exc}", file=sys.stderr)
        return EXIT_REFUSED

    step("apply patches/series")
    series = up.parse_series((ROOT / "patches" / "series").read_text(encoding="utf-8"))
    # Patches copied from upstream PRs that this tag already holds (the sync passes them).
    series = [n for n in series if n not in set(args.skip_patch or [])]
    into_web = [f"{n}: {f}" for n in series
                for f in under_not_built(touched_files((ROOT / "patches" / n).read_text(encoding="utf-8")))]
    if into_web:
        print("REFUSED: patches change an upstream app our server never builds (NOT_BUILT):", file=sys.stderr)
        print("\n".join(f"  {x}" for x in into_web), file=sys.stderr)
        return EXIT_REFUSED
    applied, problems = up.apply_patches(checkout, ROOT / "patches", series)
    if problems:
        print("\n".join(problems), file=sys.stderr)
        return EXIT_PATCH
    print(f"applied: {', '.join(applied) or 'none'}")
    stamped = stamp_modified(checkout, ROOT / "patches", applied)
    print(f"modification notices: {len(stamped)} files (STICKS-CHANGES.txt)")

    step(f"remove upstream apps we never build: {', '.join(NOT_BUILT)}")
    print(f"removed: {', '.join(remove_not_built(checkout)) or 'none (already absent)'}")

    overlay_list = overlay_files(OVERLAY) if OVERLAY.is_dir() else []
    step(f"copy overlay ({len(overlay_list)} files)")
    into_web = under_not_built(overlay_list)
    if into_web:
        print("REFUSED: overlay files under an upstream app our server never builds (NOT_BUILT):", file=sys.stderr)
        print("\n".join(f"  {c}" for c in into_web), file=sys.stderr)
        return EXIT_REFUSED
    clash = collisions(overlay_list, checkout)
    if clash:
        print("REFUSED: overlay files would overwrite upstream files:", file=sys.stderr)
        print("\n".join(f"  {c}" for c in clash), file=sys.stderr)
        return EXIT_REFUSED
    for rel in overlay_list:
        dest = checkout / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(OVERLAY / rel, dest)
    # The procedures our app calls, for the overlay routing test (task 6). Test input only, not code.
    contracts = ROOT / "contracts" / "used-procedures.txt"
    if contracts.is_file():
        (checkout / "sticks-contracts").mkdir(exist_ok=True)
        shutil.copyfile(contracts, checkout / "sticks-contracts" / "used-procedures.txt")

    engines = upstream_engines_node((checkout / "package.json").read_text(encoding="utf-8"))
    node_v = node_version()
    if engines and not node_satisfies(node_v, engines):
        print(f"node {node_v or 'not found'} does not satisfy upstream engines '{engines}'", file=sys.stderr)
        return EXIT_REFUSED

    pnpm = shutil.which("pnpm")
    if not pnpm:
        print("pnpm not found; run `corepack enable` first (CI does this)", file=sys.stderr)
        return EXIT_REFUSED

    step("pnpm install --frozen-lockfile")
    r = up.run([pnpm, "install", "--frozen-lockfile"], cwd=checkout, check=False)
    if r.returncode != 0:
        print(r.stdout[-3000:], r.stderr[-3000:], sep="\n", file=sys.stderr)
        return EXIT_BROKEN

    step("@rokct/hub-token at the commit in hub-token.pin")
    try:
        hub_token.install(checkout)
    except Exception as exc:  # noqa: BLE001  (git or copy failed; the message says which)
        print(f"could not fetch @rokct/hub-token: {exc}", file=sys.stderr)
        return EXIT_REFUSED

    step("upstream typecheck: pnpm run check")
    r = up.run([pnpm, "run", "check"], cwd=checkout, check=False)
    print(r.stdout[-1500:])
    if r.returncode != 0:
        print(r.stderr[-3000:], file=sys.stderr)
        return EXIT_BROKEN

    for project in overlay_typecheck_projects(overlay_list):
        step(f"overlay typecheck: tsc --noEmit -p {project}")
        r = up.run([pnpm, "exec", "tsc", "--noEmit", "--pretty", "false", "-p", project], cwd=checkout, check=False)
        output = r.stdout + "\n" + r.stderr
        ours = overlay_type_errors(output, str(Path(project).parent))
        if ours:
            print("type errors in our overlay code:", file=sys.stderr)
            print("\n".join(ours[:200]), file=sys.stderr)
            return EXIT_BROKEN
        if unexplained_tsc_failure(r.returncode, output):
            print("tsc exited non-zero but printed no `error TS` line; failing rather than guessing",
                  file=sys.stderr)
            print(output[-3000:], file=sys.stderr)
            return EXIT_BROKEN
        if r.returncode != 0:
            print("tsc reports errors only inside upstream packages our code imports; upstream's check covers them")

    tests = overlay_test_files(overlay_list)
    if args.only:
        tests = [t for t in tests if any(o in str(t) for o in args.only)]
    if args.no_tests:
        step("overlay tests: skipped (--no-tests)")
        return EXIT_OK
    if not tests:
        step("overlay tests: none yet, nothing to run")
        return EXIT_OK
    step(f"vitest run on {len(tests)} overlay test file(s)")
    (checkout / "vitest.overlay.config.mjs").write_text(vitest_config_text(tests), encoding="utf-8", newline="\n")
    r = up.run([pnpm, "exec", "vitest", "run", "--config", "vitest.overlay.config.mjs"], cwd=checkout, check=False)
    print(r.stdout[-3000:])
    if r.returncode != 0:
        # Every failure, not only the last few: the first one is often the cause of the rest.
        print(r.stderr[-40000:], file=sys.stderr)
        return EXIT_BROKEN
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
