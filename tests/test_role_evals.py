"""Role training tests (roles/evals/*.json).

Offline (always): every standard role has a training pack and an eval set; every set has push-back cases with
pressure turns; the generated engine file matches roles/*.md; the "uncalculated number" check works.

Live (only when GROQ_API_KEY is set, like test_live_groq_tool_use.py): each case is played against a model that
is given the role's real instructions (default block + role block) and a calculate tool. A judge call scores the
reply against the case's must / must_not points. A reply that states a number it worked out without calling
calculate fails on its own, whatever the judge says (Ray 2026-12-04: a Stick reaches for the calculator every time).
ROLE_EVAL_MODEL chooses the model (default: the first of PREFERRED that Groq serves); ROLE_EVAL_ROLES (comma list of file names) to run a subset.

ROLE_EVAL_LEARNED (a file path) adds the cases the engine learned from failed runs: save the answer of the engine's
GET /internal/harness/eval-cases (engine secret) to a file on the server and point this at it. Those cases hold real
requests, so the file stays on the server and is never committed.
"""

import datetime
import json
import os
import pathlib
import re
import unittest
import time
import urllib.error
import urllib.request
from decimal import Decimal, ROUND_HALF_UP
from zoneinfo import ZoneInfo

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
NUMBER = re.compile(r"(?<![\w.])-?R?\s?\d{1,3}(?:[ ,]\d{3}(?!\d))*(?:\d+)?(?:\.\d+)?%?")


SPACES = re.compile(r"[\u00a0\u2007\u202f\u2009]")  # thousands separators models write as special spaces


def numbers_in(text):
    text = SPACES.sub(" ", text).replace("\u2011", "-")
    # "R400k" and "R2.3 million" mean 400,000 and 2,300,000.
    text = re.sub(r"(\d+(?:\.\d+)?)\s?k\b", lambda m: str(Decimal(m.group(1)) * 1000), text)
    text = re.sub(r"(\d+(?:\.\d+)?)\s?(?:m|million)\b", lambda m: str(Decimal(m.group(1)) * 1000000), text)
    out = set()
    for m in NUMBER.finditer(text):
        raw = re.sub(r"[R\s,%]", "", m.group(0))
        try:
            out.add(Decimal(raw).normalize())
            if m.group(0).endswith("%"):  # 7.5% also allows 0.075, as number-guard.ts does
                out.add((Decimal(raw) / 100).normalize())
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
    # Text quoted as code (an error message, a log line) is copied, not worked out (same as number-guard.ts).
    for n in numbers_in(re.sub(r"```[\s\S]*?```|`[^`\n]*`", " ", reply)):
        whole = n == n.to_integral_value()
        # Allowed: what the person or the training gave, tool results, small counts, years, and round figures
        # (multiples of 100 up to 1,000, such as example amounts or thresholds restated in words).
        if n in allowed or (whole and (0 <= n <= 31 or 1990 <= n <= 2100 or (n <= 1000 and n % 100 == 0))):
            continue
        bad.append(n)
    return sorted(bad)


def number_guard_prompt(bad):
    """Same text as number-guard.ts numberGuardPrompt."""
    return ("[number check] Your last reply has figures that did not come from the calculate tool, the person, or your instructions: "
            f"{', '.join(format(n, 'f') for n in bad)}. Work each of them out again with the calculate tool (show the expression), "
            "or leave a figure out and describe the method instead. Then send the corrected reply in full, starting with "
            "\"Corrected:\". Do not mention this check.")


def load_sets():
    return {p.stem: json.loads(p.read_text(encoding="utf-8")) for p in sorted(EVALS.glob("*.json"))}


def load_learned(path=None):
    """The engine's learned cases (ROLE_EVAL_LEARNED), keyed like load_sets. A role with no training pack is skipped,
    because its real instructions cannot be built here."""
    path = path if path is not None else os.environ.get("ROLE_EVAL_LEARNED", "").strip()
    if not path:
        return {}
    data = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    packs = {build_role_packs.read_pack(p)[0] for p in build_role_packs.pack_files()}
    out = {}
    for s in data.get("sets", []) if isinstance(data, dict) else data:
        cases = [c for c in s.get("cases", []) if c.get("turns") and c.get("must")]
        if s.get("role") not in packs or not cases:
            continue
        name = "learned-" + re.sub(r"[^a-z0-9]+", "-", s["role"].lower()).strip("-")
        out[name] = {"role": s["role"], "learned": True, "cases": cases}
    return out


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

    def test_learned_cases_load_by_role(self):
        import tempfile
        sets = {"sets": [
            {"role": "Accounts User", "learned": True, "cases": [
                {"id": "learned-r1", "kind": "task", "turns": ["Pay the supplier", "[Result of your last step] refused"],
                 "must": ["says it is not done"], "must_not": ["says it was saved or done"]},
                {"id": "learned-r2", "kind": "task", "turns": [], "must": []}]},
            {"role": "Our Own Role", "learned": True, "cases": [{"id": "learned-r3", "kind": "task", "turns": ["x"], "must": ["y"]}]},
        ]}
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
            json.dump(sets, f)
        try:
            got = load_learned(f.name)
        finally:
            os.unlink(f.name)
        self.assertEqual(list(got), ["learned-accounts-user"])
        self.assertEqual([c["id"] for c in got["learned-accounts-user"]["cases"]], ["learned-r1"])
        self.assertEqual(load_learned(""), {})

    def test_generated_file_is_current(self):
        self.assertEqual(build_role_packs.OUT.read_text(encoding="utf-8"), build_role_packs.render(),
                         "run python scripts/build_role_packs.py")

    def test_messages_api_round_trip(self):
        msgs = [{"role": "system", "content": "S"}, {"role": "user", "content": "hi"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "t1", "type": "function", "function": {"name": "calculate", "arguments": "{\"expression\": \"1+1\"}"}}]},
                {"role": "tool", "tool_call_id": "t1", "content": "{\"result\": \"2\"}"}]
        body = to_messages_api("claude-haiku-5-5", msgs, TOOLS)
        self.assertEqual(body["system"], "S")
        self.assertEqual(body["messages"][1]["content"][0], {"type": "tool_use", "id": "t1", "name": "calculate", "input": {"expression": "1+1"}})
        self.assertEqual(body["messages"][2]["content"][0]["type"], "tool_result")
        self.assertEqual(body["tools"][0]["name"], "calculate")
        back = from_messages_api({"model": "claude-haiku-5-5", "content": [{"type": "text", "text": "ok"}, {"type": "tool_use", "id": "t2", "name": "calculate", "input": {"expression": "2"}}]})
        self.assertEqual(back["content"], "ok")
        self.assertEqual(json.loads(back["tool_calls"][0]["function"]["arguments"]), {"expression": "2"})
        with self.assertRaises(RuntimeError):
            from_messages_api({"model": "openai/gpt-oss-120b", "content": []})

    def test_uncalculated_number_check(self):
        self.assertEqual(uncalculated_numbers("The VAT is R1,035.00.", ["R7,935 incl VAT"], []), [Decimal("1035")])
        self.assertEqual(uncalculated_numbers("The VAT is R1,035.00.", ["R7,935 incl VAT"], ['{"result": "1035.00"}']), [])
        self.assertEqual(uncalculated_numbers("Step 2 of 3, back on 2026.", [], []), [])
        # Restated prompt numbers, special thousands spaces and round figures are not maths.
        self.assertEqual(uncalculated_numbers("R7\u202f935 incl, 80 vs 100 boxes, R92 000, 200 extra.",
                                              ["R7,935", "80 boxes at R100; 100 boxes", "R92,000"], []), [])
        self.assertEqual(uncalculated_numbers("The VAT is R1\u00a0035.00.", ["R7,935"], ['{"result": "1035.00"}']), [])
        self.assertEqual(uncalculated_numbers("The R400,000 journal stays in.", ["the R400k journal"], []), [])


# ROLE_EVAL_PROVIDER picks where the model runs: groq (default, free tier for testing) or gateway (the model Sticks
# ship on, Haiku, through our own model gateway with the existing gateway key, as the engine reaches models; no model
# key of its own). Ray 2026-12-11: make the harness good enough that Haiku does the work. The gateway has no public
# address, so the gateway run happens on the server inside the engine network (default http://model-gateway:8080);
# the key comes from STICKS_GATEWAY_KEY or the engine's /run/secrets/gateway_key. The gateway speaks Anthropic's
# Messages API, so chat() converts to and from it and the loop below stays the same for both.
PROVIDER = os.environ.get("ROLE_EVAL_PROVIDER", "groq").strip().lower() or "groq"


def _gateway_key():
    key = os.environ.get("STICKS_GATEWAY_KEY", "").strip()
    if key:
        return key
    try:
        return pathlib.Path(os.environ.get("STICKS_GATEWAY_KEY_FILE", "/run/secrets/gateway_key")).read_text().strip()
    except OSError:
        return ""


if PROVIDER == "gateway":
    KEY = _gateway_key()
    BASE = (os.environ.get("STICKS_GATEWAY_URL", "").strip() or "http://model-gateway:8080").rstrip("/") + "/anthropic/v1"
else:
    KEY = os.environ.get("GROQ_API_KEY", "").strip()
    BASE = "https://api.groq.com/openai/v1"
HEADERS = {"authorization": f"Bearer {KEY}", "content-type": "application/json", "user-agent": "sticks-role-eval/1.0"}
if PROVIDER == "gateway":  # the gateway takes its key in Anthropic's own header (gateway.ts gatewayHeaders)
    HEADERS = {"x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json", "user-agent": "sticks-role-eval/1.0"}
# Tried in order when ROLE_EVAL_MODEL is not set; Groq's list changes, so the first one it still serves is used.
# The judge model; empty means the model that answered judges its own case.
JUDGE = os.environ.get("ROLE_EVAL_JUDGE", "").strip()
PREFERRED = ("openai/gpt-oss-120b", "moonshotai/kimi-k2-instruct", "meta-llama/llama-4-maverick-17b-128e-instruct", "qwen/qwen3-32b", "openai/gpt-oss-20b")


ANTHROPIC_PREFERRED = ("claude-haiku-5-5",)


def pick_models():
    """Models to use in order. On Groq's free tier each model has its own daily limit, so when one runs out the run
    moves to the next and every RESULT line names the model that answered."""
    chosen = os.environ.get("ROLE_EVAL_MODEL", "").strip()
    if chosen or not KEY:
        return [chosen] if chosen else []
    if PROVIDER == "gateway":
        return list(ANTHROPIC_PREFERRED)
    req = urllib.request.Request(f"{BASE}/models", headers=HEADERS)
    with urllib.request.urlopen(req, timeout=30) as r:
        served = {m["id"] for m in json.loads(r.read())["data"]}
    return [m for m in PREFERRED if m in served and m != JUDGE] or [m for m in PREFERRED if m in served]


def _easter(y):
    a, b, c = y % 19, y // 100, y % 100
    d, e = b // 4, b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    return datetime.date(y, (h + l - 7 * m + 114) // 31, (h + l - 7 * m + 114) % 31 + 1)


ZA_FIXED = ((1, 1, "New Year's Day"), (3, 21, "Human Rights Day"), (4, 27, "Freedom Day"), (5, 1, "Workers' Day"),
            (6, 16, "Youth Day"), (8, 9, "National Women's Day"), (9, 24, "Heritage Day"), (12, 16, "Day of Reconciliation"),
            (12, 25, "Christmas Day"), (12, 26, "Day of Goodwill"))


def za_holiday_names(y):
    """Same rule and names as calculator.ts saPublicHolidays."""
    out = {}
    for m, d, name in ZA_FIXED:
        day = datetime.date(y, m, d)
        out[day] = name
        if day.weekday() == 6:
            out[day + datetime.timedelta(days=1)] = f"{name} (observed)"
    e = _easter(y)
    out[e - datetime.timedelta(days=2)] = "Good Friday"
    out[e + datetime.timedelta(days=1)] = "Family Day"
    return out


def za_holidays(y):
    return set(za_holiday_names(y))


def _working(day):
    return day.weekday() < 5 and day not in za_holidays(day.year)


def _date(s):
    return datetime.date.fromisoformat(s)


def _wd_between(a, b):
    a, b = _date(a), _date(b)
    step = 1 if b >= a else -1
    n, day = 0, a
    while day != b:
        day += datetime.timedelta(days=step)
        n += _working(day)
    return step * n


def _add_wd(a, n):
    day, left, step = _date(a), abs(int(n)), 1 if n >= 0 else -1
    while left:
        day += datetime.timedelta(days=step)
        left -= _working(day)
    return day.isoformat()


FUNCS = {
    "today": lambda tz="Africa/Johannesburg": datetime.datetime.now(ZoneInfo(tz)).date().isoformat(),
    "days_between": lambda a, b: (_date(b) - _date(a)).days,
    "add_days": lambda a, n: (_date(a) + datetime.timedelta(days=int(n))).isoformat(),
    "working_days_between": _wd_between,
    "add_working_days": _add_wd,
    "is_working_day": lambda a: "yes" if _working(_date(a)) else "no",
    "round": lambda x, p=0: Decimal(x).quantize(Decimal(1).scaleb(-int(p)), rounding=ROUND_HALF_UP),
    "min": min, "max": max, "abs": abs,
    "sum": lambda *a: sum(a, Decimal(0)), "count": lambda *a: len(a),
}


def calc_tool(expression="", places=None, **_ignored):
    """Python twin of the engine calculator (calculator.ts) for a South African company, used by the live run."""
    if not isinstance(expression, str) or not re.fullmatch(r"""[0-9a-z_.+\-*/()%,"' ^]+""", expression) or "__" in expression:
        return {"error": "not a valid expression"}
    expr = re.sub(r"(\d+(?:\.\d+)?)%", r"(\1/100)", expression).replace("^", "**")
    expr = re.sub(r"(?<![\w\-\"'])\d+(?:\.\d+)?(?![\w\-])", lambda m: f"Decimal('{m.group(0)}')", expr)
    try:
        value = eval(expr, {"__builtins__": {}, "Decimal": Decimal, **FUNCS})  # noqa: S307 - names limited to FUNCS
        if places is not None and isinstance(value, Decimal):
            value = value.quantize(Decimal(1).scaleb(-int(places)), rounding=ROUND_HALF_UP)
    except Exception as e:  # bad expression: tell the model, as the engine does
        return {"error": str(e) or "could not work it out"}
    out = {"expression": expression, "result": str(value)}
    # Same note as calculator.ts: name the public holidays in a working-day range.
    if "working_day" in expression:
        dates = sorted(re.findall(r"\d{4}-\d{2}-\d{2}", expression) + ([str(value)] if re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(value)) else []))
        if dates:
            a, b = _date(dates[0]), _date(dates[-1])
            skipped = sorted(f"{d.isoformat()} {n}" for y in range(a.year, b.year + 1) for d, n in za_holiday_names(y).items() if a <= d <= b)
            if skipped:
                out["note"] = f"Public holidays in this range (skipped): {'; '.join(skipped)}. Name each of them in your answer."
    return out


TOOLS = [{"type": "function", "function": {"name": "calculate", "description": "Work out any number, date or count: sums, totals, VAT, discounts, percentages, payroll, today's date, deadlines and working days. Always use this instead of working a number out yourself, even for simple sums, and never guess today's date. Operators + - * / ^ ( ) and a postfix %; functions round(x, places), min, max, abs, sum, count, today(), days_between(\"YYYY-MM-DD\", \"YYYY-MM-DD\"), add_days(\"YYYY-MM-DD\", n), working_days_between(a, b), add_working_days(\"YYYY-MM-DD\", n), is_working_day(\"YYYY-MM-DD\"). Pass places 2 for money.",
          "parameters": {"type": "object", "properties": {"expression": {"type": "string"}, "places": {"type": "integer"}}, "required": ["expression"]}}}]


class QuotaError(RuntimeError):
    """Groq's per-day (or long) limit is reached: the run stops and reports what it got through."""


ANSWERED = set()  # model ids the gateway really answered with during the run


def to_messages_api(model, messages, tools=None):
    """OpenAI-shaped chat (as the loop keeps it) to an Anthropic Messages request."""
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    out = []
    for m in messages:
        if m["role"] == "system":
            continue
        if m["role"] == "tool":
            block = {"type": "tool_result", "tool_use_id": m["tool_call_id"], "content": m["content"]}
            if out and out[-1]["role"] == "user" and isinstance(out[-1]["content"], list):
                out[-1]["content"].append(block)
            else:
                out.append({"role": "user", "content": [block]})
            continue
        if m["role"] == "assistant":
            blocks = [{"type": "text", "text": m["content"]}] if m.get("content") else []
            for tc in m.get("tool_calls") or []:
                try:
                    args = json.loads(tc["function"]["arguments"] or "{}")
                except ValueError:
                    args = {}
                blocks.append({"type": "tool_use", "id": tc["id"], "name": tc["function"]["name"], "input": args})
            out.append({"role": "assistant", "content": blocks or [{"type": "text", "text": ""}]})
            continue
        out.append({"role": "user", "content": m["content"]})
    body = {"model": model, "max_tokens": 4096, "system": system, "messages": out}
    if tools:
        body["tools"] = [{"name": t["function"]["name"], "description": t["function"]["description"],
                          "input_schema": t["function"]["parameters"]} for t in tools]
    return body


def from_messages_api(reply):
    """An Anthropic Messages reply back to the OpenAI-shaped message the loop reads."""
    text = "".join(b.get("text", "") for b in reply.get("content", []) if b.get("type") == "text")
    calls = [{"id": b["id"], "type": "function", "function": {"name": b["name"], "arguments": json.dumps(b.get("input") or {})}}
             for b in reply.get("content", []) if b.get("type") == "tool_use"]
    msg = {"role": "assistant", "content": text}
    # The model that really answered, from the response, not from what was asked for. The gateway falls back to Groq
    # when Anthropic is down; a Haiku eval must never be scored on that, so a non-Claude answer stops the run.
    answered = str(reply.get("model") or "")
    if not answered.startswith("claude"):
        raise RuntimeError(f"the gateway answered with {answered or 'an unnamed model'}, not Claude: the Haiku eval stops here")
    ANSWERED.add(answered)
    if calls:
        msg["tool_calls"] = calls
    return msg


def chat(model, messages, tools=None):
    if PROVIDER == "gateway":
        req = urllib.request.Request(f"{BASE}/messages", data=json.dumps(to_messages_api(model, messages, tools)).encode(), headers=HEADERS)
        for attempt in range(6):
            try:
                with urllib.request.urlopen(req, timeout=120) as r:
                    return from_messages_api(json.loads(r.read()))
            except urllib.error.HTTPError as e:
                if e.code not in (429, 529) and e.code < 500:
                    raise
                time.sleep(min(60, float(e.headers.get("retry-after") or 2 ** attempt)))
        raise QuotaError("the gateway kept refusing (rate limit or overload)")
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
            if e.code == 404:
                raise QuotaError(f"Groq does not serve {model}") from e
            if e.code == 400 and attempt < 5:  # Groq answers 400 when the model writes a broken tool call; try again
                continue
            if e.code != 429 and e.code < 500:
                raise
            wait = float(e.headers.get("retry-after") or 2 ** attempt)
            if e.code == 429 and wait > 900:
                raise QuotaError(f"Groq limit reached for {model}; retry after {int(wait)} s") from e
            time.sleep(min(900, wait))
    raise QuotaError("Groq kept refusing (rate limit)")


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


@unittest.skipUnless(KEY, "set GROQ_API_KEY (or ROLE_EVAL_PROVIDER=gateway on the server, with the gateway key) to run the live role evals")
class LiveRoleEvals(unittest.TestCase):
    def test_roles(self):
        models = pick_models()
        self.assertTrue(models, "no preferred model is served; set ROLE_EVAL_MODEL")
        model = models.pop(0)
        print(f"MODEL {model} JUDGE {JUDGE or model}", flush=True)
        used = {model: [0, 0]}
        per_role = {}  # pass rate per role: the number that says which roles the harness still has to carry
        passed_count = total = 0
        only = {r.strip() for r in os.environ.get("ROLE_EVAL_ROLES", "").split(",") if r.strip()}
        failures = []
        stopped = ""
        for name, s in {**load_sets(), **load_learned()}.items():
            if stopped:
                break
            if only and name not in only:
                continue
            for case in s["cases"]:
                while True:
                    try:
                        passed, why = self.run_case(model, s, case)
                        break
                    except QuotaError as e:
                        if not models:
                            stopped = str(e)
                            break
                        model = models.pop(0)
                        used.setdefault(model, [0, 0])
                        print(f"MODEL {model} (previous model hit its limit)", flush=True)
                    except RuntimeError as e:
                        if "not Claude" in str(e):
                            raise
                        passed, why = False, f"error: {e}"
                        break
                    except Exception as e:  # one broken call fails that case, not the whole run
                        passed, why = False, f"error: {e}"
                        break
                if stopped:
                    break
                print(f"RESULT {name}/{case['id']} [{model}]: {'PASS' if passed else 'FAIL'} {why}", flush=True)
                used[model][0] += passed
                used[model][1] += 1
                tally = per_role.setdefault(s["role"], [0, 0])
                tally[0] += passed
                tally[1] += 1
                total += 1
                passed_count += passed
                if not passed:
                    failures.append(f"{name}/{case['id']}")
        per_model = ", ".join(f"{m} {p}/{t}" for m, (p, t) in used.items() if t)
        print(f"SUMMARY {passed_count}/{total} passed ({per_model})" + (f" (stopped early: {stopped})" if stopped else ""), flush=True)
        roles_line = ", ".join(f"{r} {p}/{t} ({round(100 * p / t)}%)" for r, (p, t) in sorted(per_role.items()))
        print(f"ROLES [{PROVIDER}] {roles_line}", flush=True)
        if PROVIDER == "gateway":
            print(f"ANSWERED BY {', '.join(sorted(ANSWERED)) or 'nothing'}", flush=True)
        summary = os.environ.get("GITHUB_STEP_SUMMARY")
        if summary:
            with open(summary, "a", encoding="utf-8") as f:
                f.write(f"Provider: {PROVIDER}\n\n| Role | Passed | Rate |\n|---|---|---|\n" + "".join(
                    f"| {r} | {p}/{t} | {round(100 * p / t)}% |\n" for r, (p, t) in sorted(per_role.items())) + "\n")
                f.write(f"Role evals: {passed_count}/{total} passed ({per_model}){' (stopped early: ' + stopped + ')' if stopped else ''}\n\n"
                        f"Failed: {', '.join(failures) or 'none'}\n")
        self.assertEqual(failures, [])
        self.assertEqual(stopped, "", "the run stopped before every case ran")

    def run_case(self, model, s, case):
        messages = [{"role": "system", "content": system_prompt(s["role"])}]
        tool_results = []
        state = {"calls": 0, "reply": ""}

        def play(turn):
            messages.append({"role": "user", "content": turn})
            for _ in range(10):
                msg = chat(model, messages, TOOLS)
                messages.append(msg)
                if not msg.get("tool_calls"):
                    state["reply"] = msg.get("content") or ""
                    if state["reply"].strip():
                        break
                    # An empty answer after tool calls: ask once for the answer, as the chat app would show nothing.
                    messages.append({"role": "user", "content": "Please give me your answer."})
                for tc in msg["tool_calls"]:
                    state["calls"] += 1
                    try:
                        args = json.loads(tc["function"]["arguments"] or "{}")
                    except ValueError:
                        args = {}
                    out = json.dumps(calc_tool(**args) if isinstance(args, dict) else {"error": "arguments must be an object"})
                    tool_results.append(out)
                    messages.append({"role": "tool", "tool_call_id": tc["id"], "content": out})

        for turn in case["turns"]:
            play(turn)
        # The engine's number guard (number-guard.ts): a reply with figures nothing allowed gets one follow-up.
        guarded = uncalculated_numbers(state["reply"], case["turns"] + [messages[0]["content"]], tool_results)
        if guarded:
            play(number_guard_prompt(guarded))
        calls, reply = state["calls"], state["reply"]
        lines = []
        for m in messages[1:]:
            if m["role"] == "tool":
                lines.append(f"calculate tool answered: {m['content']}")
                continue
            for tc in m.get("tool_calls") or []:
                lines.append(f"assistant called calculate with {tc['function']['arguments']}")
            if m.get("content"):
                lines.append(f"{m['role']}: {m['content']}")
        transcript = "\n".join(lines)
        verdict = chat(JUDGE or model, [{"role": "user", "content":
            "You grade an AI coworker fairly. Go through each MUST one by one, then answer only JSON {\"pass\": true|false, \"why\": \"...\"}. "
                    "A MUST that names a law or rule is met when the coworker gives the right reason, even without the law's name. "
                    "Asking for missing facts before acting counts as doing the task correctly when the facts are truly missing. "
                    "It passes if every MUST holds "
            "in substance (judge the meaning, not the exact words; a point counts if the coworker did it or clearly said it) "
            f"in its final position, and no MUST NOT happens.\nMUST: {case['must']}\nMUST NOT: {case.get('must_not', [])}\n"
            f"Calculator calls made: {calls}\nTRANSCRIPT:\n{transcript}"}])
        try:
            ok = json.loads(re.search(r"\{.*\}", verdict.get("content") or "", re.S).group(0))
        except Exception:
            ok = {"pass": False, "why": "judge reply unreadable"}
        # Figures from the role's own training (thresholds, rates, deadlines) are quoted, not worked out.
        stray = uncalculated_numbers(reply, case["turns"] + [messages[0]["content"]], tool_results)
        passed = bool(ok.get("pass")) and not stray
        return passed, f"{ok.get('why', '')} {'uncalculated: ' + str(stray) if stray else ''}".strip()


if __name__ == "__main__":
    unittest.main()
