#!/usr/bin/env python3
"""The mutations of #1801: one per new row of the Token Plan's build list and
one per reader rule, each shown against the pin that must go red.

A pin that stays green with its guard broken proves nothing (measurement
protocol: "a control that cannot fail proves nothing").  For each mutant, on a
copy of the tree:

  1. CONTROL -- the unmutated copy runs the target pin: it must pass, else the
     red that follows would say nothing about the mutation;
  2. the one line is broken, the copy runs the same pin: it must fail AND name
     it;
  3. the file is written back and its digest compared with the copy taken
     before the gesture.

The pins are those of tests/test_lane_table_token_plan.py, which loads every
module by path: the copy is all it sees.

Run:  python scripts/tests/test_lane_table_mutants.py
"""
import hashlib
import importlib.util
import os
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
PINS = os.path.join("tests", "test_lane_table_token_plan.py")

# the shared machinery of the mutation benches (#2096): stage a tree, purge the
# bytecode cache, run a pin with `-B`. One helper, not one copy per bench.
_BENCH_SPEC = importlib.util.spec_from_file_location(
    "mutant_bench", os.path.join(HERE, "mutant_bench.py"))
mutant_bench = importlib.util.module_from_spec(_BENCH_SPEC)
_BENCH_SPEC.loader.exec_module(mutant_bench)

# what the copy needs to run the pins, nothing else
TREE = (os.path.join("lib", "lane_table.py"), os.path.join("lib", "bare_roles.py"),
        os.path.join("lib", "usage_dims.py"), os.path.join("lib", "usage_family.py"), PINS)

MUTANTS = (
    # id, what is broken, file under scripts/, the line as written, what replaces it, the pin
    ("row-1214", "the plan's 1214 build leaves the list: it reads DeepSeek PAYG again",
     os.path.join("lib", "lane_table.py"),
     '    "deepseek-v4.1-flash-1214",\n',
     "",
     "TokenPlanBuilds.test_usage_dims_reads_every_build_on_every_lane"),
    ("row-unversioned", "the plan's unversioned build leaves the list: it reads DeepSeek PAYG again",
     os.path.join("lib", "lane_table.py"),
     '    "deepseek-v4.1-flash",\n',
     "",
     "TokenPlanBuilds.test_usage_family_reads_every_build"),
    ("fold-dropped", "the predicate stops folding case",
     os.path.join("lib", "lane_table.py"),
     '            and model.strip().lower() in TOKEN_PLAN_BUILDS)\n',
     '            and model in TOKEN_PLAN_BUILDS)\n',
     "TokenPlanBuilds.test_the_predicate_folds_case_and_never_raises"),
    ("dims-rule", "the store's rule stops reading the shared list",
     os.path.join("lib", "usage_dims.py"),
     "    if _lane_table().is_token_plan_build(m):\n",
     "    if False:\n",
     "TokenPlanBuilds.test_usage_dims_reads_every_build_on_every_lane"),
    ("family-rule", "the reference pass's rule stops reading the shared list",
     os.path.join("lib", "usage_family.py"),
     "    if _lane_table().is_token_plan_build(low):\n",
     "    if False:\n",
     "TokenPlanBuilds.test_usage_family_reads_every_build"),
)


def _read(path):
    with open(path, "rb") as fh:
        return fh.read()


def _write(path, data):
    with open(path, "wb") as fh:
        fh.write(data)


def _run_pin(tree, pin):
    """Run one pin of the copy: `Class.test_name`.

    `-B` (no bytecode cache) plus the purge the shared helper does: the pin
    must always compile the CURRENT bytes of the copy, never a cache of the
    previous run. The race that decided a verdict on CI is documented in
    `mutant_bench.py`.
    """
    return mutant_bench.run_pin(tree, PINS, pin, timeout=900)


class MutationShow(unittest.TestCase):
    def test_each_mutant_is_killed_by_its_pin(self):
        tmp = tempfile.mkdtemp(prefix="lane-table-mutants-")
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
