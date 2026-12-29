#!/usr/bin/env python3
"""The shared machinery of the mutation benches: stage a tree, run a pin.

A mutation bench stages a small copy of the tree under test, runs the pin on
the copy as a CONTROL, breaks one line, runs the same pin again and requires
it to go red and name itself. Four benches do that
(`test_walk_hold_sim_mutants.py`, `test_usage_store_mutants.py`,
`test_lane_table_mutants.py`, `test_hub_traffic_export_mutants.py`) and four
copies of the same ritual are four places to forget one step -- so the steps
live here, once, and a bench that runs a pin by itself fails the contract test
of `test_mutant_bench.py`.

What the steps are, and why the purge is not optional:

  * the copy is staged with `stage_tree`;
  * the pin runs through `run_pin`, which DROPS the copy's `__pycache__`
    before every run and starts the interpreter with `-B`.

The bytecode cache is keyed on the source's mtime (in SECONDS) and its size.
`-B` stops the interpreter from WRITING a cache; it does not stop it from
READING one that is already there. So a mutation of the same length, written
in the same second as the control run, keeps both keys of the control's
cache valid: Python reuses the CONTROL's bytecode, the mutated code never
runs, the pin stays green and the mutant is declared SURVIVED. Measured on CI
(Python 3.12, fast runner) on 29/12, the `window-on-write-time` mutant
"survived" that way while the seat killed it a second later: the race decided
a verdict on a pull request that touched nothing related.

The purge is what closes that: a cache that is not there cannot be read.
`test_mutant_bench.py` replays the race on purpose and pins that the
mutation is still killed.

Run: python scripts/tests/test_mutant_bench.py
"""
import os
import shutil
import subprocess
import sys

__all__ = ["purge_bytecode", "run_pin", "run_pin_unguarded", "stage_tree"]


def purge_bytecode(tree):
    """Drop every `__pycache__` under `tree`.

    The bytecode cache is keyed on the source's mtime (second) and its size,
    so a mutation of the same length written in the same second as the
    control run leaves the control's cache valid -- and Python then reuses
    it: the mutated code never runs. See the module docstring.
    """
    for root, dirs, _files in os.walk(tree):
        for name in list(dirs):
            if name == "__pycache__":
                shutil.rmtree(os.path.join(root, name), ignore_errors=True)
                dirs.remove(name)


def run_pin(tree, pin_relpath, selector, timeout=900, flags=()):
    """Run one pin of the staged copy: `pin_relpath` under `tree`.

    `pin_relpath` is the pin's path relative to the tree root (as the bench
    spells it, with `os.sep`), `selector` is what the pin's own runner takes
    (`Class.test_name`). The copy's bytecode cache is purged first and the
    interpreter is started with `-B`, so the run always compiles the CURRENT
    bytes of the copy.

    Returns `(returncode, stderr)`, the same pair every bench already reads.
    """
    purge_bytecode(tree)
    script = os.path.join(tree, *pin_relpath.split(os.sep))
    done = subprocess.run([sys.executable, *flags, "-B", script, selector],
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout)
    return done.returncode, done.stderr


def run_pin_unguarded(tree, pin_relpath, selector, timeout=900):
    """Run one pin the way the benches ran it BEFORE #2096: no purge, no `-B`.

    The runner of the past is kept here, in the one place that knows about it,
    for ONE use: the positive control of the race replay. It is the shape
    that let a stale bytecode cache shadow a mutation on CI (29/12). A bench
    must never call it -- `test_mutant_bench.py` pins that.

    Returns `(returncode, stderr)`, like `run_pin`.
    """
    script = os.path.join(tree, *pin_relpath.split(os.sep))
    done = subprocess.run([sys.executable, script, selector],
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout)
    return done.returncode, done.stderr


def stage_tree(dest, source_dir, relatives):
    """Copy `relatives` (paths relative to `source_dir`) into `dest`."""
    for rel in relatives:
        dst = os.path.join(dest, rel)
        parent = os.path.dirname(dst)
        if parent:
            os.makedirs(parent, exist_ok=True)
        shutil.copyfile(os.path.join(source_dir, rel), dst)
