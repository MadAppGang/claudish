#!/usr/bin/env python3
"""Pins of the usage store -- grain B of #116 (#1698).

Run:
  python scripts/tests/test_usage_store.py [UsageStorePins[.test_name] ...]
Or under pytest:
  pytest scripts/tests/test_usage_store.py

Fixtures are written here, never read from a live ledger.  Each pin prints
what it measured: a threshold is read next to its value, never without it.
The mutations the issue names are shown by test_usage_store_mutants.py, which
runs the pins named here on a tree where one guard is broken.

What the review of #1703 asked is pinned the same way: WHO PAYS per lane and
the wire tables (pin 5), the BLIND sentence (pin 8), and three limits of
UsageStoreLimits -- a root that is not a directory, a file the pass cannot
read, a null key part.
"""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
USAGE_STORE = os.path.join(SCRIPTS, "usage_store.py")
USAGE_QUERY = os.path.join(SCRIPTS, "usage-query.py")
WINDOW = ("--since", "2026-12-06", "--until", "2026-12-07")
THRESHOLD_S = 1.0


def _load(name, *parts):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SCRIPTS, *parts))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


usage_store = _load("usage_store", "usage_store.py")
usage_query = _load("usage_query", "usage-query.py")
usage_dims = _load("usage_dims", "lib", "usage_dims.py")


def line(i=0, **over):
    """One `usage-ledger/1` line: the 35 keys, with the values a hub writes."""
    ts = "2026-12-06T10:%02d:%02d.%03dZ" % ((i // 60) % 60, i % 60, i % 1000)
    obj = {
        "v": 1, "ts": ts, "ts_req": ts, "instance": "inst-a", "req_n": i, "attempt": 0, "final": True,
        "machine": "m-a", "workspace": "ws-a", "cwd_tail": "ws-a", "session8": "s%07x" % (i % 5),
        "device8": "d1234567", "entrypoint": "cli", "workload": "interactive", "lane": "m-a:ws-a",
        "inbound_key": "k1", "subagent": False,
        "model_req": "claude-sonnet-5-5", "role": "sonnet", "provider": "cx", "model_served": "gpt-6.2-sol",
        "parser": "openai-responses-sse", "step": 0, "direction": None,
        "status": "ok", "http": 200, "stop_reason": "end_turn", "closed": True,
        "in": 100, "cache_read": 1000, "cache_create": 50, "out": 200, "ttft_ms": 1200, "elapsed_ms": 5400,
        "relay": "hub",
    }
    obj.update(over)
    return obj


def ndjson(lines):
    """The lines as the writer emits them.  ONE line is `[line(0)]`.

    A bare line OBJECT iterates as its keys: it would write 35 non-objects,
    ingest nothing, and let a pin pass on an empty store.  Refused here.
    """
    out = []
    for o in lines:
        if not isinstance(o, dict):
            raise TypeError("ndjson() takes line objects: wrap ONE line in a list -- ndjson([line(0)])")
        out.append(json.dumps(o, separators=(",", ":")) + "\n")
    return "".join(out)


def run_cli(script, *args):
    """(exit code, stdout, stderr, wall seconds) of one command of the store."""
    t0 = time.perf_counter()
    done = subprocess.run([sys.executable, script, *args], capture_output=True, text=True,
                          encoding="utf-8", errors="replace", timeout=600)
    return done.returncode, done.stdout, done.stderr, time.perf_counter() - t0


def _raise_at(stage):
    def hook(seen):
        if seen == stage:
            raise RuntimeError("simulated interruption after " + stage)
    return hook


_BIG = ('{"v":1,"ts":"2026-12-%02dT%02d:%02d:%02d.%03dZ","ts_req":"2026-12-%02dT%02d:%02d:%02d.%03dZ",'
        '"instance":"inst-hub","req_n":%d,"attempt":0,"final":true,"machine":"m-%d","workspace":"ws%d",'
        '"cwd_tail":"ws%d","session8":"%08x","device8":"dev%04d","entrypoint":"cli","workload":"%s",'
        '"lane":"m-%d:ws%d","inbound_key":"k1","subagent":%s,"model_req":"claude-sonnet-5-5","role":"sonnet",'
        '"provider":"%s","model_served":"%s","parser":"openai-sse","step":0,"direction":null,"status":"ok",'
        '"http":200,"stop_reason":"end_turn","closed":true,"in":%d,"cache_read":%d,"cache_create":%d,'
        '"out":%d,"ttft_ms":%d,"elapsed_ms":%d,"relay":"hub"}\n')


def _big_line(i, day, lanes):
    clock = i * 86400 // 50_000
    hh, rest = divmod(clock, 3600)
    mm, ss = divmod(rest, 60)
    seat = i % 4
    provider, model = lanes[i % len(lanes)]
    ttft = 200 + i % 5000
    return _BIG % (day, hh, mm, ss, i % 1000, day, hh, mm, ss, i % 1000, (day - 6) * 50_000 + i,
                   seat, seat, seat, i % 3000, i % 50, "cron" if i % 5 == 0 else "interactive",
                   seat, seat, "true" if i % 7 == 0 else "false", provider, model,
                   100 + i % 900, 1000 + i % 9000, i % 200, 50 + i % 400, ttft, ttft * 3)


class _StoreCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="usage-store-pin-")
        self.root = os.path.join(self.tmp, "ledger")
        os.makedirs(self.root)
        self.db = os.path.join(self.tmp, "usage.sqlite")
        self.store = usage_store.UsageStore(self.db)

    def tearDown(self):
        self.store.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def path(self, name="usage-2026-12-06.ndjson"):
        return os.path.join(self.root, name)

    def append(self, text, name="usage-2026-12-06.ndjson"):
        with open(self.path(name), "ab") as fh:
            fh.write(text.encode("utf-8"))

    def query(self, *args):
        return usage_query.run(["--db", self.db, *args])[:2]

    def facts(self):
        return self.store.conn.execute("SELECT COUNT(*) FROM requests").fetchone()[0]

    def snapshot(self):
        conn = self.store.conn
        return (self.facts(),
                conn.execute("SELECT COALESCE(SUM(n), 0) FROM agg_hour").fetchone()[0],
                conn.execute("SELECT COALESCE(SUM(n), 0) FROM sessions").fetchone()[0],
                conn.execute("SELECT COALESCE(SUM(lines), 0) FROM coverage").fetchone()[0],
                conn.execute('SELECT COALESCE(SUM("offset"), 0) FROM files').fetchone()[0])


class UsageStorePins(_StoreCase):
    # 1 -- a line is one fact, however many times its file is read
    def test_pin1_a_pass_over_the_same_lines_changes_no_count(self):
        self.append(ndjson(line(i) for i in range(20)))
        first = self.store.ingest([self.root])
        self.assertEqual((first["lines_read"], first["facts_new"]), (20, 20))
        second = self.store.ingest([self.root])
        self.assertEqual((second["lines_read"], second["facts_new"]), (0, 0))
        copy = os.path.join(self.tmp, "copy-of-ledger")
        os.makedirs(copy)
        shutil.copyfile(self.path(), os.path.join(copy, "usage-2026-12-06.ndjson"))
        third = self.store.ingest([self.root, copy])
        self.assertEqual((third["lines_read"], third["facts_new"], third["dup_ignored"]), (20, 0, 20))
        payload, _ = self.query("top", *WINDOW, "--by", "machine_ws")
        self.assertEqual((self.facts(), payload["total"]["n"], payload["coverage"]["lines"]), (20, 20, 20))

    # 2 -- a pass reads what was appended, exactly
    def test_pin2_incremental_reads_exactly_the_appended_lines(self):
        self.append(ndjson(line(i) for i in range(20)))
        self.store.ingest([self.root])
        self.append(ndjson(line(i) for i in range(20, 30)))
        stats = self.store.ingest([self.root])
        held = self.store.conn.execute("SELECT SUM(n) FROM agg_hour").fetchone()[0]
        print("[pin2] 10 lines appended: read %d, new facts %d, facts held %d, aggregated %d"
              % (stats["lines_read"], stats["facts_new"], self.facts(), held))
        self.assertEqual((stats["lines_read"], stats["facts_new"], self.facts(), held), (10, 10, 30, 30))

    # 3 -- a line without its newline is nobody's until it is complete
    def test_pin3_a_truncated_line_is_not_counted_then_counted_once(self):
        whole = ndjson([line(5)])
        self.append(ndjson(line(i) for i in range(5)) + whole[:40])
        first = self.store.ingest([self.root])
        self.assertEqual((first["lines_read"], self.facts(), first["partial_pending"]), (5, 5, 1))
        self.append(whole[40:])
        second = self.store.ingest([self.root])
        self.assertEqual((second["lines_read"], second["facts_new"], self.facts()), (1, 1, 6))
        third = self.store.ingest([self.root])
        self.assertEqual((third["lines_read"], self.facts()), (0, 6))

    # 4 -- the aggregates are the facts, and a check that cannot fail proves nothing
    def test_pin4_check_passes_and_fails_on_a_hand_altered_aggregate(self):
        self.append(ndjson(line(i) for i in range(12)))
        self.store.ingest([self.root], fleet=["m-a", "m-b"])
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))
        code, out, err, _ = run_cli(USAGE_STORE, "check", "--db", self.db)
        self.assertEqual((code, "DIFFERS" in out), (0, False), err)
        for what, sql in (("agg_hour", "UPDATE agg_hour SET n = n + 1"),
                          ("sessions", 'UPDATE sessions SET "out" = "out" + 1'),
                          ("coverage", "UPDATE coverage SET lines = lines - 1")):
            with self.subTest(altered=what):
                self.store.conn.execute(sql)
                ok, lines = self.store.check()
                self.assertFalse(ok, what + " altered and not seen:\n" + "\n".join(lines))
                code, out, err, _ = run_cli(USAGE_STORE, "check", "--db", self.db)
                self.assertEqual(code, 1, "%s altered: exit %d\n%s%s" % (what, code, out, err))
                self.assertIn(what + " DIFFERS", out)
                self.store.rebuild()
                ok, lines = self.store.check()
                self.assertTrue(ok, "rebuild did not restore " + what + ":\n" + "\n".join(lines))

    def test_pin4_interrupted_pass_leaves_no_trace(self):
        self.append(ndjson(line(i) for i in range(10)))
        self.store.ingest([self.root])
        before = self.snapshot()
        self.append(ndjson(line(i) for i in range(10, 25)))
        for stage in ("facts", "aggregates", "coverage"):
            with self.subTest(interrupted_after=stage):
                with self.assertRaises(RuntimeError):
                    self.store.ingest([self.root], hook=_raise_at(stage))
                self.assertEqual(self.snapshot(), before, "the interrupted pass left something")
                ok, lines = self.store.check()
                self.assertTrue(ok, stage + "\n" + "\n".join(lines))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["lines_read"], self.facts()), (15, 25))
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))

    # #2103 -- a line whose usage never came from the provider states a null
    # input: it weighs 0 in the sums, and it is counted apart, by status.
    def test_the_lines_without_a_measured_input_are_counted_apart(self):
        self.append(ndjson([
            line(0),
            line(1, status="client_cancel", http=499, closed=False,
                 **{"in": None, "cache_read": None, "cache_create": None, "out": 1}),
        ]))
        self.store.ingest([self.root])
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))
        said = [l for l in lines if "no measured input" in l]
        self.assertEqual(len(said), 1, "\n".join(lines))
        self.assertIn("cancelled, size unknown: 1", said[0])
        self.assertIn("client_cancel=1", said[0])
        # it weighs 0: the sums count the measured line only
        total = self.store.conn.execute('SELECT SUM("in") FROM requests').fetchone()[0]
        self.assertEqual(total, 100)
        # and the measured line is not counted apart
        self.assertEqual(self.store.conn.execute(
            'SELECT COUNT(*) FROM requests WHERE "in" IS NOT NULL').fetchone()[0], 1)

    # 5 -- one case per family, the names read at the hub
    def test_pin5_provider_family_case_table(self):
        family, payer = usage_dims.provider_family, usage_dims.payer_class
        lanes = (
            (("cx", "gpt-6.1-terra", "openai-responses-sse"), ("OpenAI", "subscription")),
            (("cx", "gpt-6.2-sol", "openai-responses-sse"), ("OpenAI", "subscription")),
            (("mmc", "MiniMax-M3.1-Flash", "openai-sse"), ("MiniMax", "subscription")),
            (("gc", "glm-5.4", "anthropic-sse"), ("z.ai", "subscription")),
            (("mistral", "zai-glm-5-3", "anthropic-sse"), ("Mistral", "prepaid")),
            (("kc", "k3.1-pro", "anthropic-sse"), ("Kimi", "subscription")),
            (("qwen-token-plan", "deepseek-v4.1-flash-1017", "openai-sse"), ("Qwen-TP", "prepaid")),
            # #1801: the plan's next build and its unversioned id, on the wire the hub served them (18/12)
            (("qwen-token-plan", "deepseek-v4.1-flash-1214", "anthropic-sse"), ("Qwen-TP", "prepaid")),
            (("qwen-token-plan", "deepseek-v4.1-flash", "anthropic-sse"), ("Qwen-TP", "prepaid")),
            (("ds", "deepseek-flash", "openai-sse"), ("DeepSeek-PAYG", "payg")),
            (("anthropic", "claude-opus-5-5", "native"), ("Anthropic", "subscription")),
        )
        for (provider, model, parser), want in lanes:
            with self.subTest(provider=provider, model=model):
                got = family(provider, model, parser)
                self.assertEqual((got, payer(got, provider)), want)     # the class of the LANE, never of the family alone
        # the model alone, when the line names no lane -- the reference pass's rule (#116)
        for model, want in (("gpt-6.1-terra", "OpenAI"), ("MiniMax-M3.1-Flash", "MiniMax"), ("glm-5.4", "z.ai"),
                            ("zai-glm-5-3", "Mistral"), ("k3.1-pro", "Kimi"),
                            ("deepseek-v4.1-flash-1017", "Qwen-TP"), ("deepseek-v4.1-flash-1214", "Qwen-TP"),
                            ("deepseek-v4.1-flash", "Qwen-TP"), ("deepseek-flash", "DeepSeek-PAYG"),
                            ("claude-opus-5-5", "Anthropic")):
            with self.subTest(model=model, provider=None):
                self.assertEqual(family(None, model, "openai-sse"), want)
        # the Token Plan lane serves the un-suffixed build (budget-failover.md:74)
        self.assertEqual(family("qwen-token-plan", "deepseek-v4.1-flash", None), "Qwen-TP")
        # #1801: the model alone states the plan when the line names only the
        # wire -- the hub served the 1214 build and the unversioned id over
        # `anthropic` on 18/12, and both read DeepSeek-PAYG while this rule
        # was keyed on the `-1017` literal. The builds come from the ONE list
        # (lib/lane_table.py, TOKEN_PLAN_BUILDS).
        for build in ("deepseek-v4.1-flash-1214", "deepseek-v4.1-flash"):
            with self.subTest(build=build, provider="anthropic"):
                got = family("anthropic", build, "anthropic-sse")
                self.assertEqual((got, payer(got, "anthropic")), ("Qwen-TP", "prepaid"))
        # the look-alikes stay metered: a longer number is not the plan's build
        for other in ("deepseek-v4.1-flash-1018", "deepseek-v4.1-flash-12140", "deepseek-v4-flash"):
            with self.subTest(model=other, provider=None):
                got = family(None, other, "openai-sse")
                self.assertEqual((got, payer(got, None)), ("DeepSeek-PAYG", "payg"))
        # a wire is not a lane
        self.assertEqual(family("anthropic", "MiniMax-M3.1-Flash", "anthropic-sse"), "MiniMax")
        self.assertEqual(family("openai", "gpt-6.2-sol", "openai-sse"), "OpenAI")
        # not stated by any source: unknown, never a default
        self.assertEqual((family(None, "some-model", None), payer(family(None, "some-model", None))),
                         ("unknown", "unknown"))
        self.assertEqual((family(None, None, None), payer(None)), ("unknown", "unknown"))
        self.assertEqual((family("ollama", "llama3.2:3", None), payer("local:llama3.2:3")),
                         ("local:llama3.2:3", "local"))

    # 5d -- a model the fleet's own pool serves is local, never the wire's
    #       vendor (#1732: the arbitration of #1699 point 3)
    def test_pin5d_pool_models_are_local_on_any_wire(self):
        family = usage_dims.provider_family
        # each pool name the line may carry, on the WIRE that hid it -- before
        # #1732 `swift-1.5-27b` on `openai` read OpenAI, `qwen3.6-35b-a3b` on
        # `anthropic` read Anthropic (the WIRE_DECIDES line of provider_family)
        for provider, model in (("openai", "swift-1.5-27b"), ("openai", "frognano-4b"),
                                ("openai", "mini"), ("openai", "sensenova-9b"),
                                ("openai", "po2026-mellum-awq"), ("openai", "mellum-12b"),
                                ("openai", "voltron-harness"),
                                ("openai", "swift-1.5-27b-no-thinking"),
                                ("anthropic", "qwen3.6-35b-a3b")):
            with self.subTest(provider=provider, model=model):
                got = family(provider, model, "openai-sse")
                self.assertEqual((got, usage_dims.payer_class(got, provider)),
                                 ("local:" + model, "local"))
        # case-folded by _norm, and the wire forms that carry no vendor
        self.assertEqual(family("openai", "Swift-1.5-27B", "openai-sse"), "local:swift-1.5-27b")
        self.assertEqual(family("openai-compatible", "mini", "openai-sse"), "local:mini")
        # a pool name outranks the vendor its spelling suggests.  WHO PAYS stays
        # `local`: payer_class reads a `local:*` family first, so a line that
        # NAMES a plan lane and a pool model (a re-route) is paid by the engine,
        # not by the plan the lane names.
        self.assertEqual(family("qwen-token-plan", "qwen3.6-35b-a3b", "openai-sse"), "local:qwen3.6-35b-a3b")
        self.assertEqual(family("cx", "swift-1.5-27b", "openai-responses-sse"), "local:swift-1.5-27b")
        self.assertEqual(usage_dims.payer_class("local:swift-1.5-27b", "cx"), "local")
        # the native lane stays Anthropic: #296 serves its own models only
        self.assertEqual(family("anthropic", "swift-1.5-27b", "native"), "Anthropic")
        # the pool's own lane, with its model or without one
        for lane in ("vllm-myia", "frognano", "mellum", "voltron-harness"):
            for model in ("swift-1.5-27b", None):
                with self.subTest(lane=lane, model=model):
                    self.assertEqual(family(lane, model, "openai-sse"), "local:" + (model or lane))
        self.assertEqual(family("VLLM-MYIA@swift-1.5-27b", "swift-1.5-27b", "openai-sse"), "local:swift-1.5-27b")
        # the generic engine shortcut is not a fleet pool: a bare name there keeps the old rules
        self.assertEqual(family("vllm", "some-model", "openai-sse"), "unknown")
        # a pool LANE is EXACT too: a name that merely starts with it is no lane,
        # and a model that merely starts with a pool name is no pool model
        self.assertEqual(family("vllm-myia-2", "some-model", "openai-sse"), "unknown")
        self.assertEqual(family("openai", "mellum-12b-instruct", "openai-sse"), "OpenAI")
        # an existing local lane keeps its answer
        self.assertEqual(family("ollama", "llama3.2:3", None), "local:llama3.2:3")
        # the name is EXACT, never a prefix: qwen3.* is not all local
        self.assertEqual(family("qwen-token-plan", "qwen3.8-max", "openai-sse"), "Qwen-TP")
        self.assertEqual(family("openai", "qwen3.6-flash", "openai-sse"), "OpenAI")
        self.assertEqual(family("anthropic", "qwen3.8-flash", "anthropic-sse"), "Anthropic")
        self.assertEqual(family("openai", "qwen3.6-35b-a3b-awq", "openai-sse"), "OpenAI")
        self.assertEqual(family("openai", "minimax-m3.1-flash", "openai-sse"), "MiniMax")
        self.assertEqual(family("openai", "gpt-6-luna", "openai-sse"), "OpenAI")
        self.assertEqual(family("oai-payg", "gpt-6-luna", "openai-sse"), "OpenAI")
        self.assertEqual(usage_dims.payer_class(family("oai-payg", "gpt-6-luna", "openai-sse"), "oai-payg"), "unknown")

    # 5b -- WHO PAYS is a property of the LANE: one row per pair, the plan and the
    #       direct key -- the review of #1703, item 1
    def test_pin5_payer_class_is_read_from_the_lane(self):
        family, payer = usage_dims.provider_family, usage_dims.payer_class
        # (the lane as the line names it, model_served, parser) -> (family, WHO PAYS)
        pairs = (
            # OpenAI: the Codex subscription, and the direct API -- same models, another payer
            (("cx", "gpt-6.2-sol", "openai-responses-sse"), ("OpenAI", "subscription")),
            (("oai", "gpt-6.2-sol", "openai-responses-sse"), ("OpenAI", "unknown")),
            # MiniMax: the Coding Plan, and the direct API
            (("mmc", "MiniMax-M3.1-Flash", "openai-sse"), ("MiniMax", "subscription")),
            (("mm", "MiniMax-M3.1-Flash", "openai-sse"), ("MiniMax", "unknown")),
            (("mmax", "MiniMax-M3.1-Flash", "openai-sse"), ("MiniMax", "unknown")),
            # z.ai: the GLM Coding Plan, and the direct API
            (("gc", "glm-5.4", "anthropic-sse"), ("z.ai", "subscription")),
            (("glm", "glm-5.4", "anthropic-sse"), ("z.ai", "unknown")),
            (("zhipu", "glm-5.4", "anthropic-sse"), ("z.ai", "unknown")),
            # Kimi: the Coding Plan, and the direct API
            (("kc", "k3.1-pro", "anthropic-sse"), ("Kimi", "subscription")),
            (("kimi", "kimi-k2.5", "anthropic-sse"), ("Kimi", "unknown")),
            (("moon", "kimi-k2.5", "anthropic-sse"), ("Kimi", "unknown")),
            # DeepSeek: one lane, PAYG
            (("ds", "deepseek-flash", "openai-sse"), ("DeepSeek-PAYG", "payg")),
        )
        for (provider, model, parser), want in pairs:
            with self.subTest(provider=provider, model=model):
                got = family(provider, model, parser)
                self.assertEqual((got, payer(got, provider)), want)
                # the same lane as the routing syntax spells it
                self.assertEqual(payer(family(provider + "@" + model, model, parser), provider + "@" + model), want[1])
        # the table as it stands: every key answers its own class
        table = usage_dims.PAYER_BY_LANE
        model_of_lane = {"cx": "gpt-6.2-sol", "codex": "gpt-6.2-sol", "openai-codex": "gpt-6.2-sol",
                         "oai": "gpt-6.2-sol", "openai": "gpt-6.2-sol",
                         "mmc": "MiniMax-M3.1-Flash", "minimax-coding": "MiniMax-M3.1-Flash",
                         "mm": "MiniMax-M3.1-Flash", "mmax": "MiniMax-M3.1-Flash", "minimax": "MiniMax-M3.1-Flash",
                         "gc": "glm-5.4", "glm-coding": "glm-5.4", "glm": "glm-5.4", "zhipu": "glm-5.4", "zai": "glm-5.4",
                         "kc": "k3.1-pro", "kimi-coding": "k3.1-pro",
                         "kimi": "kimi-k2.5", "moon": "kimi-k2.5", "moonshot": "kimi-k2.5"}
        for lane, want in table.items():
            with self.subTest(table_key=lane):
                self.assertEqual(usage_dims._lane(lane), lane)       # a key must be the lane as _lane names it, or it never matches
                self.assertEqual(payer(family(lane, model_of_lane[lane], "openai-sse"), lane), want)
        self.assertEqual(
            dict(table),
            {"cx": "subscription", "codex": "subscription", "openai-codex": "subscription",
             "oai": "unknown", "openai": "unknown",
             "mmc": "subscription", "minimax-coding": "subscription",
             "mm": "unknown", "mmax": "unknown", "minimax": "unknown",
             "gc": "subscription", "glm-coding": "subscription",
             "glm": "unknown", "zhipu": "unknown", "zai": "unknown",
             "kc": "subscription", "kimi-coding": "subscription",
             "kimi": "unknown", "moon": "unknown", "moonshot": "unknown"})
        # no lane stated: the family decides, and a family with a plan AND a direct key states none
        for named, want in (("Anthropic", "subscription"), ("Mistral", "prepaid"), ("Qwen-TP", "prepaid"),
                            ("DeepSeek-PAYG", "payg"), ("OpenAI", "unknown"), ("MiniMax", "unknown"),
                            ("z.ai", "unknown"), ("Kimi", "unknown"), ("unknown", "unknown")):
            with self.subTest(family=named, lane=None):
                self.assertEqual((payer(named), payer(named, None), payer(named, "")), (want, want, want))
        # a lane the table does not state falls back to its family -- to ITS payer, never to a plan of another lane
        self.assertEqual((payer("Mistral", "mistral"), payer("Qwen-TP", "qwen-token-plan"), payer("DeepSeek-PAYG", "deepseek")),
                         ("prepaid", "prepaid", "payg"))
        # the lane as a line may spell it: either case, with its model, with a legacy slash
        self.assertEqual(payer("OpenAI", "CX"), "subscription")
        self.assertEqual(payer("OpenAI", " cx@gpt-6.2-sol "), "subscription")
        self.assertEqual(payer("OpenAI", "oai@gpt-6.2-sol"), "unknown")
        self.assertEqual(payer("OpenAI", "OAI/gpt-6.2-sol"), "unknown")
        self.assertEqual(payer("z.ai", "Moon"), "unknown")
        # the same lanes through the store: the class the store HOLDS, one line per lane
        held, lines = {}, []
        for i, ((provider, model, parser), (_, payer_of_lane)) in enumerate(pairs):
            machine = "m-" + provider
            held[machine] = payer_of_lane
            lines.append(line(i, machine=machine, lane=machine + ":ws-a", provider=provider, model_served=model, parser=parser))
        self.append(ndjson(lines))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["facts_new"], stats["parse_errors"]), (len(pairs), 0))
        self.assertEqual({r[0]: r[1] for r in self.store.conn.execute("SELECT machine, payer_class FROM agg_hour")}, held)
        payload, _ = self.query("top", *WINDOW, "--by", "payer")
        self.assertEqual([(r["dims"]["payer"], r["n"]) for r in payload["rows"]],
                         [("unknown", 7), ("subscription", 4), ("payg", 1)])
        self.assertEqual(payload["total"]["n"], len(pairs))
        self.assertAlmostEqual(sum(r["share"] for r in payload["rows"]), 1.0)
        # a store ingested before the correction holds the old class until a rebuild: the rebuild re-reads the lane
        self.store.conn.execute("UPDATE agg_hour SET payer_class = 'subscription'")
        self.store.rebuild()
        self.assertEqual({r[0]: r[1] for r in self.store.conn.execute("SELECT machine, payer_class FROM agg_hour")}, held)

    # 5c -- the two wire tables say the same thing: every name has its decision --
    #       the review of #1703, item 6
    def test_pin5_wire_names_and_decides_cannot_drift(self):
        family = usage_dims.provider_family
        names, decides = usage_dims.WIRE_NAMES, usage_dims.WIRE_DECIDES
        self.assertEqual(sorted(decides), sorted(names))     # no name without a decision, no decision without a name
        self.assertEqual(decides, {"anthropic": "Anthropic", "openai": "OpenAI", "native": "Anthropic",
                                   "openai-compatible": "unknown", "anthropic-compatible": "unknown"})
        # what each wire decides when the model does not: its own vendor -- and `unknown` for a wire any vendor speaks
        self.assertEqual([family(wire, "some-model", None) for wire in names],
                         ["Anthropic", "OpenAI", "Anthropic", "unknown", "unknown"])
        # the model decides first; the wire only when the model is silent
        self.assertEqual(family("anthropic-compatible", "MiniMax-M3.1-Flash", "anthropic-compatible"), "MiniMax")
        self.assertEqual(family("openai-compatible", None, "openai-compatible"), "unknown")

    def test_pin5_payer_lanes_without_family_are_explicit(self):
        # A payer lane is not necessarily a family: openai is also a wire,
        # and the other names are aliases not yet stated in the family table.
        self.assertEqual(set(usage_dims.PAYER_BY_LANE) - set(usage_dims.LANE_BY_PROVIDER),
                         {"openai-codex", "openai", "minimax-coding", "mm", "mmax",
                          "glm-coding", "kimi-coding"})

    # 6 -- the ranking is the one asked for
    def test_pin6_top_json_ranks_exactly(self):
        posts = (
            ("m-a", "ws-a", "cx", "gpt-6.2-sol", "openai-responses-sse", 5),
            ("m-a", "ws-a", "anthropic", "claude-opus-5-5", "native", 2),
            ("m-b", "ws-b", "cx", "gpt-6.2-sol", "openai-responses-sse", 3),
            ("m-b", "ws-b", "mmc", "MiniMax-M3.1-Flash", "openai-sse", 1),
            ("m-c", "ws-c", "mmc", "MiniMax-M3.1-Flash", "openai-sse", 3),
        )
        lines = []
        for machine, ws, provider, model, parser, count in posts:
            for _ in range(count):
                i = len(lines)
                lines.append(line(i, machine=machine, workspace=ws, cwd_tail=ws, provider=provider,
                                  model=model, parser=parser,
                                  ts="2026-12-06T1%d:00:%02d.000Z" % (i % 2, i % 60)))
        self.append(ndjson(lines) + ndjson([line(99, machine="m-d", ts="2026-12-05T23:59:00.000Z")]))
        self.store.ingest([self.root])
        payload, _ = self.query("top", *WINDOW, "--by", "machine_ws")
        self.assertEqual([(r["dims"]["machine_ws"], r["n"]) for r in payload["rows"]],
                         [("m-a:ws-a", 7), ("m-b:ws-b", 4), ("m-c:ws-c", 3)])
        self.assertEqual(payload["total"]["n"], 14)          # m-d sits before the window
        first = payload["rows"][0]
        self.assertEqual((first["in"], first["cache_read"], first["cache_create"], first["out"]),
                         (700, 7000, 350, 1400))
        self.assertAlmostEqual(first["share"], 0.5)
        payload, _ = self.query("top", *WINDOW, "--by", "machine_ws,provider")
        self.assertEqual([(r["dims"]["machine_ws"], r["dims"]["provider"], r["n"]) for r in payload["rows"]],
                         [("m-a:ws-a", "OpenAI", 5), ("m-b:ws-b", "OpenAI", 3), ("m-c:ws-c", "MiniMax", 3),
                          ("m-a:ws-a", "Anthropic", 2), ("m-b:ws-b", "MiniMax", 1)])
        payload, _ = self.query("top", *WINDOW, "--by", "provider", "--provider", "minimax")
        self.assertEqual([(r["dims"]["provider"], r["n"], round(r["share"], 4)) for r in payload["rows"]],
                         [("MiniMax", 4, 0.2857)])

    # 7 -- the figure the issue asks: seven days, fifty thousand lines a day, under a second
    def test_pin7_top_answers_under_one_second_on_seven_days(self):
        lanes = (("cx", "gpt-6.2-sol"), ("mmc", "MiniMax-M3.1-Flash"), ("gc", "glm-5.4"),
                 ("mistral", "zai-glm-5-3"), ("kc", "k3.1-pro"),
                 ("qwen-token-plan", "deepseek-v4.1-flash-1017"), ("ds", "deepseek-flash"),
                 ("anthropic", "claude-opus-5-5"))
        per_day, days = 50_000, range(6, 13)
        t0 = time.perf_counter()
        for day in days:
            with open(self.path("usage-2026-12-%02d.ndjson" % day), "w", encoding="utf-8", newline="\n") as fh:
                fh.write("".join(_big_line(i, day, lanes) for i in range(per_day)))
        wrote = time.perf_counter() - t0
        t1 = time.perf_counter()
        stats = self.store.ingest([self.root], fleet="m-0,m-1,m-2,m-3")
        ingested = time.perf_counter() - t1
        self.assertEqual((stats["facts_new"], stats["parse_errors"], stats["partial_pending"]),
                         (per_day * len(days), 0, 0))
        ask = ("top", "--since", "2026-12-06", "--until", "2026-12-13",
               "--by", "provider,machine_ws", "--top", "50")
        best, payload = None, None
        for _ in range(3):
            t2 = time.perf_counter()
            payload, _ = self.query(*ask)
            spent = time.perf_counter() - t2
            best = spent if best is None else min(best, spent)
        code, out, err, wall = run_cli(USAGE_QUERY, "--db", self.db, *ask)
        ok, lines = self.store.check()
        print("[pin7] 7 days x %d lines: written in %.1f s, ingested in %.1f s | top in process %d ms"
              " (best of 3, threshold %d ms) | top through the command %d ms -- printed, not pinned:"
              " it includes the interpreter's start | check %s"
              % (per_day, wrote, ingested, best * 1000, THRESHOLD_S * 1000, wall * 1000,
                 "OK" if ok else "DIFFERS"))
        self.assertLess(best, THRESHOLD_S, "top took %.0f ms on 7 days x %d lines (threshold %d ms)"
                        % (best * 1000, per_day, THRESHOLD_S * 1000))
        self.assertEqual(payload["total"]["n"], per_day * len(days))
        self.assertEqual((code, "answered in" in out), (0, True), err)
        self.assertTrue(ok, "\n".join(lines))

    # 8 -- a machine of the fleet with no line is blind, never quiet
    def test_pin8_a_fleet_machine_without_a_line_is_blind(self):
        self.append(ndjson(line(i) for i in range(3)))
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--db", self.db,
                                    "--fleet", "m-a,m-b,m-c")
        self.assertEqual(code, 0, err + out)
        payload, text = self.query("top", *WINDOW, "--by", "machine")
        self.assertEqual(payload["coverage"]["fleet"], ["m-a", "m-b", "m-c"])
        self.assertEqual([b["machine"] for b in payload["coverage"]["blind"]], ["m-b", "m-c"])
        # the ledger's OWN sentence and its own causes -- a root not ingested, a proxy not writing
        # the ledger yet -- never the capture readers' (a ledger has no outage archive).  Pinned
        # as printed, word for word: against `blind_text()` alone, a changed constant would move
        # both sides together.
        own = ('no ledger line from m-b in this window: not "no traffic"'
               ' (the root holding its ledger is not ingested here, or its proxy does not write the ledger yet)')
        self.assertEqual(payload["coverage"]["blind"][0]["reason"], own)
        self.assertEqual(payload["coverage"]["blind"][1]["reason"], own.replace("from m-b in", "from m-c in"))
        self.assertEqual(usage_store.blind_text("m-b"), own)
        self.assertIn("    m-b -> BLIND -- " + own, text)
        self.assertIn("    m-c -> BLIND -- " + own.replace("from m-b in", "from m-c in"), text)
        self.assertNotIn("m-a -> BLIND", text)
        for borrowed in ("no capture from", "outage traffic", "reconciled"):
            self.assertNotIn(borrowed, text)
        # "no traffic" is printed only to be denied
        self.assertEqual(text.count("no traffic"), text.count('not "no traffic"'))


class UsageStoreLimits(_StoreCase):
    def test_a_first_read_that_fails_midway_heals_at_the_next_pass(self):
        self.append(ndjson(line(i) for i in range(4000)))
        complete = usage_store._complete_lines

        def interrupted(fh, start, state):
            for i, item in enumerate(complete(fh, start, state)):
                if i == 2000:
                    raise OSError("simulated read failure")
                yield item

        with mock.patch.object(usage_store, "_complete_lines", interrupted):
            first = self.store.ingest([self.root])
        self.assertEqual((first["files_read"], first["files_unreadable"]), (0, 1))
        self.assertEqual(self.facts(), 0)    # a fact is written with its cursor, never without one
        second = self.store.ingest([self.root])
        self.assertEqual(self.facts(), 4000)
        self.assertTrue(self.store.check()[0], str(self.store.check()[1]))
        self.assertEqual(second["facts_new"], 4000)
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--db", self.db)
        self.assertEqual(code, 0, out + err)

    def test_a_root_whose_listing_is_refused_fails_the_pass(self):
        real_scandir = os.scandir

        def refused(path):
            if os.path.abspath(path) == os.path.abspath(self.root):
                raise PermissionError(13, "listing refused", path)
            return real_scandir(path)

        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(usage_store.os, "scandir", side_effect=refused), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = usage_store.main(["ingest", "--dir", self.root, "--db", self.db])
        self.assertEqual(code, 2, out.getvalue() + err.getvalue())
        self.assertIn("usage_store: cannot list directory: %s: listing refused"
                      % os.path.abspath(self.root), err.getvalue())
        self.assertIn("unreadable directories 1", out.getvalue())
        self.assertNotIn("Traceback", out.getvalue() + err.getvalue())

    def test_a_subfolder_whose_listing_is_refused_is_said_not_fatal(self):
        sub = os.path.join(self.root, "refused")
        os.makedirs(sub)
        self.append(ndjson([line(0)]))
        real_scandir = os.scandir

        def refused(path):
            if os.path.abspath(path) == os.path.abspath(sub):
                raise PermissionError(13, "listing refused", path)
            return real_scandir(path)

        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(usage_store.os, "scandir", side_effect=refused), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = usage_store.main(["ingest", "--dir", self.root, "--db", self.db])
        self.assertEqual(code, 0, out.getvalue() + err.getvalue())
        self.assertIn("listing refused", err.getvalue())
        self.assertIn(sub, err.getvalue())
        self.assertIn("unreadable directories 1", out.getvalue())
        self.assertEqual(self.facts(), 1)

    def test_a_file_whose_stat_is_refused_is_counted_unreadable(self):
        self.append(ndjson([line(0)]))
        real_stat = usage_store.os.stat
        target = self.path()

        def refused(path, *args, **kwargs):
            if os.fspath(path) == target:
                raise PermissionError("stat refused")
            return real_stat(path, *args, **kwargs)

        with mock.patch.object(usage_store.os, "stat", side_effect=refused):
            stats = self.store.ingest([self.root])
        self.assertEqual((stats["files_seen"], stats["files_unreadable"]), (1, 1))

    def test_a_file_whose_probe_is_refused_is_counted_unreadable(self):
        self.append(ndjson([line(0)]))
        self.store.ingest([self.root])
        self.append(ndjson([line(1)]))
        with mock.patch.object(self.store, "_resume_offset", side_effect=PermissionError("probe refused")):
            stats = self.store.ingest([self.root])
        self.assertEqual((stats["files_seen"], stats["files_unreadable"]), (1, 1))

    def test_a_file_whose_cursor_cannot_be_taken_is_counted_not_read(self):
        self.append(ndjson(line(i) for i in range(50)))
        real_stat = usage_store.os.stat
        target = self.path()
        asked = []

        def refused(path, *args, **kwargs):
            if os.fspath(path) == target:
                asked.append(path)
                if len(asked) > 1:        # the stat before the open answers; the one after does not
                    raise PermissionError("cursor refused")
            return real_stat(path, *args, **kwargs)

        with mock.patch.object(usage_store.os, "stat", side_effect=refused):
            first = self.store.ingest([self.root])
        self.assertEqual(asked, [target, target])    # the simulation reached the second stat
        self.assertEqual((first["files_seen"], first["files_read"], first["files_unreadable"]), (1, 0, 1))
        self.assertEqual(self.facts(), 0)
        second = self.store.ingest([self.root])
        self.assertEqual((second["facts_new"], self.facts()), (50, 50))
        self.assertTrue(self.store.check()[0], str(self.store.check()[1]))

    def test_a_store_with_two_null_attempt_facts_is_refused_with_a_sentence(self):
        self.append(ndjson([line(7, attempt=None)]))
        self.store.ingest([self.root])
        conn = self.store.conn
        conn.execute("DROP INDEX requests_null_attempt")
        columns = list(usage_store._FACT_COLS)
        row = list(conn.execute("SELECT " + ", ".join(usage_store._q(c) for c in columns) + " FROM requests").fetchone())
        row[columns.index("line_hash")] = b"another hash"
        row[columns.index("ingest_seq")] += 1
        conn.execute("INSERT INTO requests (" + ", ".join(usage_store._q(c) for c in columns) + ") VALUES ("
                     + ",".join("?" * len(columns)) + ")", row)
        with self.assertRaisesRegex(usage_store.StoreError, "predates the partial unique index.*rebuild"):
            usage_store.UsageStore(self.db)
        # The command says it in one sentence: the traceback was the defect (#1716)
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--db", self.db)
        self.assertEqual(code, 1, out + err)
        self.assertEqual(err.strip(), "usage_store: store predates the partial unique index; it needs rebuild")
        self.assertEqual(out, "")

    def test_an_integrity_error_of_another_statement_is_not_read_as_an_old_store(self):
        real_ddl = usage_store._ddl
        statements = list(real_ddl()) + ["INSERT INTO meta (key, value) VALUES ('schema', 'twice')"]

        def ddl():
            return statements

        # 'schema' is already written (setUp opened the store), so this
        # statement breaks on it: a wiring mistake, not an old store.
        with mock.patch.object(usage_store, "_ddl", ddl):
            with self.assertRaises(usage_store.sqlite3.IntegrityError):
                usage_store.UsageStore(self.db)

    def test_without_a_declared_fleet_the_blind_spots_say_they_are_not_assessed(self):
        self.append(ndjson([line(0)]))
        self.store.ingest([self.root])
        payload, text = self.query("top", *WINDOW, "--by", "machine")
        self.assertEqual((payload["total"]["n"], payload["coverage"]["lines"]), (1, 1))   # the line is held
        self.assertIsNone(payload["coverage"]["fleet"])
        self.assertEqual(payload["coverage"]["blind"], [])
        self.assertIn("fleet: NOT DECLARED", text)

    def test_an_empty_window_is_not_read_as_no_traffic(self):
        payload, text = self.query("top", *WINDOW, "--by", "machine")
        self.assertEqual((payload["total"]["n"], payload["coverage"]["lines"]), (0, 0))
        self.assertIn('NO LINE was read in this window: that is not "no traffic"', text)

    def test_a_bad_line_is_counted_and_never_stops_the_pass(self):
        bad = ('{"v":2,"ts":"2026-12-06T10:05:00.000Z"}\n'
               "this is not json\n"
               '{"v":1}\n'
               + json.dumps(line(60, ts=None)) + "\n"
               + json.dumps(line(61, source="somewhere-else")) + "\n")
        self.append(ndjson(line(i) for i in range(2)) + bad + ndjson(line(i) for i in range(2, 5)))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["lines_read"], stats["parse_errors"], self.facts()), (10, 5, 5))
        kinds = sorted(r[0] for r in self.store.conn.execute("SELECT kind FROM parse_errors"))
        self.assertEqual(kinds, ["bad-source", "bad-ts", "bad-version", "missing-keys", "not-json"])
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))
        payload, text = self.query("top", *WINDOW, "--by", "provider")
        self.assertEqual((payload["coverage"]["lines"], payload["coverage"]["parse_errors"]), (5, 5))
        self.assertIn("parse_errors 5", text)
        self.assertEqual(payload["total"]["n"], 5)

    def test_a_line_whose_key_is_null_is_still_one_fact(self):
        twin = json.dumps(line(7, instance=None), separators=(",", ":")) + "\n"
        other = json.dumps(line(8, instance=None), separators=(",", ":")) + "\n"
        self.append(twin + other)
        with open(self.path("usage-2026-12-07.ndjson"), "wb") as fh:
            fh.write(twin.encode("utf-8"))             # the same line, another file
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["facts_new"], self.facts(), stats["parse_errors"]), (2, 2, 0))

    def test_a_null_attempt_is_the_fact_of_its_request(self):
        """One request whose attempt a line does not say is ONE fact, not one a line (review of #1703, item 5)."""
        self.append(ndjson([line(7, attempt=None, **{"out": 10}), line(7, attempt=None, **{"out": 99})]))
        stats = self.store.ingest([self.root])
        # the first line met is the fact; the other is counted as already known
        self.assertEqual((stats["facts_new"], stats["dup_ignored"], stats["parse_errors"]), (1, 1, 0))
        self.assertEqual([tuple(r) for r in self.store.conn.execute(
            'SELECT "instance", "req_n", "attempt", "out" FROM requests')], [("inst-a", 7, None, 10)])
        with open(self.path("usage-2026-12-07.ndjson"), "wb") as fh:       # the same line under another day's file
            fh.write(ndjson([line(7, attempt=None, **{"out": 99})]).encode("utf-8"))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["lines_read"], stats["facts_new"], stats["dup_ignored"]), (1, 0, 1))
        # a line whose instance is null names NO request to share: never merged on its req_n alone
        self.append(ndjson([line(10, instance=None, attempt=None, **{"out": 5}),
                            line(10, instance=None, attempt=None, **{"out": 6})]))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["facts_new"], stats["dup_ignored"]), (2, 0))
        # SAID LIMIT: a null attempt never joins a fact held under a complete key -- whether they
        # are the same attempt is not in the lines, and nothing is merged that the lines cannot tell apart
        self.append(ndjson([line(8, attempt=None), line(8, attempt=1)]))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["facts_new"], stats["dup_ignored"]), (2, 0))
        # a complete key met twice is one fact, by the key itself
        self.append(ndjson([line(9, **{"out": 5}), line(9, **{"out": 6})]))
        stats = self.store.ingest([self.root])
        self.assertEqual((stats["facts_new"], stats["dup_ignored"]), (1, 1))
        self.assertEqual(self.facts(), 1 + 2 + 2 + 1)
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))

    def test_a_replaced_file_is_read_again_without_a_double_count(self):
        self.append(ndjson(line(i) for i in range(6)))
        self.store.ingest([self.root])
        with open(self.path(), "wb") as fh:            # rewritten shorter
            fh.write(ndjson(line(i) for i in range(6, 9)).encode("utf-8"))
        shorter = self.store.ingest([self.root])
        self.assertEqual((shorter["lines_read"], self.facts()), (3, 9))
        other = "".join(json.dumps(line(100 + k, instance="inst-z"), separators=(",", ":")) + "\n"
                        for k in range(12))
        with open(self.path(), "wb") as fh:            # another content, longer than the offset
            fh.write(other.encode("utf-8"))
        replaced = self.store.ingest([self.root])
        self.assertEqual((replaced["lines_read"], self.facts()), (12, 21))

    def test_a_number_that_is_not_one_is_held_as_null_and_counted(self):
        self.append(ndjson([line(0, **{"in": "1200", "out": 2.5}), line(1, **{"in": "many", "cache_read": True})]))
        stats = self.store.ingest([self.root])
        held = self.store.conn.execute('SELECT "in", "out", "cache_read" FROM requests ORDER BY "req_n"').fetchall()
        self.assertEqual([tuple(r) for r in held], [(1200, None, 1000), (None, 200, None)])
        self.assertEqual((stats["coerced"], stats["parse_errors"]), (3, 0))

    def test_source_comes_from_the_line_then_from_the_root(self):
        self.append(ndjson(line(i, source="backfill-captures") for i in range(2))
                    + ndjson(line(10 + i) for i in range(3)))
        back = os.path.join(self.tmp, "backfill")
        os.makedirs(back)                               # grain C names its own file
        with open(os.path.join(back, "day-2026-11-15.ndjson"), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(ndjson(line(20 + i, ts="2026-11-15T05:00:00.000Z") for i in range(4)))
        stats = self.store.ingest([self.root], backfill_dirs=[back])
        self.assertEqual((stats["facts_new"], stats["parse_errors"]), (9, 0))
        payload, text = self.query("top", "--since", "2026-11-01", "--until", "2026-12-13", "--by", "provider")
        held = sorted((s["source"], s["root"] == back, s["lines"]) for s in payload["coverage"]["sources"])
        self.assertEqual(held, [("backfill-captures", False, 2),      # said by the line, under the ledger root
                                ("backfill-captures", True, 4),       # said by the root, under the backfill root
                                ("ledger", False, 3)])
        self.assertIn("backfill-captures", text)
        nowhere = self.store.ingest([os.path.join(self.tmp, "no-such-root")])
        self.assertEqual((nowhere["lines_read"], nowhere["missing_roots"]), (0, [os.path.join(self.tmp, "no-such-root")]))

    def test_rebuild_equals_the_incremental_aggregates(self):
        self.append(ndjson(line(i) for i in range(8)))
        self.store.ingest([self.root], fold={"ws-b": "ws-a"})
        self.append(ndjson(line(20 + i, workspace="ws-b", cwd_tail="wt-9") for i in range(6)))
        self.store.ingest([self.root], fold={"wt-9": "ws-a"})
        asks = (("top", *WINDOW, "--by", "provider,machine_ws"), ("top", *WINDOW, "--by", "workspace"),
                ("series", *WINDOW, "--by", "provider"), ("sessions", *WINDOW, "--top", "5"))
        before = [[{k: v for k, v in self.query(*ask)[0].items() if k != "elapsed_ms"}] for ask in asks]
        self.store.rebuild()
        after = [[{k: v for k, v in self.query(*ask)[0].items() if k != "elapsed_ms"}] for ask in asks]
        self.assertEqual(after, before)
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))

    def test_series_is_dense_and_sessions_filter_by_provider(self):
        self.append(ndjson(line(i, session8="ccccccc", ts="2026-12-06T1%d:00:00.000Z" % (i % 2)) for i in range(4))
                    + ndjson(line(100 + i, provider="mmc", model="MiniMax-M3.1-Flash", parser="openai-sse",
                                  session8="m%07x" % i, ts="2026-12-06T10:30:00.000Z") for i in range(2)))
        self.store.ingest([self.root])
        payload, _ = self.query("series", *WINDOW, "--by", "provider")
        held = {(r["bucket"], r["by"]): r["n"] for r in payload["rows"]}
        self.assertEqual(len(payload["rows"]), 24 * 2)       # every hour, every family, the zeros included
        self.assertEqual((held[("2026-12-06T10", "OpenAI")], held[("2026-12-06T11", "OpenAI")]),
                         (2, 2))
        self.assertEqual((held[("2026-12-06T10", "MiniMax")], held[("2026-12-06T23", "MiniMax")]), (2, 0))
        payload, _ = self.query("series", "--since", "2026-12-06", "--until", "2026-12-08",
                                "--by", "provider", "--bucket", "day")
        held = {(r["bucket"], r["by"]): r["n"] for r in payload["rows"]}
        self.assertEqual((len(payload["rows"]), held[("2026-12-06", "OpenAI")], held[("2026-12-07", "MiniMax")]),
                         (4, 4, 0))
        payload, _ = self.query("sessions", *WINDOW, "--top", "5")
        self.assertEqual([(r["session8"], r["n"], r["providers"]) for r in payload["rows"][:1]],
                         [("ccccccc", 4, ["OpenAI"])])
        payload, _ = self.query("sessions", *WINDOW, "--top", "5", "--provider", "minimax")
        self.assertEqual(sorted(r["session8"] for r in payload["rows"]), ["m0000000", "m0000001"])
        self.assertEqual([r["providers"] for r in payload["rows"]], [["MiniMax"], ["MiniMax"]])
        self.assertEqual([r["rank"] for r in payload["rows"]], [1, 2])

    def test_workspace_folds_a_worktree_leaf_and_takes_a_parent_only_from_the_operator(self):
        workspace = usage_dims.workspace
        self.assertEqual(workspace("claudish", "wt-1698", None), "claudish")        # the line's header first
        self.assertEqual(workspace(None, "claudish", None), "claudish")
        self.assertEqual(workspace(None, "wt-1698", None), "(worktree)")            # the parent is not in the line
        self.assertEqual(workspace(None, "cs01", None), "(worktree)")
        self.assertEqual(workspace(None, ".tmp", None), "(worktree)")
        self.assertEqual(workspace(None, "wt-1698", {"wt-1698": "claudish"}), "claudish(wt)")
        self.assertEqual(workspace(None, "wt-1698", {"wt-7": "claudish"}), "(worktree)")
        self.assertEqual(workspace("", "", None), "(unknown)")

    def test_a_bound_finer_than_an_hour_is_refused_not_rounded(self):
        self.append(ndjson([line(0)]))
        self.store.ingest([self.root])
        for ask in (("top", "--since", "2026-12-06T10:30", "--by", "machine"),
                    ("top", "--since", "2026-12-07", "--until", "2026-12-06", "--by", "machine"),
                    ("top", "--since", "2026-12-06", "--by", "lane"),
                    ("series", "--since", "2026-12-06", "--by", "machine,provider")):
            with self.subTest(ask=ask):
                with self.assertRaises(ValueError):
                    self.query(*ask)
        payload, text = self.query("top", "--since", "2026-12-06T10", "--until", "2026-12-06T11", "--by", "machine")
        self.assertEqual(payload["total"]["n"], 1)
        self.assertEqual(text.count("\nBLIND"), 0)

    def test_a_file_with_no_parseable_line_stays_green_and_its_errors_are_printed(self):
        """#1716 d: a file of another version -- its errors belong to no hour; check holds and every query prints them.

        Store A of the issue: one `v:2` line, no line this reader can parse.  Nothing is red for good:
        ingest, check, rebuild and a second pass are all green, and `top` (like series and sessions)
        names the error on a line of its own.  Store C (a valid line, then the same bad line) keeps its
        error under the hour of the valid line, so `(none)` is not where it lands.
        """
        bad = '{"v":2,"ts":"2026-12-06T10:05:00.000Z"}\n'
        self.append(bad)
        first = self.store.ingest([self.root])
        self.assertEqual((first["files_read"], first["lines_read"], first["facts_new"], first["parse_errors"]),
                         (1, 1, 0, 1))
        ok, lines = self.store.check()
        self.assertTrue(ok, "a coverage row that carries errors and no line is no line carrier:\n"
                            + "\n".join(lines))
        self.assertIn("coverage holds the 1 parse error(s) counted", "\n".join(lines))
        self.store.rebuild()
        self.assertTrue(self.store.check()[0])
        for ask in (("top", *WINDOW, "--by", "machine"), ("series", *WINDOW, "--by", "machine"),
                    ("sessions", *WINDOW)):
            with self.subTest(ask=ask[0]):
                payload, text = self.query(*ask)
                self.assertEqual((payload["coverage"]["lines"], payload["coverage"]["parse_errors"]), (0, 1))
                self.assertEqual(payload["coverage"]["no_hour"],
                                 [{"source": "ledger", "root": os.path.abspath(self.root),
                                   "parse_errors": 1}])
                self.assertIn("parse errors with no hour", text)
        for ask in (("ingest", "--dir", self.root), ("check",), ("rebuild",), ("ingest", "--dir", self.root)):
            with self.subTest(ask=ask[0]):
                code, out, err, _ = run_cli(USAGE_STORE, *ask, "--db", self.db)
                self.assertEqual(code, 0, " ".join(ask) + "\n" + out + err)
        # a valid line appended after the bad one: the fact is read and the store stays green
        self.append(ndjson([line(1)]))
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--db", self.db)
        self.assertEqual(code, 0, out + err)
        self.assertEqual(self.facts(), 1)
        code, out, err, _ = run_cli(USAGE_STORE, "rebuild", "--db", self.db)
        self.assertEqual(code, 0, out + err)
        payload, text = self.query("top", *WINDOW, "--by", "machine")
        self.assertEqual((payload["total"]["n"], payload["coverage"]["lines"]), (1, 1))
        # store C: the valid line first, the bad one after it -- its error has the valid line's hour
        with open(self.path("usage-2026-12-07.ndjson"), "wb") as fh:
            fh.write((ndjson([line(2)]) + bad).encode("utf-8"))
        second = self.store.ingest([self.root])
        self.assertEqual((second["facts_new"], second["parse_errors"]), (1, 1))
        self.assertTrue(self.store.check()[0])
        payload, text = self.query("top", *WINDOW, "--by", "machine")
        self.assertEqual((payload["coverage"]["lines"], payload["coverage"]["parse_errors"]), (2, 2))

    def test_a_refused_root_and_a_missing_root_print_their_two_lines(self):
        """#1716 nit 3: the refused root's early return must not swallow the missing-root line."""
        nowhere = os.path.join(self.tmp, "no-such-root")
        real_scandir = os.scandir

        def refused(path):
            if os.path.abspath(path) == os.path.abspath(self.root):
                raise PermissionError(13, "listing refused", path)
            return real_scandir(path)

        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(usage_store.os, "scandir", side_effect=refused), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = usage_store.main(["ingest", "--dir", self.root, "--dir", nowhere, "--db", self.db])
        self.assertEqual(code, 2, out.getvalue() + err.getvalue())
        self.assertIn("usage_store: cannot list directory: %s: listing refused"
                      % os.path.abspath(self.root), err.getvalue())
        self.assertIn("usage_store: NOT a directory, nothing read there: " + nowhere, err.getvalue())

    def test_a_root_that_is_not_a_directory_fails_the_pass(self):
        """A declared root that is not a directory is said AND fails the pass (review of #1703, item 2).

        2 is the code of a wrong ask; 1 stays the check's.  The valid roots are read as asked.
        """
        self.append(ndjson(line(i) for i in range(3)))
        nowhere = os.path.join(self.tmp, "no-such-root")
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--dir", nowhere, "--db", self.db)
        self.assertEqual(code, 2, out + err)
        self.assertIn("NOT a directory, nothing read there: " + nowhere, err)
        # the valid root is read as asked, not skipped with the other
        self.assertIn("ingest: files 1 (read 1, unreadable 0) | lines 3 | facts +3 (already known: 0)", out)
        self.assertEqual(self.facts(), 3)
        # the JSON pass says it too, and the code is the same
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", nowhere, "--db", self.db, "--json")
        self.assertEqual(code, 2, out + err)
        self.assertEqual(json.loads(out)["pass"]["missing_roots"], [nowhere])
        # a file where a root is asked is not a directory either; a backfill root is held to the same rule
        for asked in (("--dir", self.path()), ("--backfill-dir", nowhere)):
            with self.subTest(argument=asked):
                code, out, err, _ = run_cli(USAGE_STORE, "ingest", *asked, "--db", self.db)
                self.assertEqual((code, "NOT a directory, nothing read there: " + asked[1] in err), (2, True), out + err)
        # the check keeps ITS code, and the two do not share one
        self.store.conn.execute("UPDATE agg_hour SET n = n + 1")
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--db", self.db)
        self.assertEqual((code, "agg_hour DIFFERS" in out), (1, True), out + err)
        # both at once: the wrong ask is the code, and the check keeps its say on stdout
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--dir", nowhere, "--db", self.db)
        self.assertEqual(code, 2, out + err)
        self.assertIn("agg_hour DIFFERS", out)
        self.assertIn("NOT a directory, nothing read there: " + nowhere, err)
        self.store.rebuild()

    def test_a_file_the_pass_cannot_read_is_counted_not_read(self):
        """A file the pass cannot read is counted as such, never as read; its cursor does not move (review of #1703, item 3).

        The `open` of the store is replaced for ONE path: no real file locking -- it is not
        portable, and none is needed.  The refusal is the one a locked file raises.
        """
        good, locked = self.path("usage-2026-12-06.ndjson"), self.path("usage-2026-12-07.ndjson")
        with open(locked, "wb") as fh:                      # fresh: each file has something to read
            fh.write(ndjson([line(500, ts="2026-12-07T10:00:00.000Z"), line(501, ts="2026-12-07T10:00:01.000Z")])
                     .encode("utf-8"))
        self.append(ndjson([line(0), line(1)]))
        target = os.path.normcase(os.path.abspath(locked))
        real_open = open

        def refusing_open(path, *args, **kwargs):
            if os.path.normcase(os.path.abspath(path)) == target:
                raise PermissionError(13, "simulated: locked by another handle")
            return real_open(path, *args, **kwargs)

        @contextlib.contextmanager
        def locked():
            """While it holds, the store cannot open the locked path."""
            usage_store.open = refusing_open                  # the name the store resolves `open` to
            try:
                yield
            finally:
                del usage_store.open

        # the pass report of the returned stats
        with locked():
            first = self.store.ingest([self.root])
        self.assertEqual((first["files_seen"], first["files_read"], first["files_unreadable"]), (2, 1, 1))
        self.assertEqual((first["lines_read"], first["facts_new"], self.facts()), (2, 2, 2))
        self.assertEqual([r[0] for r in self.store.conn.execute('SELECT "file" FROM files')],
                         [os.path.normcase(os.path.abspath(good))])   # no cursor for the unreadable file: none was moved
        # the handle is released: read ONCE at the next pass, and no fact is counted twice
        second = self.store.ingest([self.root])
        self.assertEqual((second["files_read"], second["files_unreadable"], second["lines_read"], second["facts_new"]),
                         (1, 0, 2, 2))
        self.assertEqual(self.facts(), 4)
        ok, lines = self.store.check()
        self.assertTrue(ok, "\n".join(lines))
        # the same pass through the command, on a fresh store: its stdout summary carries the counter
        other = self.db + "-command"
        out, err = io.StringIO(), io.StringIO()
        with locked(), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = usage_store.main(["ingest", "--dir", self.root, "--db", other])
        self.assertEqual(code, 0, out.getvalue() + err.getvalue())       # said, not fatal: a transient failure heals
        self.assertIn("ingest: files 2 (read 1, unreadable 1) | lines 2 | facts +2 (already known: 0)", out.getvalue())
        self.assertNotIn("NOT a directory", err.getvalue())
        code, out, err, _ = run_cli(USAGE_STORE, "ingest", "--dir", self.root, "--db", other)
        self.assertEqual(code, 0, out + err)
        self.assertIn("ingest: files 2 (read 1, unreadable 0) | lines 2 | facts +2 (already known: 0)", out)


if __name__ == "__main__":
    unittest.main(verbosity=2)
