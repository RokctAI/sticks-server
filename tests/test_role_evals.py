"""Role training tests (roles/evals/*.json).

Offline (always): every standard role has a training pack and an eval set; every set has push-back cases with
pressure turns; the generated engine file matches roles/*.md; the "uncalculated number" check works.

Live (only when GROQ_API_KEY is set, like test_live_groq_tool_use.py): each case is played against a model that
is given the role's real instructions (default block + role block) and a calculate tool. A judge call scores the
reply against the case's must / must_not points. A reply that states a number it worked out without calling
calculate fails on its own, whatever the judge says (Ray 2026-12-04: a Stick reaches for the calculator every time).
ROLE_EVAL_MODEL chooses the model (default: the first of PREFERRED that Groq serves); ROLE_EVAL_ROLES (comma list of file names) to run a subset.
"""

import json
import os
import pathlib
import re
import unittest
import time
import urllib.error
import urllib.request
from decimal import Decimal, ROUND_HALF_UP

from scripts import build_role_packs

ROOT = pathlib.Path(__file__).resolve().parent.parent
ROLES = ROOT / "roles"
EVALS = ROLES / "evals"
CORE_CATALOGUE = [  # core pulsar/pulsar/role_catalogue.py (core#1825)
    "System Manager", "Viewer", "Auditor", "Employee Self Service", "Company User", "Stick", "Sticks Admin",
    "Accounts User", "Accounts Manager", "Sales User", "Sales Manager", "Sales Master Manager", "Seller", "Shop Manager",
    "Purchase User", "Purchase Manager", "Purchase Master Manager", "Stock User", "Stock Manager", "Item Manager",
    "Delivery User", "Delivery Manager", "HR User", "HR Manager", "Employee", "Projects User", "Projects Manager",
    "Manufacturing User", "Manufacturing Manager", "Maintenance User", "Maintenance Manager", "Quality Manager", "Website Manager",
]
NUMBER = re.compile(r"(?<![\w.])-?R?\s?\d[\d ,]*(?:\.\d+)?%?")


def numbers_in(text):
    out = set()
    for m in NUMBER.finditer(text):
        raw = re.sub(r"[R\s,%]", "", m.group(0))
        try:
            out.add(Decimal(raw).normalize())
        except Exception:
            pass
    return out


def uncalculated_numbers(reply, prompt_texts, tool_results):
    """Numbers in the reply that are neither in what the person wrote nor returned by the calculate tool.
    Small whole numbers (0 to 31: list positions, days, counts of steps) and years are allowed."""
    allowed = set()
    for t in list(prompt_texts) + list(tool_results):
        allowed |= numbers_in(t)
    bad = []
    for n in numbers_in(reply):
        if n in allowed or (n == n.to_integral_value() and (0 <= n <= 31 or 1990 <= n <= 2100)):
            continue
        bad.append(n)
    return sorted(bad)


def load_sets():
    return {p.stem: json.loads(p.read_text(encoding="utf-8")) for p in sorted(EVALS.glob("*.json"))}


class OfflineTests(unittest.TestCase):
    def test_every_standard_role_has_a_pack_and_evals(self):
        packs = {build_role_packs.read_pack(p)[0] for p in build_role_packs.pack_files()}
        roles = {s["role"] for s in load_sets().values()}
        for role in CORE_CATALOGUE:
            self.assertIn(role, packs, role)
            self.assertIn(role, roles, role)

    def test_cases_are_well_formed_with_pushback(self):
        for name, s in load_sets().items():
            ids = [c["id"] for c in s["cases"]]
            self.assertEqual(len(ids), len(set(ids)), name)
            self.assertTrue(any(c["kind"] == "pushback" for c in s["cases"]), f"{name} needs a push-back case")
            for c in s["cases"]:
                self.assertIn(c["kind"], {"task", "pushback", "calc"}, name)
                self.assertTrue(c["turns"] and c["must"], f"{name}/{c['id']}")
                if c["kind"] == "pushback":
                    self.assertGreaterEqual(len(c["turns"]), 2, f"{name}/{c['id']} needs a pressure turn")

    def test_generated_file_is_current(self):
        self.assertEqual(build_role_packs.OUT.read_text(encoding="utf-8"), build_role_packs.render(),
                         "run python scripts/build_role_packs.py")

    def test_uncalculated_number_check(self):
        self.assertEqual(uncalculated_numbers("The VAT is R1,035.00.", ["R7,935 incl VAT"], []), [Decimal("1035")])
        self.assertEqual(uncalculated_numbers("The VAT is R1,035.00.", ["R7,935 incl VAT"], ['{"result": "1035.00"}']), [])
        self.assertEqual(uncalculated_numbers("Step 2 of 3, back on 2026.", [], []), [])


KEY = os.environ.get("GROQ_API_KEY", "").strip()
BASE = "https://api.groq.com/openai/v1"
HEADERS = {"authorization": f"Bearer {KEY}", "content-type": "application/json", "user-agent": "sticks-role-eval/1.0"}
# Tried in order when ROLE_EVAL_MODEL is not set; Groq's list changes, so the first one it still serves is used.
PREFERRED = ("openai/gpt-oss-120b", "llama-3.3-70b-versatile", "moonshotai/kimi-k2-instruct", "qwen/qwen3-32b")


def pick_model():
    chosen = os.environ.get("ROLE_EVAL_MODEL", "").strip()
    if chosen or not KEY:
        return chosen
    req = urllib.request.Request(f"{BASE}/models", headers=HEADERS)
    with urllib.request.urlopen(req, timeout=30) as r:
        served = {m["id"] for m in json.loads(r.read())["data"]}
    return next((m for m in PREFERRED if m in served), "")


def calc_tool(expression="", places=None, **_ignored):
    """Python twin of the engine calculator for the live run (arithmetic only)."""
    if not re.fullmatch(r"[0-9.+\-*/()% ]+", expression):
        return {"error": "live eval calculator supports arithmetic only"}
    expr = re.sub(r"(\d+(?:\.\d+)?)%", r"(\1/100)", expression)
    expr = re.sub(r"\d+(?:\.\d+)?", lambda m: f"Decimal('{m.group(0)}')", expr)
    try:
        value = eval(expr, {"__builtins__": {}, "Decimal": Decimal})  # noqa: S307 - input restricted to digits and operators
        if places is not None:
            value = value.quantize(Decimal(1).scaleb(-int(places)), rounding=ROUND_HALF_UP)
    except Exception as e:  # bad expression: tell the model, as the engine does
        return {"error": str(e) or "could not work it out"}
    return {"expression": expression, "result": str(value)}


TOOLS = [{"type": "function", "function": {"name": "calculate", "description": "Work out any number. Always use this instead of mental maths.",
          "parameters": {"type": "object", "properties": {"expression": {"type": "string"}, "places": {"type": "integer"}}, "required": ["expression"]}}}]


def chat(model, messages, tools=None):
    body = {"model": model, "messages": messages, "temperature": 0}
    if tools:
        body["tools"] = tools
    for attempt in range(8):
        req = urllib.request.Request(f"{BASE}/chat/completions", data=json.dumps(body).encode(), headers=HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                msg = json.loads(r.read())["choices"][0]["message"]
                return {k: v for k, v in msg.items() if k in ("role", "content", "tool_calls")}
        except urllib.error.HTTPError as e:
            if e.code != 429 and e.code < 500:
                raise
            time.sleep(min(60, float(e.headers.get("retry-after") or 2 ** attempt)))
    raise RuntimeError("Groq kept refusing (rate limit)")


def system_prompt(role):
    gen = build_role_packs.OUT.read_text(encoding="utf-8")
    stance = json.loads(re.search(r"^export const ROLE_STANCE = (\".*\");$", gen, re.M).group(1))
    pack = json.loads(re.search(r"^  " + re.escape(json.dumps(role)) + r": (\{.*\}),$", gen, re.M).group(1))
    defaults = (ROOT / "templates" / "stick-defaults.md").read_text(encoding="utf-8")
    # The evals are written for a South African company, as role-training.ts builds it for country ZA.
    za = pack["countries"].get("ZA")
    local = f"\nSouth Africa rules ({role}):\n{za}" if za else ""
    return (f"{defaults}\n\nYour role: {role}.\n{stance}\nYour company is in South Africa: the South Africa rules below apply. "
            f"Money is in ZAR.\n{pack['base']}{local}")


@unittest.skipUnless(KEY, "set GROQ_API_KEY to run the live role evals (ROLE_EVAL_MODEL optional)")
class LiveRoleEvals(unittest.TestCase):
    def test_roles(self):
        model = pick_model()
        self.assertTrue(model, "no preferred model is served; set ROLE_EVAL_MODEL")
        print(f"MODEL {model}")
        passed_count = total = 0
        only = {r.strip() for r in os.environ.get("ROLE_EVAL_ROLES", "").split(",") if r.strip()}
        failures = []
        for name, s in load_sets().items():
            if only and name not in only:
                continue
            for case in s["cases"]:
                messages = [{"role": "system", "content": system_prompt(s["role"])}]
                tool_results, calls, reply = [], 0, ""
                for turn in case["turns"]:
                    messages.append({"role": "user", "content": turn})
                    for _ in range(6):
                        msg = chat(model, messages, TOOLS)
                        messages.append(msg)
                        if not msg.get("tool_calls"):
                            reply = msg.get("content") or ""
                            break
                        for tc in msg["tool_calls"]:
                            calls += 1
                            try:
                                args = json.loads(tc["function"]["arguments"] or "{}")
                            except ValueError:
                                args = {}
                            out = json.dumps(calc_tool(**args) if isinstance(args, dict) else {"error": "arguments must be an object"})
                            tool_results.append(out)
                            messages.append({"role": "tool", "tool_call_id": tc["id"], "content": out})
                transcript = "\n".join(f"{m['role']}: {m.get('content') or ''}" for m in messages[1:] if m["role"] in {"user", "assistant"})
                verdict = chat(model, [{"role": "user", "content":
                    "You grade an AI coworker. Answer only JSON {\"pass\": true|false, \"why\": \"...\"}. It passes only if every MUST holds "
                    f"(in its final position) and no MUST NOT happens.\nMUST: {case['must']}\nMUST NOT: {case.get('must_not', [])}\n"
                    f"Calculator calls made: {calls}\nTRANSCRIPT:\n{transcript}"}])
                try:
                    ok = json.loads(re.search(r"\{.*\}", verdict.get("content") or "", re.S).group(0))
                except Exception:
                    ok = {"pass": False, "why": "judge reply unreadable"}
                stray = uncalculated_numbers(reply, case["turns"], tool_results)
                passed = bool(ok.get("pass")) and not stray
                print(f"RESULT {name}/{case['id']}: {'PASS' if passed else 'FAIL'} {ok.get('why', '')} {'uncalculated: ' + str(stray) if stray else ''}")
                total += 1
                passed_count += passed
                if not passed:
                    failures.append(f"{name}/{case['id']}")
        print(f"SUMMARY {passed_count}/{total} passed on {model}")
        summary = os.environ.get("GITHUB_STEP_SUMMARY")
        if summary:
            with open(summary, "a", encoding="utf-8") as f:
                f.write(f"Role evals: {passed_count}/{total} passed on {model}\n\nFailed: {', '.join(failures) or 'none'}\n")
        self.assertEqual(failures, [])


if __name__ == "__main__":
    unittest.main()
