"""Builds the starter website (site-starters/news) with made-up stories, opens it and looks at every page.

python scripts/try_site_starter.py [--pictures FOLDER] [--print]
Needs Node 20.9 or newer and npm. Works in a temporary folder and leaves nothing behind. --pictures also keeps a
picture of some pages, taken with the Chrome that stands on the machine (CI). --print writes them in the log as well,
because a task's computer can read a job's log and not its files: python scripts/try_site_starter.py --from-log LOG FOLDER
"""
import argparse
import base64
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import build_site_starters as starters  # noqa: E402

PORT = 4317
AT = f"http://127.0.0.1:{PORT}"
STORY = """The price of a pump says little about what it costs to run.

## What we compared

| Pump | Power | Water an hour |
| --- | --- | --- |
| Small | 0.75 kW | 2,400 litres |
| Middle | 1.5 kW | 4,100 litres |

> A bigger pump isn't a faster one when the hole fills slowly.

<script>alert("made up")</script>

## Sources

- [A maker's data sheet](https://example.com/sheet)
"""
DRAWING = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 600"><rect width="900" height="600" fill="#e4ecec"/>
<rect x="200" y="340" width="180" height="160" fill="#0f5e6b"/><rect x="520" y="180" width="180" height="320" fill="#b8622b"/></svg>"""


def post(site, slug, text=STORY, **fields):
    told = {"title": slug, "date": "2027-01-10", "summary": "One line on it.", "topic": "news", "checked": "2027-01-10", **fields}
    head = "\n".join(f"{k}: {v}" for k, v in told.items() if v is not None)
    (site / f"content/posts/{slug}.md").write_text(f"---\n{head}\n---\n{text}", encoding="utf-8")


def settings(site, **more):
    at = site / "content/site.json"
    at.write_text(json.dumps({**json.loads(at.read_text(encoding="utf-8")), **more}), encoding="utf-8")


def put(folder):
    for path, text in starters.starters()["news"].items():
        at = folder / path
        at.parent.mkdir(parents=True, exist_ok=True)
        at.write_text(text, encoding="utf-8", newline="\n")
    (folder / "content/posts").mkdir(exist_ok=True)


def made_up(site):
    settings(site, name="Borehole Weekly", tagline="Water, pumps and prices for people with their own borehole", color="#0f5e6b",
             topics={"prices": "Prices", "how-to": "How to", "news": "News"}, email={"before_at": "desk", "after_at": "example.com"},
             advert={"text": "A pump service in one visit, at a fixed price", "link": "https://example.com", "by": "Example Pumps"})
    (site / "public/pictures").mkdir(parents=True)
    (site / "public/pictures/pump.svg").write_text(DRAWING, encoding="utf-8")
    post(site, "what-a-pump-costs", title="What a borehole pump really costs in a year", date="2027-01-14", topic="prices", by="The newsroom",
         summary="The price on the box is the small part. Power is the large one, and the size you pick decides it.",
         picture="/pictures/pump.svg", picture_alt="Two bars that compare two pumps", picture_from="Borehole Weekly",
         correction="The middle pump uses 1.5 kW, not 2 kW.", corrected_on="2027-01-15")
    post(site, "test-your-water", title="How to test your water at home: three signs to look for", date="2027-01-12", topic="how-to",
         summary="Smell, color and what stays behind in the kettle tell you when to send a sample to a laboratory.")
    post(site, "register-a-borehole", title="Registering a borehole: what the municipality asks", summary="One form, two photos and a map.")
    post(site, "a-fixed-price", title="A fixed price for a pump service", date="2027-01-09", topic="how-to", sponsor="Example Pumps", summary="What is in the service.")


def run(site, *cmd):
    return subprocess.run(cmd, cwd=site, capture_output=True, text=True, env={**os.environ, "NEXT_TELEMETRY_DISABLED": "1"})


def page(path):
    try:
        with urllib.request.urlopen(AT + path, timeout=10) as r:
            return r.status, r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        return e.code, ""


def want(ok, what):
    if not ok:
        raise SystemExit(f"FAILED: {what}")
    print(f"ok: {what}")


def look():
    home = page("/")[1]
    want(all(w in home for w in ("Borehole Weekly", "What a borehole pump really costs", "Sponsored by", "Advert")), "the front page shows the stories, and marks the advert and the paid story")
    story = page("/posts/what-a-pump-costs")[1]
    want("1.5 kW, not 2 kW" in story and "&lt;script&gt;" in story and "<script>alert" not in story, "a story shows its correction, and HTML in it never runs")
    want('rel="sponsored nofollow noopener"' in page("/posts/a-fixed-price")[1].split("<aside")[0], "links in a paid story are marked as paid")
    want("1.5 kW, not 2 kW" in page("/corrections")[1], "the Corrections page lists it")
    want(all("desk@example.com" not in page(p)[1] for p in ("/", "/about", "/privacy", "/advertise", "/corrections")), "no page gives the email address away")
    for path in ("/about", "/privacy", "/advertise", "/topics/how-to", "/sitemap.xml", "/robots.txt", "/feed.xml"):
        want(page(path)[0] == 200, f"{path} opens")
    want(page("/posts/nothing")[0] == 404, "a story that isn't there is a 404")


def pictures(folder):
    chrome = next(filter(None, map(shutil.which, ("google-chrome", "chromium"))), None)
    want(chrome, "there is a Chrome to take pictures with")
    folder.mkdir(parents=True, exist_ok=True)
    for name, path, size in (("home-computer", "/", "1280,1500"), ("story-computer", "/posts/what-a-pump-costs", "1280,1900"), ("home-phone", "/", "500,1700"), ("story-phone", "/posts/what-a-pump-costs", "500,1900")):
        r = subprocess.run([chrome, "--headless=new", "--no-sandbox", "--hide-scrollbars", f"--window-size={size}", f"--screenshot={folder / name}.png", AT + path], capture_output=True, text=True, timeout=60)
        want((folder / f"{name}.png").exists(), f"picture {name} {r.stderr[-200:] if r.returncode else ''}")


def print_pictures(folder):
    for at in sorted(folder.glob("*.png")):
        data = base64.b64encode(at.read_bytes()).decode()
        for i in range(0, len(data), 4000):
            print(f"PICTURE {at.stem} {data[i:i + 4000]}")


def from_log(log, folder):
    folder.mkdir(parents=True, exist_ok=True)
    found = {}
    for name, part in re.findall(r"PICTURE ([a-z-]+) ([A-Za-z0-9+/=]+)", log.read_text(encoding="utf-8")):
        found[name] = found.get(name, "") + part
    for name, data in found.items():
        (folder / f"{name}.png").write_bytes(base64.b64decode(data))
    print(f"{len(found)} pictures: {folder}")


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--pictures", type=pathlib.Path)
    args.add_argument("--print", action="store_true")
    args.add_argument("--from-log", nargs=2, type=pathlib.Path)
    told = args.parse_args()
    if told.from_log:
        return from_log(*told.from_log)
    keep = told.pictures
    with tempfile.TemporaryDirectory() as tmp:
        site = pathlib.Path(tmp)
        put(site)
        r = run(site, "npm", "ci", "--no-audit", "--no-fund")
        want(r.returncode == 0, f"npm ci {r.stderr[-800:] if r.returncode else ''}")
        r = run(site, "npm", "run", "build")
        want(r.returncode == 0, f"it builds as it comes, before there is a story {(r.stdout + r.stderr)[-1500:] if r.returncode else ''}")
        made_up(site)
        r = run(site, "npm", "run", "build")
        want(r.returncode == 0, f"it builds with stories {(r.stdout + r.stderr)[-1500:] if r.returncode else ''}")
        server = subprocess.Popen(["node", "node_modules/next/dist/bin/next", "start", "-p", str(PORT)], cwd=site, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(60):
                try:
                    page("/")
                    break
                except OSError:
                    time.sleep(0.5)
            look()
            if keep:
                pictures(keep.resolve())
                if told.print:
                    print_pictures(keep)
        finally:
            server.terminate()
            server.wait(10)


if __name__ == "__main__":
    main()
