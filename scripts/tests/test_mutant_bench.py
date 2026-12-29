#!/usr/bin/env python3
"""The shared machinery of the mutation benches (#2096).

A mutation bench stages a copy of the tree under test, runs the pin on the
copy as a CONTROL, breaks one line, runs the same pin again, and requires the
pin to go red and name itself. Three benches do that; the steps that make the
verdict trustworthy live in `mutant_bench.py`, once.

What is pinned here:

  1. the purge drops every `__pycache__` of the staged copy;
  2. a mutation shadowed by a STALE bytecode cache is still killed -- the race
     is replayed on purpose (same second, same length) and the stale cache is
     planted by hand, so the replay does not depend on the clock;
  3. the same replay WITHOUT the purge keeps the pin green -- the positive
     control: if the stale cache were harmless, pin 2 would prove nothing;
  4. no bench spawns a staged copy by itself any more: they all go through
     `mutant_bench.run_pin` (the `-B` and the purge), the legacy shape is
     gone from `scripts/tests/`, and a bench that grows a spawn of its own
     fails this test.

Run: python scripts/tests/test_mutant_bench.py
"""
import ast
import importlib.util
import os
import py_compile
import shutil
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))

_BENCH_SPEC = importlib.util.spec_from_file_location(
    "mutant_bench", os.path.join(HERE, "mutant_bench.py"))
mutant_bench = importlib.util.module_from_spec(_BENCH_SPEC)
_BENCH_SPEC.loader.exec_module(mutant_bench)

# the tree the replay stages: a module and the pin that reads it
SIM = "def value():\n    return 1\n"
PIN = '''#!/usr/bin/env python3
import importlib.util
import os
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))


def _load(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_HERE, relative_path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sim = _load("sim", "sim.py")


class Pins(unittest.TestCase):
    def test_the_value_is_one(self):
        self.assertEqual(sim.value(), 1)


if __name__ == "__main__":
    unittest.main()
'''
MUTATED = "def value():\n    return 2\n"      # the same length as SIM
SELECTOR = "Pins.test_the_value_is_one"


def _stage(tmp):
    """The tree the replay runs on: `sim.py` and the pin that reads it.

    `newline=""` so the bytes of `sim.py` are `SIM` exactly: the race needs the
    mutation to keep the SIZE of the control, and a CRLF translation on a seat
    would change it.
    """
    tree = os.path.join(tmp, "scripts")
    os.makedirs(tree, exist_ok=True)
    with open(os.path.join(tree, "sim.py"), "w", encoding="utf-8", newline="") as fh:
        fh.write(SIM)
    with open(os.path.join(tree, "pin.py"), "w", encoding="utf-8", newline="") as fh:
        fh.write(PIN)
    return tree


def _plant_stale_cache(tree):
    """Make the copy's bytecode cache shadow the mutation, on purpose.

    The cache is keyed on the source's mtime (in seconds) and its size, so a
    mutation of the SAME length that keeps the SAME mtime second leaves the
    control's cache valid: Python reuses it, the mutated code never runs and
    the pin stays green. That is the race measured on CI (Python 3.12, fast
    runner) on 29/12 -- the `window-on-write-time` mutant "survived" there and
    was killed on the seat, a second apart.

    The stale cache is planted here instead of waited for: the clock decides
    nothing, the file decides.
    """
    sim = os.path.join(tree, "sim.py")
    py_compile.compile(sim, doraise=True)          # the control's bytecode
    stamp = os.stat(sim).st_mtime
    with open(sim, "w", encoding="utf-8", newline="") as fh:
        fh.write(MUTATED)                          # the same length
    os.utime(sim, (stamp, stamp))                  # the same second
    self_check = os.path.getsize(sim) == len(SIM.encode("utf-8"))
    if not self_check:
        raise AssertionError("the mutant must keep the size: the race needs it")
    return sim


def _legacy_run(tree, selector):
    """The runner of the benches BEFORE #2096: no `-B`, no purge.

    It lives in `mutant_bench.run_pin_unguarded` -- the one place that knows
    the shape of the past, so no bench can grow it by accident.
    """
    return mutant_bench.run_pin_unguarded(tree, "pin.py", selector, timeout=120)


BENCH_DIR = os.path.dirname(os.path.abspath(__file__))
HELPER = "mutant_bench.py"
# The shape the benches ran before #2096, as the issue spells the grep. Split
# so that the literal grep below finds nothing anywhere under scripts/tests/.
LEGACY_SHAPE = "subprocess.run([sys.executable, " + "os.path.join(tree"


def _python_files():
    """Every python file of the bench directory, by name."""
    return sorted(name for name in os.listdir(BENCH_DIR)
                  if name.endswith(".py") and os.path.isfile(os.path.join(BENCH_DIR, name)))


def _reads(name):
    with open(os.path.join(BENCH_DIR, name), encoding="utf-8") as fh:
        return fh.read()


def _spawn_calls(source):
    """Every `subprocess.<spawn>` call of a source: (attr, lineno, node)."""
    found = []
    for node in ast.walk(ast.parse(source)):
        if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                and isinstance(node.func.value, ast.Name) and node.func.value.id == "subprocess"
                and node.func.attr in ("run", "call", "check_call", "check_output", "Popen")):
            found.append((node.func.attr, node.lineno, node))
    return found


def _spawns_the_interpreter(node):
    """True when the command of a spawn call holds `sys.executable`."""
    return any(isinstance(sub, ast.Attribute) and sub.attr == "executable"
               for sub in ast.walk(node))


class ContractTests(unittest.TestCase):
    """The helper is the only place that runs a pin of a copy (#2096)."""

    def test_a_bench_that_uses_the_helper_never_spawns_the_interpreter_itself(self):
        offenders = []
        for name in _python_files():
            if name == HELPER:
                continue
            source = _reads(name)
            if "mutant_bench" not in source:
                continue                      # not a bench: it does not stage a copy
            for attr, lineno, node in _spawn_calls(source):
                if _spawns_the_interpreter(node):
                    offenders.append("%s:%d (%s)" % (name, lineno, attr))
        self.assertEqual(offenders, [],
                         "a bench runs its pin by itself: it must go through "
                         "mutant_bench.run_pin (the purge and the -B)\n%s" % "\n".join(offenders))

    def test_the_legacy_shape_is_gone_from_the_bench_directory(self):
        """The grep the issue names, pinned so it cannot come back."""
        hits = [name for name in _python_files() if LEGACY_SHAPE in _reads(name)]
        self.assertEqual(hits, [],
                         "a bench runs a copy with the plain interpreter again: %s" % hits)

    def test_the_matcher_of_the_legacy_shape_sees_a_legacy_shape(self):
        """Positive control: a matcher that finds nothing proves nothing."""
        legacy = ("def _run_pin(tree, pin):\n"
                  "    done = " + LEGACY_SHAPE + ", pin)],\n"
                  "                      capture_output=True, text=True)\n"
                  "    return done.returncode\n")
        self.assertIn(LEGACY_SHAPE, legacy)
        self.assertNotIn(LEGACY_SHAPE, _reads(HELPER))

    def test_the_helper_keeps_the_one_runner_without_the_guard(self):
        """The runner of the past stays in the helper, and only there."""
        source = _reads(HELPER)
        self.assertIn("def run_pin_unguarded(", source)
        unguarded = []
        for attr, lineno, node in _spawn_calls(source):
            if not _spawns_the_interpreter(node):
                continue
            literals = {ast.literal_eval(sub) for sub in ast.walk(node)
                        if isinstance(sub, ast.Constant) and isinstance(sub.value, str)}
            if "-B" not in literals:
                unguarded.append("%s:%d" % (HELPER, lineno))
        self.assertEqual(len(unguarded), 1,
                         "the helper must keep exactly one unguarded runner (the control "
                         "of the race replay), found: %s" % unguarded)


class PurgeTests(unittest.TestCase):
    def test_the_purge_drops_every_bytecode_cache(self):
        tmp = tempfile.mkdtemp(prefix="mutant-bench-purge-")
        try:
            tree = _stage(tmp)
            cache = os.path.join(tree, "__pycache__")
            os.makedirs(cache, exist_ok=True)
            with open(os.path.join(cache, "sim.pyc"), "wb") as fh:
                fh.write(b"not a real cache")
            nested = os.path.join(tree, "lib", "__pycache__")
            os.makedirs(nested, exist_ok=True)
            with open(os.path.join(nested, "other.pyc"), "wb") as fh:
                fh.write(b"not a real cache")
            mutant_bench.purge_bytecode(tree)
            self.assertFalse(os.path.exists(cache), "the cache of the copy must be gone")
            self.assertFalse(os.path.exists(nested), "a nested cache must be gone too")
            self.assertTrue(os.path.exists(os.path.join(tree, "sim.py")),
                            "the purge must not touch the sources")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class RaceTests(unittest.TestCase):
    def test_a_mutation_shadowed_by_a_stale_cache_is_still_killed(self):
        """The race, replayed on purpose: the mutation must still be killed."""
        tmp = tempfile.mkdtemp(prefix="mutant-bench-race-")
        try:
            tree = _stage(tmp)
            _plant_stale_cache(tree)
            code, err = mutant_bench.run_pin(tree, "pin.py", SELECTOR, timeout=120)
            self.assertNotEqual(code, 0,
                                "the pin stayed green: the mutation never ran\n%s" % err)
            self.assertIn("FAIL: test_the_value_is_one", err,
                          "the pin must go red and NAME itself:\n%s" % err)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_without_the_purge_the_same_replay_stays_green(self):
        """The positive control: the stale cache really does shadow the mutation.

        Without this, pin 2 could pass for the wrong reason (a broken tree, a
        pin that never ran). A control that cannot fail proves nothing.
        """
        tmp = tempfile.mkdtemp(prefix="mutant-bench-control-")
        try:
            tree = _stage(tmp)
            _plant_stale_cache(tree)
            code, err = _legacy_run(tree, SELECTOR)
            self.assertEqual(code, 0,
                             "CONTROL RED -- the stale cache no longer shadows the "
                             "mutation, the replay proves nothing:\n%s" % err)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
