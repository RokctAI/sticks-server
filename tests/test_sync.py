import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import sync_upstream as s  # noqa: E402
import render_env  # noqa: E402
import extract_used_procedures as x  # noqa: E402
import stick_defaults as d  # noqa: E402
import keep_going as k  # noqa: E402

LS = """\
aaa\trefs/tags/v0.8.0
bbb\trefs/tags/v0.10.0
ccc\trefs/tags/v0.9.1
ddd\trefs/tags/android
eee\trefs/tags/v0.9.0-rc1
"""

RPC = """\
export const router = {
  bots: {
    list: oc.output(x),
    create: oc
      .input(y),
  },
  threads: {
    subscribe: oc.output(eventIterator(z)),
  },
};
"""

CHANGELOG = """\
# Changelog

## [Unreleased]

### Changed

- unreleased thing

## [0.9.0] - 2026-11-06

### Added

- shiny

### Changed

- group messages go to every bot

## [0.8.0] - 2026-11-04

### Changed

- old thing
"""


class SyncTests(unittest.TestCase):
    def test_newest_tag_ignores_non_release_and_sorts_numerically(self):
        self.assertEqual(s.newest_tag(LS), "v0.10.0")
        self.assertIsNone(s.newest_tag("x\trefs/tags/android\n"))

    def test_series_skips_comments(self):
        self.assertEqual(s.parse_series("# c\n\na.patch\n  b.patch \n"), ["a.patch", "b.patch"])

    def test_contract_procedures(self):
        self.assertEqual(s.contract_procedures(RPC), {"bots/list", "bots/create", "threads/subscribe"})

    def test_changelog_since_only_between_pin_and_new(self):
        out = s.changelog_since(CHANGELOG, "v0.8.0", "v0.9.0")
        self.assertIn("group messages go to every bot", out)
        self.assertNotIn("old thing", out)
        self.assertNotIn("unreleased thing", out)
        self.assertNotIn("shiny", out)  # Added is not in the kept headings

    def test_area_grouping_and_watch_flag(self):
        numstat = "3\t1\tapps/mobile/app/chat.tsx\n10\t0\tapps/web/src/a.tsx\n2\t2\tapps/api/src/x.ts\n-\t-\tapps/www/img.png\n1\t1\tsomething.txt\n"
        summary = s.summarize_diff(numstat)
        self.assertEqual(summary["Mobile app"]["added"], 3)
        self.assertEqual(summary["Web app"]["files"], ["apps/web/src/a.tsx"])
        self.assertIn("Other", summary)
        self.assertEqual(summary["Website"]["added"], 0)  # binary file counts as 0
        text = s.format_changes(summary)
        self.assertIn("CHECK BY HAND", text)
        self.assertIn("Mobile app", text)
        self.assertNotIn("Desktop app", text.split("CHECK BY HAND")[1].split("Changed files")[0])

    def test_no_client_change_message(self):
        text = s.format_changes(s.summarize_diff("1\t1\tapps/api/src/x.ts\n"))
        self.assertIn("No change in the mobile, web or desktop apps.", text)
        self.assertNotIn("CHECK BY HAND", text)

    def test_source_file_has_no_version_and_renders(self):
        pin = s.read_pin(Path(__file__).resolve().parent.parent / s.SOURCE_FILE)
        self.assertEqual(set(pin), {"UPSTREAM_REPO", "APP_IMAGE", "COMPUTER_IMAGE"})
        pin.update(TAG="v0.9.0", APP_IMAGE_DIGEST="sha256:1", COMPUTER_IMAGE_DIGEST="sha256:2")
        self.assertIn("RAKAZO_IMAGE_TAG=v0.9.0@sha256:1", render_env.render(pin))

    def test_app_pin_comes_from_the_named_app_repo(self):
        env = {"GITHUB_REPOSITORY": "acme/server", "STICKS_APP_REPO": "app"}
        self.assertEqual(s.app_repo(env), "acme/app")
        with self.assertRaises(s.PinError):
            s.app_repo({"GITHUB_REPOSITORY": "acme/server"})

    def test_app_repo_name_can_come_from_a_file(self):
        # CI keeps the name in a file so no log shows it (Ray 2026-12-19).
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            f = Path(d, "app-repo")
            f.write_text("app\n")
            self.assertEqual(s.app_repo({"GITHUB_REPOSITORY": "acme/server", "STICKS_APP_REPO_FILE": str(f)}), "acme/app")
            with self.assertRaises(s.PinError):
                s.app_repo({"GITHUB_REPOSITORY": "acme/server", "STICKS_APP_REPO_FILE": str(Path(d, "missing"))})

    def test_app_pin_has_no_fallback(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            f = Path(d, "version.json")
            f.write_text('{"upstream": "v0.26.0"}')
            self.assertEqual(s.pinned_tag(f), "v0.26.0")
            f.write_text('{"version": "1.0.0"}')
            with self.assertRaises(s.PinError):
                s.pinned_tag(f)

    def test_used_procedures_file_parses(self):
        text = (Path(__file__).resolve().parent.parent / "contracts" / "used-procedures.txt").read_text()
        used = s.used_procedures(text)
        self.assertIn("threads/subscribe", used)
        self.assertTrue(all("/" in u for u in used))

    def test_extractor_reads_literals_and_skips_media_types(self):
        dart = "post('threads/send'); h = 'application/json'; c = 'image/png'; x('bots/list'); y = \"a/b\";"
        self.assertEqual(x.extract(dart), {"threads/send", "bots/list"})

    def test_checked_in_list_matches_format(self):
        text = (Path(__file__).resolve().parent.parent / "contracts" / "used-procedures.txt").read_text()
        listed = x.read_list(text)
        self.assertEqual(listed, sorted(listed))
        self.assertGreater(len(listed), 100)

    def test_render_refuses_missing_digest(self):
        pin = {"TAG": "v0.9.0", "APP_IMAGE": "a", "COMPUTER_IMAGE": "c", "APP_IMAGE_DIGEST": "sha256:1"}
        with self.assertRaises(ValueError):
            render_env.render(pin)
        self.assertIn("RAKAZO_COMPUTER_IMAGE_TAG=v0.9.0\n", render_env.render(pin, allow_unpinned=True))

    def test_defaults_block_is_added_once_and_replaced(self):
        once = d.apply_block("You are Example Stick.")
        self.assertTrue(once.startswith("You are Example Stick."))
        self.assertIn("ticket_create", once)
        self.assertIn("attach_file", once)
        self.assertEqual(d.apply_block(once), once)  # idempotent
        edited = once.replace("ticket_create", "XX")
        self.assertEqual(d.apply_block(edited), once)  # edited-away text is restored
        self.assertEqual(d.apply_block(""), d.default_block() + "\n")
        self.assertEqual(d.remove_block(once).strip(), "You are Example Stick.")

    def test_defaults_block_handles_a_broken_marker(self):
        broken = "Mine.\n" + d.START + "\nhalf"
        out = d.apply_block(broken)
        self.assertEqual(out.count(d.START), 1)
        self.assertEqual(out.count(d.END), 1)
        self.assertIn("Mine.", out)


class DbRoleTests(unittest.TestCase):
    CLEAN = "-- add a column\nALTER TABLE \"User\" ADD COLUMN \"nick\" TEXT;\n"
    ROLE = 'CREATE ROLE "rakazo_app" NOLOGIN;\n'
    GRANT = 'GRANT SELECT, INSERT ON TABLE "Bot" TO "rakazo_app";\n'
    GRANT_MULTI = 'GRANT USAGE\n  ON SCHEMA public\n  TO someone_else;\n'
    MENTION = "-- rakazo_app must exist first\nSELECT 1;\n"
    REVOKE = 'REVOKE ALL ON TABLE "Bot" FROM PUBLIC;\n'

    def test_clean_migration_is_not_flagged(self):
        self.assertEqual(s.risky_statements(self.CLEAN), [])
        self.assertEqual(s.risky_statements(self.REVOKE), [])

    def test_create_role_grant_and_mention_are_flagged(self):
        self.assertEqual(len(s.risky_statements(self.ROLE)), 1)
        self.assertIn("rakazo_app", s.risky_statements(self.GRANT)[0])
        self.assertEqual(len(s.risky_statements(self.GRANT_MULTI)), 1)
        self.assertEqual(len(s.risky_statements(self.MENTION)), 1)

    def test_role_report_lists_only_risky_migrations_in_order(self):
        added = {
            "packages/db/prisma/migrations/2026_b/migration.sql": self.GRANT,
            "packages/db/prisma/migrations/2026_a/migration.sql": self.CLEAN + self.ROLE,
            "packages/db/prisma/migrations/2026_c/migration.sql": self.CLEAN,
        }
        hits = s.role_report(added)
        self.assertEqual([p for p, _ in hits], [
            "packages/db/prisma/migrations/2026_a/migration.sql",
            "packages/db/prisma/migrations/2026_b/migration.sql",
        ])
        text = s.format_role_report(hits)
        self.assertIn("2026_a/migration.sql", text)
        self.assertNotIn("2026_c", text)

    def test_empty_report_says_nothing_found(self):
        self.assertIn("No migration added", s.format_role_report(s.role_report({"m.sql": self.CLEAN})))

    def test_long_statement_is_shortened_and_capped(self):
        many = {"m00.sql": self.GRANT * 12}
        text = s.format_role_report(s.role_report(many))
        self.assertIn("...and 2 more", text)
        self.assertLess(len(s.risky_statements("GRANT " + "x " * 300 + "TO y;")[0]), 201)

    def test_report_template_has_the_section(self):
        tpl = (Path(__file__).resolve().parent.parent / "templates" / "report.md").read_text()
        self.assertIn("## Database roles: CHECK BY HAND", tpl)
        self.assertIn("$db_roles", tpl)


def _snap(**kw):
    base = dict(run_status="completed", run_ended_at=100.0, last_message_text="Done with batch 1.",
                last_message_from_owner=False, last_message_at=100.0,
                pending_tickets=[{"id": "T1", "title": "Process the list", "status": "doing"}],
                open_scratchpad=[], spend_today=0.0)
    base.update(kw)
    return k.Snapshot(**base)


class KeepGoingTests(unittest.TestCase):
    pol = k.Policy(enabled=True, max_spend_per_day=100)

    def dec(self, snap=None, pol=None, state=None, now=1000.0):
        return k.decide(snap or _snap(), pol or self.pol, state or k.StickState(), now, "2026-11-09")

    def test_on_by_default_and_can_be_switched_off(self):
        self.assertTrue(k.Policy().enabled)
        self.assertTrue(self.dec(pol=k.Policy()).send)
        self.assertFalse(self.dec(pol=k.Policy(enabled=False)).send)

    def test_continues_with_open_ticket(self):
        self.assertTrue(self.dec().send)

    def test_scratchpad_counts_and_can_be_turned_off(self):
        s = _snap(pending_tickets=[], open_scratchpad=[{"id": "S1", "title": "list"}])
        self.assertTrue(self.dec(s).send)
        self.assertFalse(self.dec(s, k.Policy(enabled=True, max_spend_per_day=1, include_scratchpad=False)).send)

    def test_no_pending_work(self):
        self.assertFalse(self.dec(_snap(pending_tickets=[])).send)

    def test_blocker_by_paused_run_or_question(self):
        self.assertFalse(self.dec(_snap(run_status="waiting_input")).send)
        self.assertFalse(self.dec(_snap(run_status="waiting_takeover")).send)
        self.assertFalse(self.dec(_snap(last_message_text="Which list should I use?")).send)
        self.assertFalse(self.dec(_snap(last_message_text="Let me know when to go on.")).send)
        self.assertTrue(self.dec(_snap(last_message_text="Saved 40 of 591. Next batch.")).send)

    def test_failed_cancelled_or_owner_spoke_last(self):
        self.assertFalse(self.dec(_snap(run_status="failed")).send)
        self.assertFalse(self.dec(_snap(run_status="cancelled")).send)
        self.assertFalse(self.dec(_snap(run_status="running")).send)
        self.assertFalse(self.dec(_snap(last_message_from_owner=True, last_message_at=101.0)).send)

    def test_caps(self):
        sig = k.signature_of(_snap(), self.pol)
        st = k.StickState(day="2026-11-09", continues_today=20)
        self.assertIn("daily", self.dec(state=st).reason)
        st = k.StickState(last_continue_at=990.0)
        self.assertIn("too soon", self.dec(state=st).reason)
        self.assertIn("spend", self.dec(_snap(spend_today=100.0)).reason)
        self.assertIn("spend", self.dec(_snap(spend_today=5.0), pol=k.Policy()).reason)  # default cap: 5 USD a day
        self.assertIn("spend", self.dec(pol=k.Policy(max_spend_per_day=0)).reason)  # 0 = no spend allowed
        st = k.StickState(last_signature=sig, tries_on_signature=3)
        self.assertIn("stalled", self.dec(state=st).reason)
        # progress (pending work changed) resets the try count
        st = k.StickState(last_signature="old", tries_on_signature=3)
        self.assertTrue(self.dec(state=st).send)

    def test_label_resets_when_open_work_changed(self):
        snap = _snap()
        same = k.StickState(last_signature=k.signature_of(snap, self.pol), tries_on_signature=2)
        self.assertIn("auto-continue 3/3", k.continue_text(snap, same, self.pol))
        changed = k.StickState(last_signature="old", tries_on_signature=2)
        self.assertIn("auto-continue 1/3", k.continue_text(snap, changed, self.pol))

    def test_check_stick_sends_once_and_updates_state(self):
        sent = []

        class C:
            def snapshot(self, bot_id):
                return _snap()

            def send(self, bot_id, text, nonce):
                sent.append((bot_id, text, nonce))

        d1, st = k.check_stick(C(), "b1", self.pol, k.StickState(), now=1000.0, today="2026-11-09")
        self.assertTrue(d1.send)
        self.assertEqual(len(sent), 1)
        self.assertIn("auto-continue 1/3", sent[0][1])
        self.assertIn("Process the list", sent[0][1])
        d2, st = k.check_stick(C(), "b1", self.pol, st, now=1010.0, today="2026-11-09")
        self.assertFalse(d2.send)  # within the minimum gap
        self.assertEqual(len(sent), 1)
        off = k.check_stick(C(), "b1", k.Policy(enabled=False), k.StickState(), now=2000.0)[0]
        self.assertFalse(off.send)
        self.assertEqual(len(sent), 1)


if __name__ == "__main__":
    unittest.main()


import reporting_lines as r  # noqa: E402


def _org():
    return {"sticks": {
        "hr": {"role": "hr", "reports_to": None, "created_by": None, "active": True},
        "cos": {"role": "chief_of_staff", "reports_to": None, "created_by": "hr", "active": True},
        "a": {"role": "x", "reports_to": "cos", "created_by": "hr", "active": True},
        "b": {"role": "x", "reports_to": "cos", "created_by": "a", "active": True},
    }}


class ReportingLines(unittest.TestCase):
    def test_ping_goes_to_reports_to_not_creator(self):
        st = _org()
        self.assertEqual(r.route_ping(st, "b", "done")["to"], "cos")  # creator is a
        self.assertEqual(r.route_ping(st, "cos", "x")["to"], "owner")

    def test_stick_cannot_change_own_line(self):
        st = _org()
        with self.assertRaises(r.ReportingError):
            r.set_reports_to(st, "a", "a", None, "promote me")
        with self.assertRaises(r.ReportingError):
            r.set_reports_to(st, "hr", "hr", "cos", "self")  # not even HR for itself

    def test_manager_must_go_through_hr(self):
        st = _org()
        with self.assertRaises(r.ReportingError):
            r.set_reports_to(st, "cos", "b", "a", "reshuffle")
        r.set_reports_to(st, "hr", "b", "a", "b now reports to a")
        self.assertEqual(r.route_ping(st, "b", "hi")["to"], "a")  # follows at once
        self.assertEqual(st["log"][-1]["from"], "cos")

    def test_owner_may_and_loops_refused(self):
        st = _org()
        r.set_reports_to(st, "owner", "a", None, "promoted")
        self.assertIsNone(st["sticks"]["a"]["reports_to"])
        with self.assertRaises(r.ReportingError):
            r.set_reports_to(st, "owner", "cos", "b", "loop")  # b -> cos already
        with self.assertRaises(r.ReportingError):
            r.set_reports_to(st, "owner", "a", "b", " ")

    def test_ping_short_dedupe_inactive_manager(self):
        st = _org()
        long = r.route_ping(st, "a", "x" * 400)
        self.assertEqual(len(long["text"]), r.PING_MAX)
        self.assertIsNone(r.route_ping(st, "a", "x" * 400, pending=[long]))
        st["sticks"]["cos"]["active"] = False
        self.assertEqual(r.route_ping(st, "a", "hi")["to"], "owner")

    def test_create_through_hr_only(self):
        st = _org()
        with self.assertRaises(r.ReportingError):
            r.create_stick(st, "cos", "c", "x", "cos")
        r.create_stick(st, "hr", "c", "x", "cos")
        self.assertEqual(st["sticks"]["c"]["reports_to"], "cos")
        self.assertEqual(st["sticks"]["c"]["created_by"], "hr")


class BuildEnvTests(unittest.TestCase):
    def test_the_build_environment_has_no_org_token_or_token_bearing_git_config(self):
        env = s.build_env({
            "PATH": "/usr/bin",
            "GH_TOKEN": "t1",
            "GITHUB_TOKEN": "t2",
            "MONOREPO_PAT": "t3",
            "GIT_CONFIG_KEY_0": "url.https://x-access-token:t3@github.com/.insteadOf",
            "CI": "true",
        })
        self.assertEqual(env, {"PATH": "/usr/bin", "CI": "true"})

    def test_the_overlay_build_is_started_with_that_environment(self):
        seen = {}

        def fake_run(cmd, check=True, env=None, **_):
            seen["env"] = env
            return subprocess.CompletedProcess(cmd, 0, "", "")

        original = s.run
        s.run = fake_run
        try:
            os.environ["GH_TOKEN"] = "org-token-for-the-check"
            s.build_overlay("v9.9.9", Path(tempfile.gettempdir()) / "unused-build-dir")
        finally:
            s.run = original
            os.environ.pop("GH_TOKEN", None)
        self.assertNotIn("GH_TOKEN", seen["env"])
        self.assertNotIn("org-token-for-the-check", seen["env"].values())
