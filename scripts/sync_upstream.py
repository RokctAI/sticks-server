#!/usr/bin/env python3
"""Check upstream (elie222/rakazo) for a newer release tag and test our patch set against it.

Read-only with respect to every remote: it never pushes and never force-pushes. Upstream is read
directly from UPSTREAM_REPO in upstream.pin (no mirror dependency; MIRROR_REPO is optional). It clones the new tag into a temporary folder, applies patches/series on top of it, checks
that every procedure in contracts/used-procedures.txt still exists, collects the upstream
changelog entries since the pin, compares the pinned version with the new one by area (mobile, web,
desktop, server, contract, infra...) and writes a report.

Exit codes:
  0   up to date (nothing newer than the pin)
  10  a newer tag exists and everything applies: propose moving the pin
  20  at least one patch does not apply (conflict report written)
  30  the contract check failed (the app calls a procedure that no longer exists)
  40  a newer tag exists but our overlay does not build on it (scripts/build_engine.py fails):
      the pin does NOT move
  2   usage or environment error

On exit 10, 30 or 40 the sync also runs scripts/build_engine.py against the new tag. A build failure
gives 40, except that 30 keeps its priority when both happen. A patch conflict (20) skips the build.

Usage:
  python scripts/sync_upstream.py [--report report.md] [--write-pin] [--tag vX.Y.Z]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import shutil
import os
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path
from string import Template

ROOT = Path(__file__).resolve().parent.parent
TAG_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")


# ---- small pure helpers (tested in tests/test_sync.py) -------------------------------------


def read_pin(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        out[key.strip()] = value.strip()
    return out


def parse_series(text: str) -> list[str]:
    return [l.strip() for l in text.splitlines() if l.strip() and not l.strip().startswith("#")]


# The Sticks app records the upstream release it has caught up with in its own version.json ("ui_parity": "vX.Y.Z").
# The pin may only move to a release the app has reached. Read with GH_TOKEN (the app repo is private);
# any failure reads as "not reviewed", so the pin never moves on a guess.
PARITY_REPO, PARITY_PATH, PARITY_REF = "RokctAI/sticks", "version.json", "main"


def parse_parity(text: str) -> str:
    """The manifest's top-level "ui_parity" field, when it is a release tag; otherwise ""."""
    try:
        value = json.loads(text).get("ui_parity", "")
    except (ValueError, AttributeError):
        return ""
    return value if isinstance(value, str) and re.fullmatch(r"v\d+\.\d+\.\d+", value) else ""


def reviewed_tag(path: Path | None = None) -> str:
    """The upstream release the Sticks app has caught up with, or "" when it cannot be read."""
    local = path or (Path(os.environ["STICKS_PARITY_FILE"]) if os.environ.get("STICKS_PARITY_FILE") else None)
    if local is not None:
        return parse_parity(local.read_text(encoding="utf-8")) if local.is_file() else ""
    url = f"https://api.github.com/repos/{PARITY_REPO}/contents/{PARITY_PATH}?ref={PARITY_REF}"
    headers = {"Accept": "application/vnd.github.raw", "User-Agent": "sticks-server-ci"}
    token = os.environ.get("GH_TOKEN", "")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=20) as r:
            return parse_parity(r.read().decode("utf-8"))
    except Exception:
        return ""


UPSTREAM_PR_RE = re.compile(r"^Upstream:\s*([\w.-]+/[\w.-]+)#(\d+)\s*$", re.MULTILINE)


def upstream_pr(patch_text: str) -> tuple[str, int] | None:
    """The upstream PR a patch was copied from, from its header line `Upstream: owner/repo#N`.

    Only the header (the text before the first `diff --git`) counts; our own patches have no such line.
    """
    head = patch_text.split("\ndiff --git ", 1)[0] if not patch_text.startswith("diff --git ") else ""
    m = UPSTREAM_PR_RE.search(head)
    return (m.group(1), int(m.group(2))) if m else None


def carried_prs(patches_dir: Path, series: list[str]) -> list[tuple[str, str, int]]:
    """(patch file, repo, PR number) for every patch in the series copied from an upstream PR."""
    out = []
    for name in series:
        p = patches_dir / name
        found = upstream_pr(p.read_text(encoding="utf-8", errors="replace")) if p.is_file() else None
        if found:
            out.append((name, found[0], found[1]))
    return out


def github_json(path: str) -> dict | None:
    """GET a public GitHub API path; None when it cannot be read."""
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "sticks-server-ci"}
    token = os.environ.get("GH_TOKEN", "")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        with urllib.request.urlopen(urllib.request.Request(f"https://api.github.com/{path}", headers=headers),
                                    timeout=20) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def pr_status(repo: str, pr: int, tag: str, fetch=github_json) -> str:
    """Where an upstream PR stands for `tag`: in_tag, merged_not_released, open, closed_unmerged or unknown.

    in_tag means the PR's merge commit is part of the tag, so the tag already holds the change.
    """
    data = fetch(f"repos/{repo}/pulls/{pr}")
    if not data:
        return "unknown"
    if data.get("merged_at") and data.get("merge_commit_sha"):
        cmp = fetch(f"repos/{repo}/compare/{data['merge_commit_sha']}...{tag}")
        if not cmp:
            return "unknown"
        return "in_tag" if cmp.get("status") in ("ahead", "identical") else "merged_not_released"
    return "open" if data.get("state") == "open" else "closed_unmerged"


PR_STATUS_TEXT = {
    "in_tag": "is in `{tag}`: our copy is dropped when the pin moves to `{tag}`",
    "merged_not_released": "is merged upstream but not in a release yet: keep our copy",
    "open": "is still open upstream: keep our copy",
    "closed_unmerged": "was CLOSED WITHOUT MERGING upstream: decide whether to keep our copy",
    "unknown": "could not be checked (GitHub API unreadable): keep our copy",
}


def format_carried(rows: list[tuple[str, str, int, str]], tag: str) -> str:
    if not rows:
        return "None: no patch names an upstream PR (`Upstream: owner/repo#N`)."
    return "\n".join(f"- `{name}` from {repo}#{pr} {PR_STATUS_TEXT[status].format(tag=tag)}"
                     for name, repo, pr, status in rows)


def drop_patches(patches_dir: Path, names: list[str]) -> None:
    """Remove patches upstream now holds: their series lines and their files."""
    series_file = patches_dir / "series"
    lines = series_file.read_text(encoding="utf-8").splitlines()
    series_file.write_text("\n".join(l for l in lines if l.strip() not in names) + "\n", newline="\n")
    for name in names:
        (patches_dir / name).unlink(missing_ok=True)


def app_reviewed_for(tag: str, path: Path | None = None) -> bool:
    """The pin may move to `tag` only once the app has caught up with that release or a later one."""
    want, have = tag_key(tag), tag_key(reviewed_tag(path))
    return want is not None and have is not None and have >= want


def tag_key(tag: str) -> tuple[int, int, int] | None:
    m = TAG_RE.match(tag)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else None


def newest_tag(ls_remote_output: str) -> str | None:
    best: tuple[tuple[int, int, int], str] | None = None
    for line in ls_remote_output.splitlines():
        parts = line.split()
        if len(parts) != 2 or not parts[1].startswith("refs/tags/"):
            continue
        tag = parts[1][len("refs/tags/"):]
        key = tag_key(tag)
        if key and (best is None or key > best[0]):
            best = (key, tag)
    return best[1] if best else None


def used_procedures(text: str) -> list[str]:
    return [l.strip() for l in text.splitlines() if l.strip() and not l.strip().startswith("#")]


def contract_source(checkout: Path) -> str:
    """The contract router's text: rpc.ts up to v0.11.0, then (from v0.12) the per-area files it was split into."""
    src = checkout / "packages" / "contracts" / "src"
    rpc = src / "rpc.ts"
    if rpc.is_file():
        return rpc.read_text()
    if not src.is_dir():
        return ""
    files = sorted(p for p in src.rglob("*.ts") if not p.name.endswith(".test.ts"))
    return "\n".join(p.read_text() for p in files)


def contract_procedures(rpc_ts: str) -> set[str]:
    """Procedure names as group/name from upstream's contract router (packages/contracts/src/rpc.ts).

    The router is an object of groups ("  bots: {") holding procedures ("    list: oc...").
    """
    group: str | None = None
    out: set[str] = set()
    for line in rpc_ts.splitlines():
        m = re.match(r"^  (\w+): \{\s*$", line)
        if m:
            group = m.group(1)
            continue
        if re.match(r"^  \},?\s*$", line):
            group = None
            continue
        m = re.match(r"^    (\w+): oc\b", line)
        if m and group:
            out.add(f"{group}/{m.group(1)}")
    return out


def changelog_since(changelog: str, pinned_tag: str, new_tag: str, keep=("Changed", "Removed", "Fixed")) -> str:
    """Bullets under the chosen headings for versions after the pin up to the new tag."""
    lo, hi = tag_key(pinned_tag), tag_key(new_tag)
    if not lo or not hi:
        return "(could not read versions)"
    out: list[str] = []
    version: tuple[int, int, int] | None = None
    heading = ""
    for line in changelog.splitlines():
        m = re.match(r"^## \[(\d+)\.(\d+)\.(\d+)\]", line)
        if m:
            version = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
            heading = ""
            if lo < version <= hi:
                out.append(f"\n**{m.group(1)}.{m.group(2)}.{m.group(3)}**")
            continue
        if line.startswith("## "):  # [Unreleased] or others
            version = None
            continue
        if version is None or not (lo < version <= hi):
            continue
        h = re.match(r"^### (\w+)", line)
        if h:
            heading = h.group(1)
            if heading in keep:
                out.append(f"_{heading}_")
            continue
        if heading in keep and line.startswith("- "):
            out.append(line[:300])
    return "\n".join(out).strip() or "(no entries under those headings)"


# Areas of the upstream repo, first match wins. WATCH areas are the client apps: a change there may be
# worth bringing to our Sticks app by hand, so the report calls them out.
AREAS: list[tuple[str, tuple[str, ...], bool]] = [
    ("Mobile app", ("apps/mobile/",), True),
    ("Web app", ("apps/web/", "packages/ui-web/", "packages/chat-ui/", "packages/ui-tokens/", "packages/page-kit/"), True),
    ("Desktop app", ("apps/desktop/",), True),
    ("API contract (what our app calls)", ("packages/contracts/",), False),
    (
        "Server (api, worker, adapters, core, db, auth, memory)",
        (
            "apps/api/", "apps/worker/", "packages/adapters/", "packages/adapter-kit/", "packages/core/",
            "packages/db/", "packages/auth/", "packages/memory/", "packages/logging/",
        ),
        False,
    ),
    ("Infra and deploy", ("infra/",), False),
    ("Website", ("apps/www/",), False),
    ("Tests and tooling", ("packages/testkit/",), False),
    ("Docs", ("docs/", "README", "CHANGELOG", "VISION"), False),
]


def area_of(path: str) -> str:
    for label, prefixes, _watch in AREAS:
        if path.startswith(prefixes):
            return label
    return "Other"


def summarize_diff(numstat: str) -> dict[str, dict]:
    """Group `git diff --numstat` output by area: file list, added and removed lines."""
    out: dict[str, dict] = {}
    for line in numstat.splitlines():
        parts = line.split("\t")
        if len(parts) != 3:
            continue
        add, rem, path = parts
        a = out.setdefault(area_of(path), {"files": [], "added": 0, "removed": 0})
        a["files"].append(path)
        a["added"] += int(add) if add.isdigit() else 0
        a["removed"] += int(rem) if rem.isdigit() else 0
    return out


def is_noise(path: str) -> bool:
    """Tests and translation files: counted in the table, left out of the file list."""
    return path.endswith((".po", ".test.ts", ".test.tsx", ".test.js", ".spec.ts")) or "/e2e/" in path


def format_changes(summary: dict[str, dict], subjects: dict[str, list[str]] | None = None) -> str:
    """Markdown for the report: a line per area, and details for the watched client apps."""
    if not summary:
        return "No file changes between the two versions."
    order = [a[0] for a in AREAS] + ["Other"]
    watch = {a[0] for a in AREAS if a[2]}
    lines = ["| Area | Files | Added | Removed |", "|---|---|---|---|"]
    for label in order:
        if label in summary:
            v = summary[label]
            mark = " **(check by hand)**" if label in watch else ""
            lines.append(f"| {label}{mark} | {len(v['files'])} | +{v['added']} | -{v['removed']} |")
    changed_watch = [l for l in order if l in watch and l in summary]
    lines.append("")
    if changed_watch:
        lines.append(
            "**CHECK BY HAND: client app code changed (" + ", ".join(changed_watch) + ").** "
            "Decide whether any of it is worth bringing to the Sticks mobile app. "
            "Changed files (first 25 per area; tests and translations left out of the list):"
        )
        for label in changed_watch:
            lines.append(f"\n_{label}_")
            shown = [f for f in summary[label]["files"] if not is_noise(f)]
            lines.extend(f"- `{f}`" for f in shown[:25])
            extra = len(shown) - 25
            if extra > 0:
                lines.append(f"- ...and {extra} more")
            for subj in (subjects or {}).get(label, [])[:15]:
                lines.append(f"  - commit: {subj}")
    else:
        lines.append("No change in the mobile, web or desktop apps.")
    return "\n".join(lines)


# ---- git and network ------------------------------------------------------------------------


def run(cmd: list[str], cwd: Path | None = None, check: bool = True, env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=cwd, text=True, capture_output=True, check=check, env=env)


# Credentials the overlay build must not see. Its pnpm install runs the upstream's and our install scripts, so an
# org token in their environment would be readable by any of them. The token is still used above, to read the app's
# version.json; the build gets a copy of the environment without it.
CREDENTIAL_ENV = ("GH_TOKEN", "GITHUB_TOKEN", "MONOREPO_PAT")


def build_env(environ: dict[str, str] | None = None) -> dict[str, str]:
    """The environment for a build: everything except credentials, and git config that carries one."""
    source = dict(os.environ if environ is None else environ)
    return {k: v for k, v in source.items() if k not in CREDENTIAL_ENV and not k.startswith("GIT_CONFIG_")}


def ls_remote_tags(url: str) -> str:
    r = run(["git", "ls-remote", "--tags", "--refs", url], check=False)
    return r.stdout if r.returncode == 0 else ""


def find_new_tag(pin: dict[str, str]) -> tuple[str | None, str]:
    """Newest release tag from the optional mirror, then UPSTREAM_REPO. Returns (tag, source)."""
    for label, key in (("mirror", "MIRROR_REPO"), ("upstream", "UPSTREAM_REPO")):
        url = pin.get(key)
        if not url:
            continue
        tag = newest_tag(ls_remote_tags(url))
        if tag:
            return tag, f"{label} ({url})"
    return None, "none reachable"


def clone_tag(pin: dict[str, str], tag: str, dest: Path) -> str:
    for key in ("MIRROR_REPO", "UPSTREAM_REPO"):
        url = pin.get(key)
        if not url:
            continue
        r = run(["git", "clone", "--depth", "1", "--branch", tag, url, str(dest)], check=False)
        if r.returncode == 0:
            return url
        shutil.rmtree(dest, ignore_errors=True)
    raise RuntimeError(f"could not clone tag {tag} from upstream")


def apply_patches(checkout: Path, patches_dir: Path, series: list[str]) -> tuple[list[str], list[str]]:
    """Apply in order. Returns (applied, problems). Stops at the first patch that does not apply."""
    applied: list[str] = []
    problems: list[str] = []
    for i, name in enumerate(series):
        patch = (patches_dir / name).resolve()
        if not patch.is_file():
            problems.append(f"`{name}`: file listed in series but missing")
            problems.extend(f"`{n}`: not tried" for n in series[i + 1:])
            break
        r = run(["git", "apply", "--check", str(patch)], cwd=checkout, check=False)
        if r.returncode == 0:
            run(["git", "apply", str(patch)], cwd=checkout)
            applied.append(name)
            continue
        # Explain: which hunks fail (apply into a scratch copy with --reject).
        scratch = Path(tempfile.mkdtemp(prefix="sync-reject-"))
        try:
            shutil.copytree(checkout, scratch / "co", symlinks=True)
            rr = run(["git", "apply", "--reject", str(patch)], cwd=scratch / "co", check=False)
            detail = "\n".join((rr.stderr or "").splitlines()[:25])
        finally:
            shutil.rmtree(scratch, ignore_errors=True)
        problems.append(f"`{name}` does not apply:\n```\n{detail}\n```")
        problems.extend(f"`{n}`: not tried (after a failed patch)" for n in series[i + 1:])
        break
    return applied, problems


def compare_versions(checkout: Path, old_tag: str, new_tag: str) -> str:
    """Which parts of upstream changed between the pinned tag and the new tag (best effort)."""
    try:
        r = run(["git", "fetch", "--depth=1", "origin", f"refs/tags/{old_tag}:refs/tags/{old_tag}"], cwd=checkout, check=False)
        if r.returncode != 0:
            return f"(could not fetch the pinned tag `{old_tag}` to compare: {r.stderr.strip()[:200]})"
        numstat = run(["git", "diff", "--numstat", old_tag, new_tag], cwd=checkout).stdout
        summary = summarize_diff(numstat)
        subjects: dict[str, list[str]] = {}
        # Commit subjects since the pin, if the host lets us fetch just that range.
        d = run(
            ["git", "fetch", f"--shallow-exclude={old_tag}", "origin", f"refs/tags/{new_tag}:refs/tags/{new_tag}"],
            cwd=checkout,
            check=False,
        )
        if d.returncode == 0:
            for label, prefixes, watch in AREAS:
                if watch and label in summary:
                    log = run(
                        ["git", "log", "--format=%s", f"{old_tag}..{new_tag}", "--", *[p.rstrip("/") for p in prefixes]],
                        cwd=checkout,
                        check=False,
                    ).stdout
                    subjects[label] = [l for l in log.splitlines() if l][:15]
        return format_changes(summary, subjects)
    except Exception as exc:  # a failed comparison must not hide the rest of the report
        return f"(comparison failed: {exc})"


# Database roles (spec 8.2, item 6). Upstream's migrations create a server-wide role and grant to it;
# on our shared Postgres a new one of these needs a human look before the pin moves.
MIGRATIONS_DIR = "packages/db/prisma/migrations/"
ROLE_PATTERNS = (
    re.compile(r"\bCREATE\s+ROLE\b", re.I),
    re.compile(r"\bGRANT\b.*?\bTO\b", re.I | re.S),
    re.compile(r"rakazo_app", re.I),
)


def risky_statements(sql: str) -> list[str]:
    """SQL statements (split on ';') that create a role, grant to one, or mention rakazo_app."""
    out: list[str] = []
    for stmt in sql.split(";"):
        if any(p.search(stmt) for p in ROLE_PATTERNS):
            out.append(" ".join(stmt.split())[:200])
    return out


def role_report(added: dict[str, str]) -> list[tuple[str, list[str]]]:
    """added: migration path -> SQL text, for migrations added in the range. Returns the risky ones."""
    hits: list[tuple[str, list[str]]] = []
    for path in sorted(added):
        found = risky_statements(added[path])
        if found:
            hits.append((path, found))
    return hits


def format_role_report(hits: list[tuple[str, list[str]]]) -> str:
    if not hits:
        return "No migration added in this range creates a role, grants to one, or mentions `rakazo_app`."
    lines = ["Added migrations that need a human look before the pin moves (spec 8.2, item 6):"]
    for path, stmts in hits:
        lines.append(f"\n- `{path}`")
        lines.extend(f"  - `{s}`" for s in stmts[:10])
        if len(stmts) > 10:
            lines.append(f"  - ...and {len(stmts) - 10} more")
    return "\n".join(lines)


def added_migrations(checkout: Path, old_tag: str, new_tag: str) -> dict[str, str]:
    """SQL of every migration added between the two tags (both are in the shallow checkout)."""
    f = run(["git", "fetch", "--depth=1", "origin", f"refs/tags/{old_tag}:refs/tags/{old_tag}"],
            cwd=checkout, check=False)
    if f.returncode != 0:
        raise RuntimeError(f"could not fetch the pinned tag {old_tag}")
    names = run(["git", "diff", "--name-only", "--diff-filter=A", old_tag, new_tag, "--", MIGRATIONS_DIR],
                cwd=checkout).stdout.splitlines()
    return {n: run(["git", "show", f"{new_tag}:{n}"], cwd=checkout).stdout for n in names if n.endswith(".sql")}


def image_digest(image: str, tag: str) -> str:
    """Best effort: manifest digest of an image tag on ghcr.io (anonymous read). '' on any failure."""
    try:
        repo = image.split("ghcr.io/", 1)[1]
        with urllib.request.urlopen(f"https://ghcr.io/token?scope=repository:{repo}:pull", timeout=20) as r:
            token = json.load(r)["token"]
        req = urllib.request.Request(
            f"https://ghcr.io/v2/{repo}/manifests/{tag}",
            method="HEAD",
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.oci.image.index.v1+json, "
                "application/vnd.docker.distribution.manifest.list.v2+json, "
                "application/vnd.oci.image.manifest.v1+json",
            },
        )
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.headers.get("docker-content-digest", "")
    except Exception:
        return ""


EXIT_ENGINE_BROKEN = 40


def engine_outcome(build_rc: int) -> int | None:
    """Sync exit code for a scripts/build_engine.py result; None means our overlay builds on the new tag.

    Exit 3 from the build is a patch that does not apply (the sync reports that as 20). Any other
    failure means our overlay no longer builds (40), including the build refusing to run, because the
    workflow sets up node and corepack itself; the report shows the build output either way.
    """
    if build_rc == 0:
        return None
    if build_rc == 3:
        return 20
    return EXIT_ENGINE_BROKEN


def build_overlay(tag: str, workdir: Path, skip: list[str] | None = None) -> tuple[int, str]:
    """Run scripts/build_engine.py against `tag` in a fresh folder. Returns (exit code, report text)."""
    script = ROOT / "scripts" / "build_engine.py"
    cmd = [sys.executable, str(script), "--workdir", str(workdir), "--tag", tag]
    for name in skip or []:
        cmd += ["--skip-patch", name]
    r = run(cmd, check=False, env=build_env())
    lines = (r.stdout + r.stderr).strip().splitlines()
    tail = "\n".join(lines[-60:]) or "(no output)"
    return r.returncode, f"The build of `{tag}` exited {r.returncode} (0 = builds, typechecks and overlay tests pass).\n\n```\n{tail}\n```"


def write_pin(path: Path, pin: dict[str, str], tag: str, commit: str) -> None:
    pin = dict(pin)
    pin["TAG"], pin["COMMIT"] = tag, commit
    pin["APP_IMAGE_DIGEST"] = image_digest(pin.get("APP_IMAGE", ""), tag)
    pin["COMPUTER_IMAGE_DIGEST"] = image_digest(pin.get("COMPUTER_IMAGE", ""), tag)
    missing = [k for k in ("APP_IMAGE_DIGEST", "COMPUTER_IMAGE_DIGEST") if not pin[k]]
    if missing:  # never write a pin that falls back to a movable tag
        raise RuntimeError(f"no image digest found for {tag} ({', '.join(missing)}); not writing the pin")
    header = [l for l in path.read_text().splitlines() if l.startswith("#")]
    body = [f"{k}={v}" for k, v in pin.items()]
    path.write_text("\n".join(header + body) + "\n", newline="\n")  # LF always, also on Windows


# ---- main -----------------------------------------------------------------------------------


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--report", help="write the markdown report here (default: stdout)")
    ap.add_argument("--write-pin", action="store_true", help="on exit 10, rewrite upstream.pin to the new tag")
    ap.add_argument("--tag", help="test this tag instead of the newest one")
    args = ap.parse_args()

    if args.tag and not tag_key(args.tag):
        print(f"--tag {args.tag!r} is not a release tag like v0.9.0", file=sys.stderr)
        return 2
    pin = read_pin(ROOT / "upstream.pin")
    pinned = pin.get("TAG", "")
    if not tag_key(pinned):
        print("upstream.pin has no valid TAG", file=sys.stderr)
        return 2
    new_tag, source = (args.tag, "--tag") if args.tag else find_new_tag(pin)
    if not new_tag:
        print("no release tag reachable on upstream", file=sys.stderr)
        return 2

    values = {
        "pinned_tag": pinned,
        "new_tag": new_tag,
        "source": source,
        "date": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
    }
    series = parse_series((ROOT / "patches" / "series").read_text())
    carried = [(n, r, p, pr_status(r, p, new_tag)) for n, r, p in carried_prs(ROOT / "patches", series)]
    values["carried"] = format_carried(carried, new_tag)
    in_new_tag = [n for n, _, _, status in carried if status == "in_tag"]
    if tag_key(new_tag) <= tag_key(pinned):
        values.update(status="UP TO DATE", result="Nothing newer than the pin.", patches="-", contract="-",
                      changelog="-", changes="-", next_steps="Nothing to do.")
        emit(values, args.report)
        return 0

    work = Path(tempfile.mkdtemp(prefix="sync-upstream-"))
    code = 10
    try:
        checkout = work / "up"
        clone_tag(pin, new_tag, checkout)
        commit = run(["git", "rev-parse", "HEAD"], cwd=checkout).stdout.strip()

        # A patch copied from an upstream PR that the new tag already holds is not applied on it.
        applied, problems = apply_patches(checkout, ROOT / "patches", [n for n in series if n not in in_new_tag])
        if problems:
            code = 20
            patches_txt = "\n".join([f"Applied: {', '.join(applied) or 'none'}", ""] + problems)
        else:
            patches_txt = f"All {len(applied)} patch(es) apply." if applied else "No patches (stock upstream)."

        used = used_procedures((ROOT / "contracts" / "used-procedures.txt").read_text())
        rpc_text = contract_source(checkout)
        if rpc_text:
            have = contract_procedures(rpc_text)
            missing = [u for u in used if u not in have]
            if missing:
                code = 30 if code == 10 else code
                contract_txt = "Missing in the new tag (the app would break):\n" + "\n".join(f"- {m}" for m in missing)
            else:
                contract_txt = f"All {len(used)} procedures the app calls still exist."
        else:
            code = 30 if code == 10 else code
            contract_txt = "No contract router found under packages/contracts/src: upstream moved its contract; check by hand."

        changes = compare_versions(checkout, pinned, new_tag)

        engine_txt = "Not built: a patch does not apply, so there is no overlay build to check."
        if code != 20:
            build_rc, engine_txt = build_overlay(new_tag, work / "engine", in_new_tag)
            outcome = engine_outcome(build_rc)
            if outcome is not None and code == 10:  # a contract break (30) already says more, so it keeps priority
                code = outcome

        try:
            db_roles = format_role_report(role_report(added_migrations(checkout, pinned, new_tag)))
        except Exception as exc:  # reported, never changes the exit code
            db_roles = f"(could not read the migrations: {exc}). Check `{MIGRATIONS_DIR}` by hand."

        cl = checkout / "CHANGELOG.md"
        changelog = changelog_since(cl.read_text(), pinned, new_tag) if cl.is_file() else "(no CHANGELOG.md)"

        if code == 10:
            status, result = "NEWER TAG READY", f"`{new_tag}` is newer than `{pinned}` and our patches and contract check pass."
            steps = "Open a DRAFT PR moving the pin (the robot does this), test on a test instance, then let the gatekeeper review."
            if args.write_pin and not app_reviewed_for(new_tag):
                code = 2
                status, result = "NOT READY", (
                    f"`{new_tag}` passes our checks but the pin was NOT written: the Sticks app is not yet marked "
                    f"updated for it (its version.json \"ui_parity\" is `{reviewed_tag() or 'unreadable'}`)."
                )
                steps = ("Read the upstream apps report (Upstream apps changes workflow), update the Sticks app, and set "
                         f"\"upstream\": \"{new_tag}\" in {PARITY_REPO}:{PARITY_PATH} in that app PR; then re-run.")
            elif args.write_pin:
                try:
                    write_pin(ROOT / "upstream.pin", pin, new_tag, commit)
                    if in_new_tag:
                        drop_patches(ROOT / "patches", in_new_tag)
                        result += f" Dropped, because `{new_tag}` holds them: {', '.join(in_new_tag)}."
                except RuntimeError as exc:
                    code = 2
                    status, result = "NOT READY", f"`{new_tag}` passes our checks but the pin was NOT written: {exc}."
                    steps = ("Upstream may not have published images for this tag yet. Wait and re-run; "
                             "the pin only moves with image digests.")
        elif code == 20:
            status, result = "CONFLICT", f"`{new_tag}` is newer but at least one patch does not apply. The pin does NOT move."
            steps = "Rebase the failing patch on the new tag by hand (or drop it if upstream took the change), update patches/, re-run."
        elif code == EXIT_ENGINE_BROKEN:
            status, result = "ENGINE BROKEN", (f"`{new_tag}` is newer and our patches and contract check pass, but our overlay "
                                               "does not build on it. The pin does NOT move.")
            steps = ("Fix the overlay code (or the patch that feeds it) so it builds on the new tag, in a PR, then re-run. "
                     "The build output is in the section below.")
        else:
            status, result = "CONTRACT BREAK", f"`{new_tag}` is newer but the app calls something that no longer exists. The pin does NOT move."
            steps = "Update the Dart client and used-procedures.txt in the same wave, or skip this tag."
        values.update(status=status, result=result, patches=patches_txt, contract=contract_txt,
                      changelog=changelog, changes=changes, db_roles=db_roles, engine_build=engine_txt,
                      next_steps=steps)
        emit(values, args.report)
        return code
    finally:
        shutil.rmtree(work, ignore_errors=True)


def emit(values: dict[str, str], report: str | None) -> None:
    values.setdefault("db_roles", "-")
    values.setdefault("engine_build", "-")
    values.setdefault("carried", "-")
    text = Template((ROOT / "templates" / "report.md").read_text()).safe_substitute(values)
    if report:
        Path(report).write_text(text)
    else:
        print(text)


if __name__ == "__main__":
    sys.exit(main())
