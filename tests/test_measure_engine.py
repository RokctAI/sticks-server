import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import measure_engine as m  # noqa: E402


class ProcStatus(unittest.TestCase):
    def test_reads_vmrss_in_kb(self):
        text = "Name:\tnode\nVmPeak:\t  900000 kB\nVmRSS:\t  123456 kB\nThreads:\t11\n"
        self.assertEqual(m.vmrss_kb(text), 123456)

    def test_missing_vmrss_counts_as_zero(self):
        self.assertEqual(m.vmrss_kb("Name:\tgone\n"), 0)


class ProcessTree(unittest.TestCase):
    def test_root_and_all_descendants_only(self):
        # 1 -> 10 -> {11, 12 -> 13}; 99 is unrelated.
        table = {1: 0, 10: 1, 11: 10, 12: 10, 13: 12, 99: 0}
        self.assertEqual(sorted(m.descendants(10, table)), [10, 11, 12, 13])

    def test_a_lone_root(self):
        self.assertEqual(m.descendants(5, {5: 1}), [5])


class Summary(unittest.TestCase):
    def test_both_runs_are_reported_with_their_process_counts(self):
        text = m.format_summary([
            ("tsx (source, as before)", 2048 * 1024 // 2, 3, 2.5),
            ("built (esbuild bundle, plain node)", 150 * 1024, 1, None),
        ])
        self.assertIn("| tsx (source, as before) | 1024.0 MB | 3 | 2.50 s |", text)
        self.assertIn("| built (esbuild bundle, plain node) | 150.0 MB | 1 | not measured |", text)
        self.assertIn("| built (esbuild bundle, plain node) | 150.0 MB | 1 |", text)
        self.assertIn("postgres:18-alpine", text)

    def test_the_table_names_both_columns(self):
        text = m.format_summary([("x", 1024, 1, 1.0)])
        self.assertIn("| Run | Idle RSS, engine process tree | Processes in the tree | Cold start to first response (target 3 s) |", text)
        self.assertEqual(m.COLD_START_TARGET_SECONDS, 3.0)


class Bundler(unittest.TestCase):
    def test_node_modules_stay_external_and_workspace_packages_are_bundled(self):
        js = m.BUNDLER_JS
        self.assertIn("external: true", js)
        self.assertIn("node_modules", js)
        # Workspace packages (not under node_modules) fall through to esbuild's own bundling.
        self.assertIn("return undefined;", js)

    def test_bundle_targets_the_engine_entry_and_one_output_file(self):
        self.assertIn('"apps/sticks-engine/src/index.ts"', m.BUNDLER_JS)
        self.assertIn('"apps/sticks-engine/dist/sticks-engine.mjs"', m.BUNDLER_JS)
        self.assertIn('format: "esm"', m.BUNDLER_JS)
        self.assertIn('platform: "node"', m.BUNDLER_JS)

    def test_the_bundle_keeps_the_same_depth_for_the_packages_path(self):
        # engine.ts resolves ../../../packages from its own folder; dist/ sits at the same depth as src/.
        self.assertEqual(Path(m.BUNDLE_OUT).parent.parts[:-1], Path(m.ENGINE_ENTRY).parent.parts[:-1])


class PackageOfFrame(unittest.TestCase):
    def test_unscoped_and_scoped_packages_under_node_modules(self):
        self.assertEqual(m.package_of("file:///w/node_modules/.pnpm/hono@4/node_modules/hono/dist/index.js"), "hono")
        self.assertEqual(m.package_of("/w/node_modules/@prisma/client/runtime/library.js"), "@prisma/client")

    def test_the_last_node_modules_segment_wins(self):
        url = "/w/node_modules/.pnpm/a@1/node_modules/a/node_modules/b/index.js"
        self.assertEqual(m.package_of(url), "b")

    def test_the_bundled_engine_file_is_one_label(self):
        self.assertEqual(m.package_of("file:///w/apps/sticks-engine/dist/sticks-engine.mjs"), m.BUNDLED_LABEL)

    def test_no_url_is_node_itself(self):
        self.assertEqual(m.package_of(""), "node internals")

    def test_the_other_row_is_split_by_url_prefix(self):
        self.assertEqual(m.package_of("node:internal/fs"), "node: builtins")
        self.assertEqual(m.package_of("eval"), "eval / anonymous")
        self.assertEqual(m.package_of("<anonymous>"), "eval / anonymous")
        self.assertEqual(m.package_of("file:///w/packages/x/src/y.ts"), "file: outside node_modules")
        self.assertEqual(m.package_of("/w/packages/x/src/y.ts"), "file: outside node_modules")
        self.assertEqual(m.package_of("something-else"), "other (no file path)")


class AggregateProfile(unittest.TestCase):
    def test_sums_self_size_per_package_over_the_whole_tree(self):
        root = {
            "callFrame": {"url": "", "functionName": "(root)"},
            "selfSize": 0,
            "children": [
                {"callFrame": {"url": "file:///w/node_modules/hono/i.js"}, "selfSize": 100,
                 "children": [{"callFrame": {"url": "file:///w/node_modules/hono/j.js"}, "selfSize": 50,
                               "children": []}]},
                {"callFrame": {"url": "file:///w/node_modules/zod/z.js"}, "selfSize": 30, "children": []},
            ],
        }
        totals, total = m.aggregate_profile(root)
        self.assertEqual(totals["hono"], 150)
        self.assertEqual(totals["zod"], 30)
        self.assertEqual(total, 180)

    def test_table_ranks_largest_first_and_caps_at_fifteen(self):
        totals = {f"pkg{i}": i * 1024 * 1024 for i in range(1, 30)}
        text = m.format_profile_table(totals, sum(totals.values()))
        rows = [line for line in text.splitlines() if line.startswith("| ") and "pkg" in line]
        self.assertEqual(len(rows), m.PROFILE_TOP)
        self.assertIn("| 1 | pkg29 |", rows[0])
        self.assertIn("allocation-site attribution", text)


if __name__ == "__main__":
    unittest.main()


class LoadGate(unittest.TestCase):
    def test_percentile_nearest_rank(self):
        values = sorted(float(v) for v in range(1, 101))
        self.assertEqual(m.percentile(values, 0.95), 95.0)
        self.assertEqual(m.percentile(values, 0.50), 50.0)
        self.assertEqual(m.percentile([], 0.95), 0.0)

    def _round(self, failures=0, p95=10.0, rss_kb=100_000, heap_mb=100):
        return {"served": 1000, "failures": failures, "p50": 5.0, "p95": p95, "p99": 20.0, "rss_kb": rss_kb,
                "heap_bytes": heap_mb * 1024 * 1024}

    def test_clean_rounds_pass(self):
        # Round 1 warms up: growth after it is not a leak.
        self.assertEqual(m.gate_findings([self._round(rss_kb=70_000), self._round(), self._round(rss_kb=110_000)]), [])

    def test_failures_and_slow_answers_break_the_gate(self):
        findings = m.gate_findings([self._round(), self._round(), self._round(failures=2, p95=400.0, rss_kb=130_000)])
        self.assertEqual(len(findings), 2)
        self.assertIn("2 failed requests", findings[0])
        self.assertIn("p95 400 ms", findings[1])

    def test_engine_warnings_are_found_once_without_pid(self):
        text = ("(node:15) MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 SIGTERM listeners\n"
                "(Use `node --trace-warnings ...` to show where the warning was created)\n"
                "(node:15) MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 SIGTERM listeners\n"
                "plain log line\n")
        self.assertEqual(m.engine_warnings(text), [
            "MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 SIGTERM listeners"])

    def test_an_engine_warning_breaks_the_gate(self):
        last = dict(self._round(), warnings=["PromiseRejectionHandledWarning: Promise rejection was handled asynchronously"])
        findings = m.gate_findings([self._round(), self._round(), last])
        self.assertEqual(findings, ["engine warning: PromiseRejectionHandledWarning: Promise rejection was handled asynchronously"])

    def test_heap_growth_over_both_limits_breaks_the_gate(self):
        findings = m.gate_findings([self._round(), self._round(), self._round(heap_mb=120)])
        self.assertEqual(len(findings), 1)
        self.assertIn("heap after collection grew 20% (20.0 MB)", findings[0])

    def test_small_heap_growth_passes(self):
        # 30 % but only 3 MB: noise on a small heap, not a leak.
        self.assertEqual(m.gate_findings([self._round(heap_mb=10), self._round(heap_mb=10),
                                          self._round(heap_mb=13)]), [])

    def test_an_unread_heap_fails_the_gate(self):
        findings = m.gate_findings([self._round(), self._round(heap_mb=0), self._round()])
        self.assertEqual(findings, ["the heap after a full collection was not read"])

    def test_probe_writes_heap_after_collection(self):
        import shutil
        import subprocess
        import tempfile
        node = shutil.which("node")
        if node is None:
            self.skipTest("node is not installed")
        with tempfile.TemporaryDirectory() as tmp:
            probe = Path(tmp) / "probe.cjs"
            probe.write_text(m.HEAP_PROBE_JS, encoding="utf-8")
            heap_file = Path(tmp) / "heap"
            # -e runs after --require, so "ready" means the probe's SIGUSR2 handler is installed. Signalling
            # earlier hits node's default SIGUSR2 action on a slow runner and the heap is never written.
            proc = subprocess.Popen([node, "--expose-gc", "--require", str(probe), "-e",
                                     "console.log('ready'); setInterval(() => {}, 1000)"],
                                    env={"STICKS_MEASURE_HEAP_FILE": str(heap_file), "PATH": ""},
                                    stdout=subprocess.PIPE, text=True)
            try:
                self.assertEqual(proc.stdout.readline().strip(), "ready")
                self.assertGreater(m.read_heap(proc, heap_file), 0)
            finally:
                proc.kill()
                proc.wait()

    def test_rss_growth_is_reported_from_round_2(self):
        rounds = [self._round(rss_kb=50_000), self._round(), self._round(rss_kb=130_000)]
        self.assertAlmostEqual(m.rss_growth(rounds), 0.30)
        self.assertIsNone(m.rss_growth(rounds[:2]))
        self.assertIn("+30% (reported, not gated)", m.format_load(rounds, []))

    def test_summary_names_the_verdict(self):
        text = m.format_load([self._round()], [])
        self.assertIn("| 1 | 1000 |", text)
        self.assertIn("| 100.0 MB |", text)
        self.assertIn("Gate: passed.", text)

    def test_load_round_counts_served_and_5xx(self):
        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(500 if self.path == "/broken" else 200)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            base = f"http://127.0.0.1:{server.server_address[1]}"
            served, failed = m.load_round(base + "/ok", 4, 0.5)
            self.assertGreater(len(served), 0)
            self.assertEqual(failed, 0)
            served, failed = m.load_round(base + "/broken", 2, 0.3)
            self.assertEqual(served, [])
            self.assertGreater(failed, 0)
        finally:
            server.shutdown()


class SignedInLoad(unittest.TestCase):
    def test_bearer_matches_the_engine_signature(self):
        import shutil
        import subprocess
        node = shutil.which("node")
        if node is None:
            self.skipTest("node is not installed")
        raw = "ab" * 24
        expected = subprocess.run(
            [node, "-e", "const c=require('node:crypto');process.stdout.write(process.argv[1]+'.'+"
                         "c.createHmac('sha256',process.argv[2]).update(process.argv[1]).digest('base64'))",
             raw, m.AUTH_SECRET], capture_output=True, text=True, check=True).stdout
        self.assertEqual(m.signed_in_bearer(m.AUTH_SECRET, raw), expected)

    def test_signed_in_rounds_fail_on_failures_and_slow_answers(self):
        ok = {"served": 10, "failures": 0, "p50": 5.0, "p95": 20.0, "p99": 30.0}
        self.assertEqual(m.signed_in_findings([ok]), [])
        bad = dict(ok, failures=3, p95=400.0, codes={"HTTP 401": 3})
        self.assertEqual(m.signed_in_findings([bad]), [
            "signed-in round 1: 3 failed requests (HTTP 401 x3)",
            "signed-in round 1: p95 400 ms over 250 ms"])

    def test_strict_load_counts_401_as_failed(self):
        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.send_response(401 if self.headers.get("Authorization") is None else 200)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{server.server_address[1]}/rpc/bots/list"
            served, failed = m.load_round(url, 2, 0.3, body=m.SIGNED_IN_BODY, strict=True)
            self.assertEqual(served, [])
            self.assertGreater(failed, 0)
            served, failed = m.load_round(url, 2, 0.3, body=m.SIGNED_IN_BODY,
                                          headers={"Authorization": "Bearer x"}, strict=True)
            self.assertGreater(len(served), 0)
            self.assertEqual(failed, 0)
        finally:
            server.shutdown()
