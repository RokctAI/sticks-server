#!/usr/bin/env python3
"""Weekly upstream watch: we stay on the pinned release (Ray 2026-12-12) and only borrow from newer ones.

Reports, for the releases newer than upstream.pin:
  - Security: every changelog "Security" entry, to port as our own patch;
  - Ideas: every changelog "Added" entry, to borrow as our own patch if worth it;
  - Copied upstream PRs: for each patch with an `Upstream: owner/repo#N` header, whether that PR is
    now merged and the first release that ships it (then our copy is dropped at the next move).
It never moves the pin and never changes the repo.

Exit codes: 0 nothing needs a person; 10 something to look at (a security entry, or a copied PR now
merged); 2 upstream could not be read.

Usage: python scripts/upstream_watch.py [--report report.md]
"""
from __future__ import annotations

import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sync_upstream as up  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def newer_tags(ls_remote: str, pinned: str) -> list[str]:
    """Release tags newer than the pin, oldest first."""
    pin_key = up.tag_key(pinned)
    tags = {line.split("refs/tags/")[-1].removesuffix("^{}") for line in ls_remote.splitlines() if "refs/tags/" in line}
    keyed = [(up.tag_key(t), t) for t in tags]
    return [t for k, t in sorted(x for x in keyed if x[0]) if pin_key and k > pin_key]


def first_tag_with(checkout: Path, commit: str, tags: list[str]) -> str | None:
    """The oldest of `tags` whose history holds `commit`."""
    for tag in tags:
        r = subprocess.run(["git", "merge-base", "--is-ancestor", commit, tag], cwd=checkout, capture_output=True)
        if r.returncode == 0:
            return tag
    return None


def copied_pr_lines(rows: list[tuple[str, str, int]], checkout: Path | None, tags: list[str], fetch=up.github_json) -> tuple[list[str], bool]:
    lines, act = [], False
    for name, repo, pr in rows:
        data = fetch(f"repos/{repo}/pulls/{pr}")
        if not data:
            lines.append(f"- `{name}` from {repo}#{pr}: could not be read; keep our copy")
        elif data.get("merged_at"):
            sha = data.get("merge_commit_sha") or ""
            tag = first_tag_with(checkout, sha, tags) if checkout and sha else None
            where = f"ships in `{tag}`" if tag else "not in a release yet"
            lines.append(f"- `{name}` from {repo}#{pr}: MERGED upstream on {data['merged_at'][:10]}, {where}. Drop our copy when we next move.")
            act = True
        elif data.get("state") == "open":
            lines.append(f"- `{name}` from {repo}#{pr}: still open upstream; keep our copy")
        else:
            lines.append(f"- `{name}` from {repo}#{pr}: closed without merging upstream; keep our copy")
    return lines, act


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--report")
    args = ap.parse_args()
    pin = up.read_pin(ROOT / "upstream.pin")
    try:
        tags = newer_tags(up.ls_remote_tags(pin["UPSTREAM_REPO"]), pin["TAG"])
    except Exception as e:  # noqa: BLE001
        print(f"could not list upstream tags: {e}", file=sys.stderr)
        return 2
    series = up.parse_series((ROOT / "patches" / "series").read_text(encoding="utf-8"))
    rows = up.carried_prs(ROOT / "patches", series)
    with tempfile.TemporaryDirectory() as tmp:
        checkout = Path(tmp) / "up"
        r = subprocess.run(["git", "clone", "-q", "--filter=blob:none", pin["UPSTREAM_REPO"], str(checkout)], capture_output=True)
        if r.returncode:
            print("could not clone upstream", file=sys.stderr)
            return 2
        changelog = (checkout / "CHANGELOG.md").read_text(encoding="utf-8") if (checkout / "CHANGELOG.md").is_file() else ""
        newest = tags[-1] if tags else pin["TAG"]
        security = up.changelog_since(changelog, pin["TAG"], newest, keep=("Security",)) if tags else ""
        ideas = up.changelog_since(changelog, pin["TAG"], newest, keep=("Added",)) if tags else ""
        copied, merged = copied_pr_lines(rows, checkout, tags)
    has_security = any(line.startswith("- ") for line in security.splitlines())
    text = "\n".join([
        f"# Upstream watch: we stay on `{pin['TAG']}`",
        "",
        f"Newer releases: {', '.join(tags) or 'none'}. The pin does not move (Ray 2026-12-12); port only what is worth it, as our own patch.",
        "",
        "## Security fixes to port",
        security.strip() or "None.",
        "",
        "## Ideas worth borrowing (Added)",
        ideas.strip() or "None.",
        "",
        "## Upstream PRs we copied",
        "\n".join(copied) or "None.",
        "",
    ])
    print(text)
    if args.report:
        Path(args.report).write_text(text, encoding="utf-8")
    return 10 if (has_security or merged) else 0


if __name__ == "__main__":
    sys.exit(main())
