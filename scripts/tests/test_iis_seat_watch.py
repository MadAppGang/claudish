"""Pins for scripts/iis-seat-watch.py (#1666 — watch the WAN gate per seat).

The prototype and its first nine pins came from myia-po-2023:claudish, the seat
that can read the IIS log (it cannot push, so the pull request is opened in
another seat's name). Each pin added when the pull request was opened names the
mutant it kills; the bench is described in the pull request. The pins added
for the hub-probe model filter (the review of #2090) name theirs the same way.

Every child read passes encoding="utf-8", errors="replace" (#1186/#1196): the
prototype's `text=True` read with the seat's locale, which the directory's
static guard (test_subprocess_encoding_contract.py) refuses.
"""
import importlib.util
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("iis_seat_watch", pathlib.Path(__file__).parents[1] / "iis-seat-watch.py")
watch = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(watch)


def run_watch(*arguments):
    return subprocess.run([sys.executable, "-I", "-B", str(pathlib.Path(__file__).parents[1] / "iis-seat-watch.py"), *arguments],
                          capture_output=True, encoding="utf-8", errors="replace")


class SeatWatchTests(unittest.TestCase):
    def test_drop_and_port80_and_privacy(self):
        fields = "#Fields: date time c-ip cs-method cs-uri-stem s-port sc-status sc-win32-status X-Claudish-Machine\n"
        rows = []
        for minute in (0, 10, 20):
            rows.extend([f"2026-12-11 13:{minute:02}:00 192.0.2.1 POST /v1/messages 443 200 0 myia-po-2027\n"] * 10)
        for minute in (30, 40, 50):
            rows.append(f"2026-12-11 13:{minute:02}:00 192.0.2.1 GET /health 443 200 0 myia-po-2027\n")
        rows.append("2026-12-11 13:32:57 192.0.2.1 POST /v1/messages 80 301 0 myia-po-2027\n")
        rows.append("2026-12-11 13:50:00 192.0.2.1 GET /health 443 200 0 192.0.2.1\n")
        rows.append("2026-12-11 13:50:00 192.0.2.1 GET /health 443 200 0 myia-po-2027:192.0.2.1\n")
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text(fields + "".join(rows), encoding="utf-8")
            buckets, skipped = watch.read_log(path)
            result = list(watch.report(buckets))
        self.assertEqual(skipped, 0)
        incident = [r for r in result if r["seat"] == "myia-po-2027"]
        self.assertTrue(any(r["flag_a"] for r in incident))
        self.assertTrue(any(r["flag_b"] for r in incident))
        self.assertEqual(next(r["first_post80_utc"] for r in incident if r["flag_b"]), "2026-12-11T13:32:57Z")
        self.assertEqual([r["bucket_utc"] for r in result if r["flag_b"]], ["2026-12-11T13:30:00Z"])
        self.assertFalse(any(r["flag_a"] for r in incident[:3]))
        self.assertEqual(incident[0]["flag_a_reason"], "insufficient-baseline")
        self.assertNotIn("192.0.2.1", str(result))
        self.assertTrue(any(r["seat"] == "unknown" for r in result))

    def test_200_with_reset_is_not_served_and_missing_status_is_unknown(self):
        fields = "#Fields: date time c-ip cs-method cs-uri-stem s-port sc-status sc-win32-status X-Claudish-Machine\n"
        rows = ("2026-12-11 13:00:00 192.0.2.1 POST /v1/messages 443 200 64 myia-po-2027\n"
                "2026-12-11 13:00:01 192.0.2.1 POST /v1/messages 443 200 0 myia-po-2027\n")
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text(fields + rows, encoding="utf-8")
            buckets, _ = watch.read_log(path)
            row = list(watch.report(buckets))[0]
            self.assertEqual(row["post443_by_status"]["200"], 2)
            self.assertEqual(row["served_30m"], 1)
            path.write_text(fields.replace(" sc-win32-status", "") + rows.replace(" 64 myia", " myia").replace(" 0 myia", " myia"), encoding="utf-8")
            buckets, _ = watch.read_log(path)
            row = list(watch.report(buckets))[0]
            self.assertIsNone(row["flag_a"])
            self.assertTrue(row["served_status_unknown"])

    def test_hub_candidates_are_bounded_by_signature_and_seat(self):
        # The refused lines ask the probe model: each is left out by the one
        # condition it pins, never by the model.
        probe = "claude-haiku-4-5-20251001"
        log = (f"2026-12-11T13:07:55.123456789Z [claudish] [Request] model={probe} handler=x src=relay stream msgs=1 max_tokens=100 machine=myia-po-2027 ua=Bun/1.4.5\n"
               f"2026-12-11T13:08:00Z [claudish] [Request] model={probe} handler=x src=relay stream msgs=1 max_tokens=100 machine=myia-po-2027 ua=Bun/1.5.0\n"
               f"2026-12-11T13:08:01Z [claudish] [Request] model={probe} handler=x src=relay stream msgs=1 max_tokens=100 machine=myia-po-2027 ua=curl/8\n"
               f"2026-12-11T13:08:02Z [claudish] [Request] model={probe} msgs=2 max_tokens=100 machine=myia-po-2027 ua=Bun/1.4.5\n"
               f"2026-12-11T13:08:03Z [claudish] [Request] model={probe} msgs=1 max_tokens=101 machine=myia-po-2027 ua=Bun/1.4.5\n"
               f"2026-12-11T13:08:04Z [claudish] [Request] model={probe} msgs=1 max_tokens=100 machine=myia-po-2027 ua=Bun/\n"
               "2026-12-11T13:08:05Z [claudish] [Request] handler=x src=relay stream msgs=1 max_tokens=100 machine=myia-po-2027 ua=Bun/1.4.5\n")
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "hub.log"
            path.write_text(log, encoding="utf-8")
            counts, fallbacks = watch.read_hub_candidates(path)
        self.assertEqual(sum(counts.values()), 2)
        self.assertEqual(next(iter(counts))[0], "myia-po-2027")
        self.assertEqual(sum(fallbacks.values()), 0)

    def test_hub_candidates_tell_the_watchdog_probe_by_its_model(self):
        # Kills "C model not compared", "compared by prefix" and "second
        # attempt counted as a probe". The watchdog of a seat's host sends the
        # probe's shape (one message, max_tokens=100, forwarded by the sidecar)
        # on glm-5.2, every 5 or 15 minutes: on the hub log of 28/12-29/12,
        # 114 of its 124 signature lines were that probe (review of #2090).
        line = "2026-12-11T13:07:0{}Z [claudish] [Request] model={} handler=x src=direct stream msgs=1 max_tokens=100 machine={} ua=Bun/1.4.5\n"
        log = "".join(line.format(second, model, seat) for second, (model, seat) in enumerate([
            ("glm-5.2", "myia-po-2026"), ("glm-5.2", "myia-po-2026"), ("glm-5.2", "myia-po-2026"),
            ("glm-5.2", "myia-po-2023"),
            ("claude-haiku-4-5-20251001", "myia-po-2027"), ("glm-5.3", "myia-po-2027"),
            ("claude-haiku-4-5", "myia-po-2028"), ("claude-haiku-4-5-20251001x", "myia-po-2028"),
        ]))
        import datetime as dt
        bucket = dt.datetime(2026, 12, 11, 13)
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "hub.log"
            path.write_text(log, encoding="utf-8")
            counts, fallbacks = watch.read_hub_candidates(path)
            self.assertEqual(counts, {("myia-po-2027", bucket): 1})
            self.assertEqual(fallbacks, {("myia-po-2027", bucket): 1})
            # A seat that overrides the relay's models names them.
            counts, fallbacks = watch.read_hub_candidates(path, "glm-5.2", "")
            self.assertEqual(counts, {("myia-po-2026", bucket): 3, ("myia-po-2023", bucket): 1})
            self.assertEqual(fallbacks, {})

    def test_cli_names_its_models_and_keeps_a_seat_seen_by_a_fallback_line(self):
        # Kills "--probe-model ignored", "--probe-fallback-model ignored",
        # "header names the default, not the value", "fallback lines of another
        # day not left out", "a seat seen only by a fallback line dropped" and
        # "last-30 fallback sum dropped".
        import json
        fields = "#Fields: date time c-ip cs-method cs-uri-stem s-port sc-status X-Claudish-Machine\n"
        line = "{} [claudish] [Request] model={} handler=x src=direct stream msgs=1 max_tokens=100 machine={} ua=Bun/1.4.5\n"
        hub_lines = [
            ("2026-12-11T13:41:00Z", "glm-5.2", "myia-po-2026"),
            ("2026-12-11T13:46:00Z", "glm-5.2", "myia-po-2026"),
            ("2026-12-11T13:42:00Z", "claude-haiku-4-5-20251001", "myia-po-2024"),
            ("2026-12-11T13:43:00Z", "glm-5.3", "myia-po-2029"),
            ("2026-12-12T13:43:00Z", "claude-haiku-4-5-20251001", "myia-po-2028"),
            ("2026-12-12T13:44:00Z", "glm-5.3", "myia-po-2027"),
        ]
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text(fields + "2026-12-11 13:55:00 192.0.2.1 GET /health 443 200 myia-po-2026\n", encoding="utf-8")
            hub = pathlib.Path(temp) / "hub.log"
            hub.write_text("".join(line.format(*item) for item in hub_lines), encoding="utf-8")
            command = [str(path), "--hub-log", str(hub), "--last30-ending", "2026-12-11T14:00:00Z"]
            runs = {
                "default": run_watch(*command),
                "watchdog": run_watch(*command, "--probe-model", "glm-5.2", "--probe-fallback-model", ""),
                "fallback": run_watch(*command, "--probe-fallback-model", "glm-5.2"),
                "day": run_watch(str(path), "--hub-log", str(hub)),
                "empty": run_watch(*command, "--probe-model", ""),
            }
        self.assertNotIn("192.0.2.", runs["default"].stdout)
        for name in ("default", "watchdog", "fallback", "day"):
            self.assertEqual(runs[name].returncode, 0, runs[name].stderr)
        self.assertNotEqual(runs["empty"].returncode, 0)
        self.assertIn("--probe-model must not be empty", runs["empty"].stderr)
        output = {name: [json.loads(line) for line in runs[name].stdout.splitlines()] for name in ("default", "watchdog", "fallback", "day")}
        self.assertEqual([output[name][0]["hub_probe_model"] for name in output], ["claude-haiku-4-5-20251001", "glm-5.2", "claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001"])
        self.assertEqual([output[name][0]["hub_probe_fallback_model"] for name in output], ["glm-5.3", "", "glm-5.2", "glm-5.3"])
        # Two lines fall on the other day, one per model: each run leaves out
        # those asking a model it does not count.
        self.assertEqual([output[name][0]["hub_candidates_outside_day"] for name in output], [2, 0, 1, 2])
        rows = {name: {row["seat"]: row for row in output[name][1:]} for name in output}
        self.assertEqual([sorted(rows[name]) for name in rows], [["myia-po-2024", "myia-po-2026", "myia-po-2029"], ["myia-po-2026"], ["myia-po-2024", "myia-po-2026"], ["myia-po-2024", "myia-po-2026", "myia-po-2029"]])
        pairs = lambda row: (row["hub_probe_candidates_30m"], row["hub_probe_fallback_candidates_30m"])
        # A seat seen at the hub only keeps its line, by a probe line as by a fallback one.
        self.assertEqual(pairs(rows["default"]["myia-po-2024"]), (1, 0))
        self.assertEqual(pairs(rows["default"]["myia-po-2029"]), (0, 1))
        self.assertEqual(rows["default"]["myia-po-2029"]["window_seat_buckets_with_rows"], 0)
        self.assertEqual(pairs(rows["watchdog"]["myia-po-2026"]), (2, 0))
        self.assertEqual(pairs(rows["fallback"]["myia-po-2024"]), (1, 0))
        self.assertEqual(pairs(rows["fallback"]["myia-po-2026"]), (0, 2))
        # The whole-day form keeps the two counts apart bucket by bucket.
        day = {(row["seat"], row["bucket_utc"]): (row["hub_probe_candidates"], row["hub_probe_fallback_candidates"]) for row in output["day"][1:]}
        self.assertEqual(day, {("myia-po-2024", "2026-12-11T13:40:00Z"): (1, 0), ("myia-po-2026", "2026-12-11T13:50:00Z"): (0, 0), ("myia-po-2029", "2026-12-11T13:40:00Z"): (0, 1)})

    def test_probe_models_are_the_relay_ones(self):
        # The comparison is exact: if the relay changes a probe model and this
        # reader keeps the old id, part C silently counts nothing.
        relay = pathlib.Path(__file__).resolve().parents[2] / "packages" / "cli" / "src" / "fork" / "server" / "relay.ts"
        source = relay.read_text(encoding="utf-8")
        for name, expected in (("DEFAULT_PROBE_MODEL", watch.DEFAULT_PROBE_MODEL), ("DEFAULT_PROBE_FALLBACK_MODEL", watch.DEFAULT_PROBE_FALLBACK_MODEL)):
            declared = re.search(r'const ' + name + r' = "([^"]+)";', source)
            self.assertIsNotNone(declared, name + " is no longer declared in relay.ts: move this pin with it")
            self.assertEqual(declared.group(1), expected)

    def test_last30_cli_reports_port80_in_previous_bucket(self):
        fields = "#Fields: date time c-ip cs-method cs-uri-stem s-port sc-status X-Claudish-Machine\n"
        rows = ("2026-12-11 13:10:00 192.0.2.3 GET /health 443 200 myia-po-2029\n"
                "2026-12-11 13:32:57 192.0.2.1 POST /v1/messages 80 301 myia-po-2027\n"
                "2026-12-11 13:45:00 192.0.2.2 GET /health 443 200 myia-po-2028\n"
                "2026-12-11 13:55:00 192.0.2.1 GET /health 443 200 myia-po-2027\n"
                "2026-12-11 13:55:00 192.0.2.2 GET /health 443 200 myia-po-2028\n")
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text(fields + rows, encoding="utf-8")
            hub = pathlib.Path(temp) / "hub.log"
            hub.write_text("2026-12-11T13:41:00Z [claudish] [Request] model=claude-haiku-4-5-20251001 handler=x src=relay stream msgs=1 max_tokens=100 machine=myia-po-2027 ua=Bun/1.4.5\n"
                           "2026-12-12T13:41:00Z [claudish] [Request] model=claude-haiku-4-5-20251001 handler=x src=relay stream msgs=1 max_tokens=100 machine=myia-po-2027 ua=Bun/1.4.5\n", encoding="utf-8")
            run = subprocess.run([sys.executable, "-I", "-B", str(pathlib.Path(__file__).parents[1] / "iis-seat-watch.py"), str(path), "--hub-log", str(hub), "--last30-ending", "2026-12-11T14:00:00Z"], capture_output=True, encoding="utf-8", errors="replace", check=True)
        import json
        output = [json.loads(line) for line in run.stdout.splitlines()]
        self.assertEqual(len(output), 4)
        self.assertEqual(output[0]["hub_candidates_outside_day"], 1)
        by_seat = {row["seat"]: row for row in output[1:]}
        # A seat last seen before the window still gets its line: silence is printed, never dropped.
        self.assertEqual(sorted(by_seat), ["myia-po-2027", "myia-po-2028", "myia-po-2029"])
        port80 = by_seat["myia-po-2027"]
        self.assertEqual(port80["bucket_utc"], "2026-12-11T13:50:00Z")
        self.assertEqual(port80["window_end_utc"], "2026-12-11T14:00:00Z")
        self.assertTrue(port80["flag_b_30m"])
        self.assertEqual(port80["post80_30m"], 1)
        self.assertEqual(port80["first_post80_30m_utc"], "2026-12-11T13:32:57Z")
        self.assertEqual(port80["hub_probe_candidates_30m"], 1)
        self.assertEqual(port80["hub_probe_fallback_candidates_30m"], 0)
        self.assertIsNone(port80["hub_deep_probes"])
        quiet = by_seat["myia-po-2028"]
        self.assertFalse(quiet["flag_b_30m"])
        self.assertEqual(quiet["post80_30m"], 0)
        self.assertIsNone(quiet["first_post80_30m_utc"])
        self.assertEqual(quiet["hub_probe_candidates_30m"], 0)
        self.assertEqual(quiet["hub_probe_fallback_candidates_30m"], 0)
        silent = by_seat["myia-po-2029"]
        self.assertEqual(silent["window_seat_buckets_with_rows"], 0)
        self.assertEqual(silent["health_30m"], 0)
        self.assertIsNone(silent["flag_a"])
        self.assertEqual(silent["post80_30m"], 0)
        self.assertNotIn("192.0.2.", run.stdout)

    def test_unobserved_end_and_unattributed_seat(self):
        from datetime import datetime
        self.assertEqual(watch.seat_name('myia-po-2027:192.0.2.1'), 'myia-po-2027')
        t = datetime(2026, 12, 11, 13)
        row = next(watch.report({('unknown', t): {'health': 1}}))
        self.assertEqual(row['flag_a_reason'], 'unattributed-aggregate')
        self.assertEqual(row['source_coverage'], 'unverified')
        self.assertEqual(row['window_seat_buckets_with_rows'], 1)
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / 'fixture.log'
            path.write_text('#Fields: date time cs-method cs-uri-stem s-port sc-status X-Claudish-Machine\n'
                            '2026-12-11 13:00:00 GET /health 443 200 myia-po-2027\n', encoding='utf-8')
            run = subprocess.run([sys.executable, '-I', '-B', str(pathlib.Path(__file__).parents[1] / "iis-seat-watch.py"), str(path), '--last30-ending', '2026-12-11T14:00:00Z'], capture_output=True, encoding="utf-8", errors="replace")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn('coverage is unknown', run.stderr)
        self.assertEqual(run.stdout, '')

    def test_multi_day_requires_selection(self):
        fields = "#Fields: date time c-ip cs-method cs-uri-stem s-port sc-status X-Claudish-Machine\n"
        rows = ("2026-12-10 23:59:59 192.0.2.1 GET /health 443 200 myia-po-2027\n"
                "2026-12-11 00:00:01 192.0.2.1 GET /health 443 200 myia-po-2027\n")
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text(fields + rows, encoding="utf-8")
            command = [sys.executable, "-I", "-B", str(pathlib.Path(__file__).parents[1] / "iis-seat-watch.py"), str(path)]
            ambiguous = subprocess.run(command, capture_output=True, encoding="utf-8", errors="replace")
            selected = subprocess.run(command + ["--day", "2026-12-11"], capture_output=True, encoding="utf-8", errors="replace", check=True)
        import json
        self.assertNotEqual(ambiguous.returncode, 0)
        self.assertIn("--day", ambiguous.stderr)
        records = [json.loads(line) for line in selected.stdout.splitlines()]
        self.assertEqual(records[0]["iis_buckets_outside_day"], 1)
        self.assertEqual(len(records), 2)
        self.assertTrue(records[1]["bucket_utc"].startswith("2026-12-11"))

    def test_empty_input_is_not_reported_as_zero_traffic(self):
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text("#Fields: date time c-ip\n", encoding="utf-8")
            run = subprocess.run([sys.executable, "-I", "-B", str(pathlib.Path(__file__).parents[1] / "iis-seat-watch.py"), str(path)], capture_output=True, encoding="utf-8", errors="replace")
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("coverage is unknown", run.stderr)
        self.assertEqual(run.stdout, "")

    def test_threshold_is_strict_and_unknown_rows_are_skipped(self):
        from datetime import datetime, timedelta
        t = datetime(2026, 12, 11, 13)
        buckets = {("myia-po-2027", t + timedelta(minutes=10 * i)): {"served": 10 if i < 3 else 0, "health": 1} for i in range(6)}
        buckets[("myia-po-2027", t + timedelta(minutes=50))]["served"] = 3
        self.assertFalse(list(watch.report(buckets))[-1]["flag_a"])
        buckets[("myia-po-2027", t + timedelta(minutes=50))]["served"] = 2
        self.assertTrue(list(watch.report(buckets))[-1]["flag_a"])
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text("#Fields: date time c-ip\n2026-12-11 13:00:00 192.0.2.1 extra\n", encoding="utf-8")
            _, skipped = watch.read_log(path)
            self.assertEqual(skipped, 1)

    def test_drop_requires_probes_and_threshold(self):
        from datetime import datetime, timedelta
        t = datetime(2026, 12, 11, 13)
        buckets = {("myia-po-2027", t + timedelta(minutes=10 * i)): {"served": 10 if i < 3 else 0} for i in range(6)}
        self.assertFalse(any(r["flag_a"] for r in watch.report(buckets)))
        buckets[("myia-po-2027", t + timedelta(minutes=30))]["health"] = 1
        results = list(watch.report(buckets))
        self.assertFalse(results[-1]["flag_a"], "stale health probes must not sustain an alert")

    def test_low_baseline_is_not_an_outage(self):
        # Kills "baseline minimum dropped": under ten served requests in the best
        # earlier window, a quiet half hour is not evidence of a drop.
        from datetime import datetime, timedelta
        t = datetime(2026, 12, 11, 13)
        buckets = {("myia-po-2027", t + timedelta(minutes=10 * i)): {"served": 3 if i < 3 else 0, "health": 1} for i in range(6)}
        last = list(watch.report(buckets))[-1]
        self.assertEqual(last["baseline_30m"], 9)
        self.assertIsNone(last["flag_a"])
        self.assertEqual(last["flag_a_reason"], "insufficient-baseline")

    def test_port80_counts_only_v1_posts_and_reports_the_earliest(self):
        # Kills "any URI on port 80" and "first POST 80 in file order, not earliest".
        fields = "#Fields: date time c-ip cs-method cs-uri-stem s-port sc-status X-Claudish-Machine\n"
        rows = ("2026-12-11 13:31:00 192.0.2.1 POST /api/hello 80 301 myia-po-2027\n"
                "2026-12-11 13:35:00 192.0.2.1 POST /v1/messages 80 301 myia-po-2027\n"
                "2026-12-11 13:32:57 192.0.2.1 POST /v1/messages 80 301 myia-po-2027\n")
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text(fields + rows, encoding="utf-8")
            buckets, skipped = watch.read_log(path)
        self.assertEqual(skipped, 0)
        row = list(watch.report(buckets))[0]
        self.assertEqual(row["post80"], 2)
        self.assertEqual(row["first_post80_utc"], "2026-12-11T13:32:57Z")
        self.assertTrue(row["flag_b"])

    def test_hub_candidates_outside_the_day_create_no_seat_or_bucket(self):
        # Kills "hub day filter dropped" (either count): the report is one UTC
        # day, at the gate and at the hub, for a probe line as for a fallback one.
        fields = "#Fields: date time c-ip cs-method cs-uri-stem s-port sc-status X-Claudish-Machine\n"
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "fixture.log"
            path.write_text(fields + "2026-12-11 13:45:00 192.0.2.1 GET /health 443 200 myia-po-2027\n", encoding="utf-8")
            hub = pathlib.Path(temp) / "hub.log"
            hub.write_text("2026-12-12T13:41:00Z [claudish] [Request] model=claude-haiku-4-5-20251001 handler=x src=direct stream msgs=1 max_tokens=100 machine=myia-po-2027 ua=Bun/1.4.5\n"
                           "2026-12-12T13:41:00Z [claudish] [Request] model=glm-5.3 handler=x src=direct stream msgs=1 max_tokens=100 machine=myia-po-2029 ua=Bun/1.4.5\n", encoding="utf-8")
            run = run_watch(str(path), "--hub-log", str(hub))
        import json
        self.assertEqual(run.returncode, 0, run.stderr)
        output = [json.loads(line) for line in run.stdout.splitlines()]
        self.assertEqual(output[0]["hub_candidates_outside_day"], 2)
        self.assertEqual([row["seat"] for row in output[1:]], ["myia-po-2027"])
        self.assertTrue(all(row["bucket_utc"].startswith("2026-12-11") for row in output[1:]))
        self.assertTrue(all((row["hub_probe_candidates"], row["hub_probe_fallback_candidates"]) == (0, 0) for row in output[1:]))
        self.assertNotIn("myia-po-2029", run.stdout)


if __name__ == "__main__":
    unittest.main()
