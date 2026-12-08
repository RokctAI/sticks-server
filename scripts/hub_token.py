"""Puts the pinned @rokct/hub-token (hub-token.pin) into <checkout>/node_modules/@rokct/hub-token.

The package ships its built dist/, so nothing is compiled here. The repo is private: git reads the token
from its own config (CI: url.insteadOf with MONOREPO_PAT; Docker: GIT_CONFIG_* from a BuildKit secret).
"""
from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PIN = ROOT / "hub-token.pin"


def read_pin(path: Path = PIN) -> dict[str, str]:
    out = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def install(checkout: Path, pin: dict[str, str] | None = None) -> Path:
    pin = pin or read_pin()
    dest = checkout / "node_modules" / "@rokct" / "hub-token"
    with tempfile.TemporaryDirectory() as tmp:
        def git(*args: str) -> None:
            subprocess.run(["git", *args], cwd=tmp, check=True, capture_output=True)
        git("init", "-q")
        git("fetch", "-q", "--depth=1", pin["REPO"], pin["COMMIT"])
        git("checkout", "-q", "FETCH_HEAD")
        src = Path(tmp) / pin["PATH_IN_REPO"]
        if dest.exists():
            shutil.rmtree(dest)
        dest.mkdir(parents=True)
        shutil.copyfile(src / "package.json", dest / "package.json")
        shutil.copytree(src / "dist", dest / "dist")
    return dest
