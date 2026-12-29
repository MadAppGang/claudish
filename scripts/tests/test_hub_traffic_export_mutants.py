#!/usr/bin/env python3
"""Mutation proof for the #1731 export's atomic-write pin.

On a disposable copy, run the atomicity pin green, replace os.replace by a
plain destination write, compile the mutant, and require the same named pin to
go red.  Restore the original bytes and compare their SHA-256 before finishing.

The copy is staged and the pin is run through the shared helper of the
mutation benches (#2096): the bytecode cache is purged before every run and
the interpreter starts with `-B`.  Without both, a mutation of the same length
written in the same second as the control run is shadowed by the control's
bytecode: the mutated code never runs and the mutant is declared SURVIVED.

Run: python -I scripts/tests/test_hub_traffic_export_mutants.py
"""
import hashlib
import importlib.util
import os
import py_compile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent
PINS = HERE / "test_hub_traffic_export.py"
# lib/lane_table.py + lib/bare_roles.py since #1801: usage_dims.py reads the Token Plan builds
# through the shared predicate of lane_table.py.
TREE = ("usage_store.py", "usage-query.py", "hub-traffic-export.py",
        os.path.join("lib", "usage_dims.py"), os.path.join("lib", "cwd_lane.py"),
        os.path.join("lib", "lane_table.py"), os.path.join("lib", "bare_roles.py"))
PIN = "AtomicityPin.test_reader_never_sees_a_partial_destination"
OLD = "        os.replace(temporary, out)\n"
NEW = "        Path(out).write_bytes(data)\n"

# the shared machinery of the mutation benches (#2096): stage a tree, purge the
# bytecode cache, run a pin with `-B`. One helper, not one copy per bench.
_BENCH_SPEC = importlib.util.spec_from_file_location(
    "mutant_bench", os.path.join(str(HERE), "mutant_bench.py"))
mutant_bench = importlib.util.module_from_spec(_BENCH_SPEC)
_BENCH_SPEC.loader.exec_module(mutant_bench)

# where the pin lives, relative to the tree root, and where it comes from
PIN_RELATIVE = os.path.join("tests", PINS.name)


def _read(path):
    with open(path, "rb") as stream:
        return stream.read()


def _write(path, data):
    with open(path, "wb") as stream:
        stream.write(data)


class AtomicWriteMutation(unittest.TestCase):
    def test_direct_destination_write_turns_the_atomicity_pin_red(self):
        with tempfile.TemporaryDirectory(prefix="hub-traffic-export-mutant-") as tmp:
            tree = Path(tmp) / "scripts"
            mutant_bench.stage_tree(str(tree), str(SCRIPTS),
                                    TREE + (os.path.join("tests", PINS.name),))
            path = tree / "hub-traffic-export.py"
            source = _read(path)
            crlf = b"\r\n" in source
            text = source.decode("utf-8").replace("\r\n", "\n")
            self.assertEqual(text.count(OLD), 1, "the exact os.replace anchor must be unique")

            def run_pin():
                return mutant_bench.run_pin(str(tree), PIN_RELATIVE, PIN,
                                            timeout=60, flags=("-I",))

            code, err = run_pin()
            self.assertEqual(code, 0,
                             "CONTROL RED -- the unmutated atomicity pin failed:\n%s" % err)
            print("[atomic-write] control: PASS")
            try:
                mutated = text.replace(OLD, NEW)
                _write(path, mutated.replace("\n", "\r\n").encode("utf-8") if crlf else mutated.encode("utf-8"))
                py_compile.compile(str(path), cfile=str(Path(tmp) / "mutant.pyc"), doraise=True)
                code, err = run_pin()
            finally:
                _write(path, source)
                self.assertEqual(hashlib.sha256(_read(path)).hexdigest(),
                                 hashlib.sha256(source).hexdigest(),
                                 "the source bytes were not restored")
            named = PIN.rsplit(".", 1)[-1]
            killed = code != 0 and (("FAIL: " + named) in err or ("ERROR: " + named) in err)
            print("[atomic-write] direct write: %s; restore: SHA-256 OK"
                  % ("RED, pin named" if killed else "SURVIVED"))
            self.assertTrue(killed, "SURVIVED -- the pin stayed green with a direct write:\n%s" % err)


if __name__ == "__main__":
    unittest.main(verbosity=2)
