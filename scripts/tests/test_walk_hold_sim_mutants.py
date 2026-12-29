#!/usr/bin/env python3
"""The mutations of scripts/walk-hold-sim.py, each shown against the pin that
must go red (#2075).

The replay stands between a day of ledger and a number under a spending
decision. A pin that stays green with its guard broken proves nothing
(measurement protocol: "a control that cannot fail proves nothing"). For each
mutant, on a copy of the tree:

  1. CONTROL -- the unmutated copy runs the target pin: it must pass, else the
     red that follows would say nothing about the mutation;
  2. the one line is broken, the copy runs the same pin: it must fail AND name
     it;
  3. the file is written back and its digest compared with the copy taken
     before the gesture.

Run:  python scripts/tests/test_walk_hold_sim_mutants.py
"""
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
PINS = os.path.join("tests", "test_walk_hold_sim.py")

# what the copy needs to run the pins, nothing else
TREE = ("walk-hold-sim.py", PINS)

MUTANTS = (
    # id, what is broken, file under scripts/, the line as written, what replaces it, the pin
    ("freshness-window", "a hold is read with no nominal refusal inside the freshness window",
     "walk-hold-sim.py",
     '        if hold is not None and not _contended(refusal_times, req["t"], fresh_ms):\n',
     '        if False and not _contended(refusal_times, req["t"], fresh_ms):\n',
     "LiveDay.test_no_nominal_refusal_inside_the_freshness_window_drops_the_hold"),
    ("expiry-extended", "the expiry is extended each time the hold serves",
     "walk-hold-sim.py",
     '                outcome[req["key"]] = {"kind": "kept", "model": hold["model"]}\n'
     '                counts["kept"] += 1\n'
     '                continue\n',
     '                outcome[req["key"]] = {"kind": "kept", "model": hold["model"]}\n'
     '                counts["kept"] += 1\n'
     '                hold["expires"] = req["t"] + hold_ms\n'
     '                continue\n',
     "LiveDay.test_the_expiry_is_fixed_at_the_walk_and_never_extended"),
    ("expiry-ignored", "an expired hold is still read",
     "walk-hold-sim.py",
     '        if hold is not None and req["t"] >= hold["expires"]:\n',
     '        if False and req["t"] >= hold["expires"]:\n',
     "LiveDay.test_the_expiry_is_fixed_at_the_walk_and_never_extended"),
    ("last-rung-held", "the last rung is held without CLAUDISH_FAILOVER_WALK_HOLD_LAST",
     "walk-hold-sim.py",
     '                and not (req["is_last"] and not hold_last)):\n',
     '                and True):\n',
     "LiveDay.test_the_hold_is_written_by_a_served_walk_and_never_by_the_last_rung"),
    ("failed-walk-writes", "a walk that served nothing writes a hold",
     "walk-hold-sim.py",
     '        if (hold_ms > 0 and req["served"] and req["walk"]\n',
     '        if (hold_ms > 0 and ((req["served"] and req["walk"]) or req["nominal_tried"])\n',
     "LiveDay.test_a_failed_walk_writes_no_hold"),
    ("armed-spared", "a serve with no nominal attempt under a hold is read as a spared walk",
     "walk-hold-sim.py",
     '            if req["armed"]:\n',
     '            if False:\n',
     "LiveDay.test_an_armed_serve_under_a_hold_neither_reads_nor_drops_it"),
    ("cancel-gives-up", "a client cancel under a hold drops the hold",
     "walk-hold-sim.py",
     '            elif not req["served"] and req["status"] == "client_cancel":\n',
     '            elif False:\n',
     "LiveDay.test_a_client_cancel_under_a_hold_leaves_it_and_any_other_unserved_request_gives_up"),
    ("give-up-keeps-hold", "a held step that did not take the request keeps the hold",
     "walk-hold-sim.py",
     '                del holds[session]\n'
     '                counts["give_up"] += 1\n',
     '                counts["give_up"] += 1\n',
     "LiveDay.test_a_held_step_that_does_not_take_the_request_gives_up"),
    ("sessionless-refusal-dropped", "the refusal of a request without a session is not noted",
     "walk-hold-sim.py",
     '        for moment in req["refusals"]:\n'
     '            bisect.insort(refusal_times, moment)\n',
     '        if session:\n'
     '            for moment in req["refusals"]:\n'
     '                bisect.insort(refusal_times, moment)\n',
     "LiveDay.test_the_refusal_of_a_request_out_of_the_replay_still_counts"),
    ("spared-refusal-noted", "a request served by the hold notes the nominal refusal it never made",
     "walk-hold-sim.py",
     '        if hold is not None:\n'
     '            if req["armed"]:\n',
     '        for moment in req["refusals"]:\n'
     '            bisect.insort(refusal_times, moment)\n'
     '        if hold is not None:\n'
     '            if req["armed"]:\n',
     "LiveDay.test_a_spared_walk_leaves_no_refusal_in_the_replayed_day"),
    ("file-order", "requests are replayed in file order, not in ingestion order",
     "walk-hold-sim.py",
     '    requests.sort(key=lambda req: (req["t"], req["order"]))\n',
     '    pass\n',
     "LiveDay.test_the_file_order_does_not_decide_the_replay"),
    ("window-on-write-time", "the window is read on the time the line was written",
     "walk-hold-sim.py",
     '                t_req = parse_ts(line.get("ts_req"))\n'
     '                if t_req is None:\n'
     '                    t_req = parse_ts(line.get("ts"))\n',
     '                t_req = parse_ts(line.get("ts"))\n'
     '                if t_req is None:\n'
     '                    t_req = parse_ts(line.get("ts_req"))\n',
     "Output.test_the_window_is_read_on_the_ingestion_time_and_said"),
    ("last-rung-from-sessions", "the highest rung read counts a request with a session only",
     "walk-hold-sim.py",
     '            if isinstance(step, int) and not isinstance(step, bool) and step > max_step_read:\n',
     '            if req["session"] and isinstance(step, int) and not isinstance(step, bool)'
     ' and step > max_step_read:\n',
     "LiveDay.test_the_highest_rung_read_counts_whether_or_not_its_request_had_a_session"),
    ("stay-is-a-walk", "on backfilled lines a stay is read as a walk",
     "walk-hold-sim.py",
     '            walk = on_step and from_nominal\n',
     '            walk = on_step\n',
     "BackfilledDay.test_a_departure_is_a_walk_and_a_stay_is_neither_walk_nor_armed"),
    ("step-serve-is-a-walk", "on live lines a step served with no nominal attempt is read as a walk",
     "walk-hold-sim.py",
     '            walk = on_step and req["nominal_tried"]\n',
     '            walk = on_step\n',
     "LiveDay.test_a_walk_is_a_step_served_after_a_nominal_attempt_that_did_not_serve"),
)


def _read(path):
    with open(path, "rb") as fh:
        return fh.read()


def _write(path, data):
    with open(path, "wb") as fh:
        fh.write(data)


def _purge_bytecode(tree):
    """Drop every `__pycache__` of the copy.

    A stale `.pyc` can shadow the mutation and make it INVISIBLE: the bytecode
    cache is keyed on the source's mtime (second) and its size. The mutation
    below swaps `ts` and `ts_req` - the two blocks are the same length - so a
    copy written and mutated inside the SAME second keeps the size AND the
    mtime-second of the control run, and Python then reuses the CONTROL's
    bytecode: the mutated code never runs and the pin stays green. Measured on
    CI (Python 3.12, fast runner) the `window-on-write-time` mutant SURVIVED
    that way; on the seat (the copy and the mutation a second apart) it was
    killed. The race decided a verdict.
    """
    for root, dirs, _files in os.walk(tree):
        for name in list(dirs):
            if name == "__pycache__":
                shutil.rmtree(os.path.join(root, name), ignore_errors=True)
                dirs.remove(name)


def _run_pin(tree, pin):
    """Run one pin of the copy: `Class.test_name`.

    `-B` (no bytecode cache) plus the purge above: the pin must always
    compile the CURRENT bytes of the copy, never a cache of the previous run.
    """
    _purge_bytecode(tree)
    done = subprocess.run([sys.executable, "-B", os.path.join(tree, *PINS.split(os.sep)), pin],
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=180)
    return done.returncode, done.stderr


class MutationShow(unittest.TestCase):
    def test_each_mutant_is_killed_by_its_pin(self):
        tmp = tempfile.mkdtemp(prefix="walk-hold-sim-mutants-")
        tree = os.path.join(tmp, "scripts")
        shown = []
        try:
            for rel in TREE:
                dst = os.path.join(tree, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copyfile(os.path.join(SCRIPTS, rel), dst)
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

    def test_a_mutation_cannot_be_shadowed_by_a_stale_bytecode_cache(self):
        """The race that decided a verdict on CI (29/12): the copy and the
        mutated file landed in the SAME second, the two blocks have the same
        length, so the bytecode cache of the control run was still valid and
        the MUTATED CODE NEVER RAN: the pin stayed green and the mutant was
        declared SURVIVED. The race is replayed here on purpose - the
        mutation must still be killed.
        """
        ident = "window-on-write-time"
        entry = next(m for m in MUTANTS if m[0] == ident)
        _ident, _what, rel, old, new, pin = entry
        tmp = tempfile.mkdtemp(prefix="walk-hold-sim-cache-")
        tree = os.path.join(tmp, "scripts")
        try:
            for r in TREE:
                dst = os.path.join(tree, r)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copyfile(os.path.join(SCRIPTS, r), dst)
            path = os.path.join(tree, rel)
            source = _read(path)
            stamp = os.stat(path).st_mtime
            text = source.decode("utf-8").replace("\r\n", "\n")
            crlf = b"\r\n" in source
            mutated = text.replace(old, new)
            if crlf:
                mutated = mutated.replace("\n", "\r\n")
            mutated = mutated.encode("utf-8")
            self.assertEqual(len(mutated), len(source),
                             "the mutant must keep the size: the race needs it")
            code, err = _run_pin(tree, pin)
            self.assertEqual(code, 0, "CONTROL RED -- %s does not pass on the unmutated copy:\n%s" % (pin, err))
            try:
                _write(path, mutated)
                os.utime(path, (stamp, stamp))   # the same second as the copy
                code, err = _run_pin(tree, pin)
            finally:
                _write(path, source)
            named = pin.rsplit(".", 1)[-1]
            self.assertTrue(code != 0 and (("FAIL: " + named) in err or ("ERROR: " + named) in err),
                            "the mutation was shadowed by a stale bytecode cache: the pin stayed green\n%s" % err)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
