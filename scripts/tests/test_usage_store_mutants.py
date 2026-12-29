#!/usr/bin/env python3
"""The mutations: the three #1698 names, plus one per behaviour the reviews
of #1703 and its follow-up (#1716) asked to be pinned, each shown against the
pin that must go red.

A pin that stays green with its guard broken proves nothing (measurement
protocol: "a control that cannot fail proves nothing").  For each mutant, on a
copy of the tree:

  1. CONTROL -- the unmutated copy runs the target pin: it must pass, else the
     red that follows would say nothing about the mutation;
  2. the one line is broken, the copy runs the same pin: it must fail AND name
     it;
  3. the file is written back and its digest compared with the copy taken
     before the gesture.

Run:  python scripts/tests/test_usage_store_mutants.py
"""
import hashlib
import importlib.util
import os
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
PINS = os.path.join("tests", "test_usage_store.py")

# the shared machinery of the mutation benches (#2096): stage a tree, purge the
# bytecode cache, run a pin with `-B`. One helper, not one copy per bench.
_BENCH_SPEC = importlib.util.spec_from_file_location(
    "mutant_bench", os.path.join(HERE, "mutant_bench.py"))
mutant_bench = importlib.util.module_from_spec(_BENCH_SPEC)
_BENCH_SPEC.loader.exec_module(mutant_bench)

# what the copy needs to run the pins, nothing else.  `lib/blind_spot.py` is NOT
# here: the ledger states its own BLIND sentence (scripts/usage_store.py), so a
# reader that went back to the capture readers' module would not find it.
# `lib/lane_table.py` + `lib/bare_roles.py` are here since #1801: usage_dims.py
# reads the Token Plan's builds through the shared predicate.
TREE = ("usage_store.py", "usage-query.py", os.path.join("lib", "usage_dims.py"),
        os.path.join("lib", "cwd_lane.py"), os.path.join("lib", "lane_table.py"),
        os.path.join("lib", "bare_roles.py"), PINS)

MUTANTS = (
    # id, what is broken, file under scripts/, the line as written, what replaces it, the pin
    ("follow-a", "a failed read keeps its facts without a cursor", "usage_store.py",
     '                    # line is one fact.\n                    st["files_unreadable"] += 1\n'
     '                    del batch[batch_start:]\n',
     '                    # line is one fact.\n                    st["files_unreadable"] += 1\n',
     "UsageStoreLimits.test_a_first_read_that_fails_midway_heals_at_the_next_pass"),
    ("follow-b", "walk suppresses listing errors", "usage_store.py",
     'os.walk(root_abs, onerror=onerror)', 'os.walk(root_abs)',
     "UsageStoreLimits.test_a_root_whose_listing_is_refused_fails_the_pass"),
    ("follow-c-stat", "stat refusal is not counted", "usage_store.py",
     '                    stat = os.stat(path)\n                except OSError:\n                    st["files_unreadable"] += 1\n',
     '                    stat = os.stat(path)\n                except OSError:\n                    pass\n',
     "UsageStoreLimits.test_a_file_whose_stat_is_refused_is_counted_unreadable"),
    ("follow-c-probe", "probe refusal is not counted", "usage_store.py",
     '                    start = self._resume_offset(key, stat)\n                except OSError:\n                    st["files_unreadable"] += 1\n',
     '                    start = self._resume_offset(key, stat)\n                except OSError:\n                    pass\n',
     "UsageStoreLimits.test_a_file_whose_probe_is_refused_is_counted_unreadable"),
    ("follow-d-index", "old index error escapes", "usage_store.py",
     "                if 'requests_null_attempt' not in statement:\n",
     "                if True:\n",
     "UsageStoreLimits.test_a_store_with_two_null_attempt_facts_is_refused_with_a_sentence"),
    ("follow-d-lanes", "an alias is added without reviewing the delta", os.path.join("lib", "usage_dims.py"),
     '    "mmc": MINIMAX,\n', '    "mmc": MINIMAX,\n    "mmax": MINIMAX,\n',
     "test_pin5_payer_lanes_without_family_are_explicit"),
    ("follow-a-cursor", "a cursor the pass cannot take leaves the facts without it", "usage_store.py",
     '                    # same rule, what it produced is left to the next pass.\n'
     '                    st["files_unreadable"] += 1\n                    del batch[batch_start:]\n',
     '                    # same rule, what it produced is left to the next pass.\n'
     '                    st["files_unreadable"] += 1\n',
     "UsageStoreLimits.test_a_file_whose_cursor_cannot_be_taken_is_counted_not_read"),
    ("follow-a-counted", "a file whose facts were dropped is counted read as well", "usage_store.py",
     '                        head = fh.read(_HEAD)\n                except OSError:\n',
     '                        head = fh.read(_HEAD)\n                except OSError:\n'
     '                    st["files_read"] += 1\n',
     "UsageStoreLimits.test_a_file_whose_cursor_cannot_be_taken_is_counted_not_read"),
    ("follow-d-narrow", "any integrity error is read as an old store", "usage_store.py",
     "                if 'requests_null_attempt' not in statement:\n",
     "                if False:\n",
     "UsageStoreLimits.test_an_integrity_error_of_another_statement_is_not_read_as_an_old_store"),
    ("a", "the cursor is removed: every pass reads every file again",
     "usage_store.py",
     "                    return 0            # same length, other content\n        return resume\n",
     "                    return 0            # same length, other content\n        return 0\n",
     "test_pin2_incremental_reads_exactly_the_appended_lines"),
    ("b", "the aggregates leave the facts' transaction, and the pass is interrupted between the two",
     "usage_store.py",
     "            _update_aggregates(conn, before, fold_all)\n",
     '            conn.execute("COMMIT")\n            conn.execute("BEGIN IMMEDIATE")\n'
     "            _update_aggregates(conn, before, fold_all)\n",
     "test_pin4_interrupted_pass_leaves_no_trace"),
    ("c", "the Token Plan's build is classed with DeepSeek PAYG",
     os.path.join("lib", "usage_dims.py"),
     '    if _lane_table().is_token_plan_build(m):\n',
     "    if False:\n",
     "test_pin5_provider_family_case_table"),
    # the review of #1703: one mutant per corrected behaviour
    ("d", "the payer table classes the direct OpenAI key with the Codex subscription (review 1)",
     os.path.join("lib", "usage_dims.py"),
     '    "oai": UNKNOWN,\n',
     '    "oai": "subscription",\n',
     "test_pin5_payer_class_is_read_from_the_lane"),
    ("e", "the aggregates class the family only: the lane is not read (review 1)",
     "usage_store.py",
     "payer_of(family, provider), model_served,\n",
     "payer_of(family), model_served,\n",
     "test_pin5_payer_class_is_read_from_the_lane"),
    ("n", "the family fallback pays a plan for a vendor that has a direct key too (review 1)",
     os.path.join("lib", "usage_dims.py"),
     '    ANTHROPIC: "subscription",\n',
     '    ANTHROPIC: "subscription",\n    OPENAI: "subscription",\n    MINIMAX: "subscription",\n'
     '    ZAI: "subscription",\n    KIMI: "subscription",\n',
     "test_pin5_payer_class_is_read_from_the_lane"),
    ("f", "a root that is not a directory is a green pass again (review 2)",
     "usage_store.py",
     "                return 2            # the code says it too; the check's lines above keep their say\n",
     "                return 0            # the code says it too; the check's lines above keep their say\n",
     "UsageStoreLimits.test_a_root_that_is_not_a_directory_fails_the_pass"),
    ("g", "a file is counted read before anything was read of it (review 3)",
     "usage_store.py",
     '                try:\n                    with open(path, "rb") as fh:\n',
     '                try:\n                    st["files_read"] += 1\n                    with open(path, "rb") as fh:\n',
     "UsageStoreLimits.test_a_file_the_pass_cannot_read_is_counted_not_read"),
    ("h", "a file the pass could not read is counted nowhere (review 3)",
     "usage_store.py",
     '                    # line is one fact.\n                    st["files_unreadable"] += 1\n',
     "                    # line is one fact.\n",
     "UsageStoreLimits.test_a_file_the_pass_cannot_read_is_counted_not_read"),
    ("m", "the pass report prints no unreadable file, whatever the pass counted (review 3)",
     "usage_store.py",
     'stats["files_unreadable"],\n',
     "0,\n",
     "UsageStoreLimits.test_a_file_the_pass_cannot_read_is_counted_not_read"),
    ("i", "the ledger's BLIND line borrows the capture readers' causes again (review 4)",
     "usage_store.py",
     "                     ' (the root holding its ledger is not ingested here,'\n"
     "                     ' or its proxy does not write the ledger yet)')\n",
     "                     ' (no capture from {machine} in this window, outage traffic may not be'\n"
     "                     ' reconciled yet)')\n",
     "test_pin8_a_fleet_machine_without_a_line_is_blind"),
    ("j", "a null attempt is a licence to count one request twice (review 5)",
     "usage_store.py",
     "'CREATE UNIQUE INDEX IF NOT EXISTS requests_null_attempt",
     "'CREATE INDEX IF NOT EXISTS requests_null_attempt",
     "UsageStoreLimits.test_a_null_attempt_is_the_fact_of_its_request"),
    ("k", "WIRE_DECIDES carries three of its five names again (review 6)",
     os.path.join("lib", "usage_dims.py"),
     '    "openai-compatible": UNKNOWN, "anthropic-compatible": UNKNOWN}\n',
     '    "openai-compatible": UNKNOWN}\n',
     "test_pin5_wire_names_and_decides_cannot_drift"),
    ("l", "a COMPATIBLE wire decides as if it were one vendor's own (review 6)",
     os.path.join("lib", "usage_dims.py"),
     '"anthropic-compatible": UNKNOWN}',
     '"anthropic-compatible": ANTHROPIC}',
     "test_pin5_wire_names_and_decides_cannot_drift"),
    # #1716 d and nit 3: the errors of no hour, and the two lines of a wrong ask
    ("follow-d-none-check", "a coverage row of errors and no line is compared as a line carrier",
     "usage_store.py",
     '            "SELECT hour, source, root, SUM(lines) FROM coverage"\n'
     '            " WHERE lines > 0 OR parse_errors = 0 GROUP BY 1, 2, 3")}\n',
     '            "SELECT hour, source, root, SUM(lines) FROM coverage"\n'
     '            " GROUP BY 1, 2, 3")}\n',
     "UsageStoreLimits.test_a_file_with_no_parseable_line_stays_green_and_its_errors_are_printed"),
    ("follow-d-none-query", "the errors of no hour are printed by no query", "usage_store.py",
     '            "SELECT source, root, parse_errors FROM coverage WHERE hour = ? AND parse_errors > 0"\n',
     '            "SELECT source, root, parse_errors FROM coverage WHERE hour = ? AND parse_errors > 0 AND 0"\n',
     "UsageStoreLimits.test_a_file_with_no_parseable_line_stays_green_and_its_errors_are_printed"),
    ("follow-d-none-text", "the answer prints the window's count only, no line of its own",
     "usage-query.py",
     '    for e in cov.get("no_hour", []):\n'
     '        out.append("  parse errors with no hour (outside every window): %s  %s: %s line(s)"\n'
     '                   % (e["source"], e["root"], _i(e["parse_errors"])))\n',
     '    for e in []:\n'
     '        out.append("  parse errors with no hour (outside every window): %s  %s: %s line(s)"\n'
     '                   % (e["source"], e["root"], _i(e["parse_errors"])))\n',
     "UsageStoreLimits.test_a_file_with_no_parseable_line_stays_green_and_its_errors_are_printed"),
    ("follow-d-nit3", "the refused root's early return swallows the missing-root line",
     "usage_store.py",
     '            if stats["missing_roots"]:\n'
     '                print("usage_store: NOT a directory, nothing read there: %s"\n'
     '                      % ", ".join(stats["missing_roots"]), file=sys.stderr)\n'
     '            if stats["refused_roots"]:\n'
     '                return 2            # said above: the other roots were read, the pass is not green\n'
     '            if stats["missing_roots"]:\n'
     '                return 2            # the code says it too; the check\'s lines above keep their say\n',
     '            if stats["refused_roots"]:\n'
     '                return 2            # said above: the other roots were read, the pass is not green\n'
     '            if stats["missing_roots"]:\n'
     '                print("usage_store: NOT a directory, nothing read there: %s"\n'
     '                      % ", ".join(stats["missing_roots"]), file=sys.stderr)\n'
     '                return 2            # the code says it too; the check\'s lines above keep their say\n',
     "UsageStoreLimits.test_a_refused_root_and_a_missing_root_print_their_two_lines"),
)


def _read(path):
    with open(path, "rb") as fh:
        return fh.read()


def _write(path, data):
    with open(path, "wb") as fh:
        fh.write(data)


def _run_pin(tree, pin):
    """Run one pin of the copy: `test_name` (of UsageStorePins) or `Class.test_name`.

    `-B` (no bytecode cache) plus the purge the shared helper does: the pin
    must always compile the CURRENT bytes of the copy, never a cache of the
    previous run. The race that decided a verdict on CI is documented in
    `mutant_bench.py`.
    """
    name = pin if "." in pin else "UsageStorePins." + pin
    return mutant_bench.run_pin(tree, PINS, name, timeout=900)


class MutationShow(unittest.TestCase):
    def test_each_mutant_is_killed_by_its_pin(self):
        tmp = tempfile.mkdtemp(prefix="usage-store-mutants-")
        tree = os.path.join(tmp, "scripts")
        shown = []
        try:
            mutant_bench.stage_tree(tree, SCRIPTS, TREE)
            for ident, what, rel, old, new, pin in MUTANTS:
                with self.subTest(mutant=ident):
                    path = os.path.join(tree, rel)
                    source = _read(path)
                    crlf = b"\r\n" in source            # the tree of a seat that checks out CRLF
                    text = source.decode("utf-8").replace("\r\n", "\n")
                    self.assertEqual(text.count(old), 1,
                                     "mutant %s: its line is not in %s exactly once" % (ident, rel))
                    code, err = _run_pin(tree, pin)
                    self.assertEqual(code, 0, "CONTROL RED -- %s does not pass on the unmutated copy:\n%s" % (pin, err))
                    try:
                        mutated = text.replace(old, new)
                        _write(path, mutated.replace("\n", "\r\n").encode("utf-8") if crlf else mutated.encode("utf-8"))
                        code, err = _run_pin(tree, pin)
                    finally:
                        _write(path, source)
                        self.assertEqual(hashlib.sha256(_read(path)).digest(), hashlib.sha256(source).digest(),
                                         "the restore of %s did not put the original bytes back" % rel)
                    named = pin.rsplit(".", 1)[-1]     # unittest names the method, not the class
                    killed = code != 0 and (("FAIL: " + named) in err or ("ERROR: " + named) in err)
                    shown.append("[mutant %s] %s | pin %s | control: pass | mutant: %s"
                                 % (ident, what, pin, "RED, the pin is named" if killed else "SURVIVED"))
                    print(shown[-1])
                    self.assertTrue(killed, "SURVIVED -- the pin stayed green with its guard broken:\n%s" % err)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        self.assertEqual(len(shown), len(MUTANTS))


if __name__ == "__main__":
    unittest.main(verbosity=2)
