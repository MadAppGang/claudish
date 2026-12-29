#!/usr/bin/env python3
"""Pins for scripts/walk-hold-sim.py - the walk hold replayed on a ledger day (#2075).

The tool answers, BEFORE a trial, how many sessions and requests the walk hold
would have kept on their step. A wrong replay is a wrong number under a
spending decision, so each rule of #2075's "Behaviour" that the replay stands
on is pinned here against a synthetic day, in both kinds of input:

  1. the hold is written by a walk that SERVED - never by a failed walk, never
     by the last rung unless asked;
  2. it is read while its expiry (fixed at the walk) has not passed AND the
     nominal was refused within the freshness window by ANY session;
  3. a held step that does not take the request gives up: today's path;
  4. a serve with no nominal attempt (an armed cascade) never reads the hold;
  5. a request without a session is out of the replay, its refusal is not;
  6. requests are replayed in ingestion order, never in file order - a line is
     written when its attempt ends;
  7. a client cancel under a hold leaves the hold; any other unserved request
     under a hold gives up;
  8. backfilled lines are read as what they are: an approximation, said so.

These pins use `assert`, not a printed accumulator (#1449): a collection of
booleans prints its own count, and a test that prints its own count can pass
while asserting nothing. The day is synthetic and written here - no ledger
line leaves the hub for a test; every session id below is eight letters.

Run: python scripts/tests/test_walk_hold_sim.py
"""

import importlib.util
import json
import os
import tempfile
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.join(_HERE, "..", "..")
SCRIPT = os.path.join(_ROOT, "scripts", "walk-hold-sim.py")

HOLD_OFF = 0
HOLD_1MIN = 60000
HOLD_2MIN = 120000


def _load(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_ROOT, relative_path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sim = _load("walk_hold_sim", os.path.join("scripts", "walk-hold-sim.py"))


def _iso(ms):
    return sim._iso(ms)


def _line(t_req, n, attempt, final, session, model, step, status="ok", http=200, tokens=100):
    """A `usage-ledger/1` line with the keys the replay reads."""
    return {"v": 1, "ts": _iso(t_req + 200), "ts_req": _iso(t_req), "instance": "inst", "req_n": n,
            "attempt": attempt, "final": final, "session8": session, "model_req": "claude-sonnet[1m]",
            "role": "sonnet", "model_served": model, "step": step, "status": status, "http": http,
            "in": tokens}


def _day():
    """Nine short histories; each names the rule of the replay it pins."""
    t0 = sim.parse_ts("2026-12-28T00:00:00Z")
    s = 1000
    lines = []
    n = [0]

    def add(session, t, model=None, step=0, refused=False):
        n[0] += 1
        if refused:
            # The nominal's attempt: rung 0, not the answer the client received.
            lines.append(_line(t, n[0], 0, model is None, session, "glm", 0, "upstream_error", 529))
        if model is not None:
            lines.append(_line(t, n[0], 1 if refused else 0, True, session, model, step))

    # A: a walk, then a return 10 s later - inside the hold, its refusal still fresh.
    add("aaaaaaaa", t0, "glm")
    add("aaaaaaaa", t0 + 10 * s, "MiniMax", 4, refused=True)
    add("aaaaaaaa", t0 + 20 * s, "glm")
    # B: the last rung - never held unless asked.
    add("bbbbbbbb", t0 + 990 * s, "glm")
    add("bbbbbbbb", t0 + 1000 * s, "DeepSeek", 5, refused=True)
    add("bbbbbbbb", t0 + 1010 * s, "glm")
    # C: nobody refused in the 45 s before the return - the hold is dropped.
    add("cccccccc", t0 + 1990 * s, "glm")
    add("cccccccc", t0 + 2000 * s, "MiniMax", 4, refused=True)
    add("cccccccc", t0 + 2045 * s, "glm")
    # D: its return is 60 s after its own walk and 10 s after E's - held on E's refusal.
    add("dddddddd", t0 + 2990 * s, "glm")
    add("dddddddd", t0 + 3000 * s, "MiniMax", 4, refused=True)
    add("eeeeeeee", t0 + 3040 * s, "glm")
    add("eeeeeeee", t0 + 3050 * s, "MiniMax", 4, refused=True)
    add("dddddddd", t0 + 3060 * s, "glm")
    # F: a return kept at 20 s; a second one 130 s after the walk - the expiry is fixed.
    add("ffffffff", t0 + 3990 * s, "glm")
    add("ffffffff", t0 + 4000 * s, "MiniMax", 4, refused=True)
    add("ffffffff", t0 + 4020 * s, "glm")
    add("ffffffff", t0 + 4130 * s, "glm")
    # G: a walk that served nothing writes no hold - the nominal refused, the
    # step refused, the request ended on that refusal. Its nominal refusal sits
    # 15 s before F3: a fresh contention that must not revive an expired hold.
    n[0] += 1
    lines.append(_line(t0 + 4115 * s, n[0], 0, False, "gggggggg", "glm", 0, "upstream_error", 529))
    lines.append(_line(t0 + 4115 * s, n[0], 1, True, "gggggggg", None, 4, "upstream_error", 529))
    add("gggggggg", t0 + 4125 * s, "glm")
    # H: served by a step with no nominal attempt - under an armed cascade.
    add("hhhhhhhh", t0 + 5990 * s, "glm")
    add("hhhhhhhh", t0 + 6000 * s, "MiniMax", 4)
    add("hhhhhhhh", t0 + 6010 * s, "MiniMax", 4)
    add("hhhhhhhh", t0 + 6020 * s, "glm")
    # I: a hold, then a walk that landed on another step - a give-up.
    add("iiiiiiii", t0 + 6990 * s, "glm")
    add("iiiiiiii", t0 + 7000 * s, "MiniMax", 4, refused=True)
    add("iiiiiiii", t0 + 7010 * s, "DeepSeek", 5, refused=True)
    add("iiiiiiii", t0 + 7020 * s, "glm")
    return lines


def _as_backfilled(lines):
    """The same day as a capture backfill sees it: no role, no rung, no http,
    and no line for an attempt that never reached a parser."""
    out = []
    for line in lines:
        if line["status"] != "ok":
            continue
        line = dict(line)
        line.update({"role": None, "step": None, "http": None, "source": "backfill-captures"})
        out.append(line)
    return out


def _report(lines, hold_values=(HOLD_OFF, HOLD_1MIN, HOLD_2MIN), fresh_ms=30000, **kwargs):
    handle, path = tempfile.mkstemp(prefix="walk-hold-sim-pin-", suffix=".ndjson")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as f:
            for line in lines:
                f.write(json.dumps(line) + "\n")
        return sim.run([path], "sonnet", None, None, hold_values, fresh_ms, **kwargs)
    finally:
        os.remove(path)


def _row(report, hold_ms, hold_last=False):
    for row in report["rows"]:
        if row["hold_ms"] == hold_ms and row["hold_last"] == hold_last:
            return row
    raise AssertionError("no row for hold %s / last %s" % (hold_ms, hold_last))


class LiveDay(unittest.TestCase):
    """The reference pass: role and rung read on the line."""

    @classmethod
    def setUpClass(cls):
        cls.day = _report(_day())

    def test_the_pass_says_it_read_the_line(self):
        assert self.day["mode"] == sim.MODE_LIVE
        assert self.day["role"] == "sonnet"

    def test_a_request_without_a_session_or_unserved_is_out_of_the_sequence(self):
        # 28 requests, one of which (G's failed walk) served nothing: 27 served.
        assert self.day["stats"]["requests"] == 28
        assert self.day["stats"]["requests_unserved"] == 1
        assert self.day["served"] == 27
        assert self.day["sessions"] == 9

    def test_a_walk_is_a_step_served_after_a_nominal_attempt_that_did_not_serve(self):
        # A1, B1, C1, D1, E1, F1, I1, I2.
        assert self.day["stats"]["walks"] == 8
        # H1 and H2: a step served with no nominal attempt on the request.
        assert self.day["stats"]["armed_serves"] == 2

    def test_the_file_order_does_not_decide_the_replay(self):
        # A line is written when its attempt ends: a long request sits below
        # the returns that followed its start. The day read backwards is the
        # same day.
        straight = _report(_day())
        backwards = _report(list(reversed(_day())))
        assert backwards["rows"] == straight["rows"]
        assert backwards["models"] == straight["models"]
        assert (backwards["stats"]["walks"], backwards["stats"]["armed_serves"]) == (8, 2)

    def test_the_last_rung_is_the_highest_one_read(self):
        # --last-step was not passed: rung 5, the highest on a line of the day.
        assert self.day["last_step"] == 5
        assert self.day["stats"]["walks_on_last_rung"] == 2

    def test_the_hold_off_row_is_the_observed_day(self):
        row = _row(self.day, HOLD_OFF)
        assert (row["sessions_before"], row["requests_before"]) == (8, 16)
        assert (row["sessions_after"], row["requests_after"]) == (8, 16)
        assert (row["out_before"], row["back_before"]) == (8, 7)
        assert (row["kept"], row["spared"], row["writes"], row["give_up"]) == (0, 0, 0, 0)

    def test_the_observed_table_of_goes_and_stays_is_read_on_the_sequence(self):
        # "goes": the previous request was on another model; "stays": the same one.
        assert self.day["models"]["MiniMax"]["goes"] == 7
        assert self.day["models"]["MiniMax"]["stays"] == 1
        assert self.day["models"]["MiniMax"]["runs"] == 7
        assert self.day["models"]["MiniMax"]["one_request_runs"] == 6
        assert self.day["models"]["DeepSeek"]["goes"] == 2
        assert self.day["models"]["DeepSeek"]["stays"] == 0

    def test_a_return_inside_the_hold_is_kept_on_the_step(self):
        # A2 (its own refusal, 10 s old) and F2 (20 s) are kept; D2 is kept on
        # ANOTHER session's refusal (E, 10 s old) although its own is 60 s old.
        row = _row(self.day, HOLD_2MIN)
        assert row["kept"] == 3
        assert row["spared"] == 0
        # A and D lose their return: 16 -> 14 changes, two sessions change less.
        assert (row["requests_after"], row["sessions_fewer"]) == (14, 2)
        assert (row["out_after"], row["back_after"]) == (8, 5)
        # A departure always remains: a session still changes, only fewer times.
        assert row["sessions_after"] == 8
        assert (row["changes_median_before"], row["changes_median_after"]) == (2, 2)
        # The step that holds them, and what they had read on the nominal.
        assert row["kept_by_model"] == {"MiniMax": 3}
        assert row["kept_in_sum"] == 300  # three kept requests, 100 fresh tokens each

    def test_the_hold_is_written_by_a_served_walk_and_never_by_the_last_rung(self):
        # A1, C1, D1, E1, F1, I1 write one; B1 and I2 are on the last rung; G1
        # served nothing.
        assert _row(self.day, HOLD_2MIN)["writes"] == 6
        assert _row(self.day, HOLD_2MIN, hold_last=True)["writes"] == 8

    def test_a_held_step_that_does_not_take_the_request_gives_up(self):
        # I2 was served by another step while the session was held on MiniMax.
        row = _row(self.day, HOLD_2MIN)
        assert row["give_up"] == 1
        # After the give-up the observed path is followed: I still changes 3 times.
        assert row["step_to_step_after"] == 1

    def test_no_nominal_refusal_inside_the_freshness_window_drops_the_hold(self):
        # C2: the only refusal is C's own, 44.8 s old.
        row = _row(self.day, HOLD_2MIN)
        assert row["contention_gone"] == 1
        # The second table shows it by itself: C keeps both its changes.
        with_fresh = _report(_day(), fresh_ms=0)
        assert _row(with_fresh, HOLD_2MIN)["kept"] == 0
        assert _row(with_fresh, HOLD_2MIN)["requests_after"] == 16

    def test_the_expiry_is_fixed_at_the_walk_and_never_extended(self):
        # F3 is 130 s after F1: past the 2-minute expiry set at F1, although F2
        # was served by the step 110 s earlier AND a refusal is 15 s old (G's).
        # With a 1-minute hold D2, 60 s after D1, is at the expiry: not kept.
        two = _row(self.day, HOLD_2MIN)
        assert (two["expired"], two["contention_gone"]) == (1, 1)
        one = _row(self.day, HOLD_1MIN)
        assert one["kept"] == 2
        assert one["requests_after"] == 15

    def test_the_last_rung_is_held_only_when_asked(self):
        row = _row(self.day, HOLD_2MIN, hold_last=True)
        # B2 is kept by B1's hold, I3 by I2's.
        assert row["kept"] == 5
        assert row["requests_after"] == 12
        assert row["sessions_fewer"] == 4
        assert row["kept_by_model"] == {"MiniMax": 3, "DeepSeek": 2}

    def test_a_failed_walk_writes_no_hold(self):
        # G alone: the nominal refused, no step served - nothing to hold.
        g_only = [line for line in _day() if line["session8"] == "gggggggg"]
        for hold_ms in (HOLD_1MIN, HOLD_2MIN, 300000):
            row = _row(_report(g_only, (hold_ms,)), hold_ms)
            assert (row["kept"], row["writes"], row["give_up"]) == (0, 0, 0)

    def test_an_armed_serve_under_a_hold_neither_reads_nor_drops_it(self):
        # A walk writes the hold; the next request is served by the step with
        # NO nominal attempt (an armed cascade) - neither a spared walk nor a
        # give-up; the hold waits and the return after it is kept.
        t0 = sim.parse_ts("2026-12-28T00:00:00Z")
        lines = [
            _line(t0, 1, 0, True, "llllllll", "glm", 0),
            _line(t0 + 1000, 2, 0, False, "llllllll", "glm", 0, "upstream_error", 529),
            _line(t0 + 1000, 2, 1, True, "llllllll", "MiniMax", 4),
            _line(t0 + 11000, 3, 1, True, "llllllll", "MiniMax", 4),
            _line(t0 + 20000, 4, 0, True, "llllllll", "glm", 0),
        ]
        row = _row(_report(lines, (HOLD_2MIN,), last_step=5), HOLD_2MIN)
        assert (row["kept"], row["spared"], row["armed_under_hold"]) == (1, 0, 1)

    def test_a_serve_with_no_nominal_attempt_never_reads_the_hold(self):
        # H alone: under an armed cascade the session never writes a hold, so
        # H3 returns to the nominal as observed whatever the hold.
        h_only = [line for line in _day() if line["session8"] == "hhhhhhhh"]
        for hold_ms in (HOLD_1MIN, HOLD_2MIN, 300000):
            report = _report(h_only, (hold_ms,))
            row = _row(report, hold_ms)
            assert (row["kept"], row["writes"], row["requests_after"]) == (0, 0, 2)

    # A sessionless walk (its refusal is a fact of the bucket), then a session
    # held 40 s after its own walk and 5 s after that refusal.
    def _sessionless_lines(self):
        t0 = sim.parse_ts("2026-12-28T00:00:00Z")
        return [
            _line(t0, 1, 0, True, "jjjjjjjj", "glm", 0),
            _line(t0 + 1000, 2, 0, False, "jjjjjjjj", "glm", 0, "upstream_error", 529),
            _line(t0 + 1000, 2, 1, True, "jjjjjjjj", "MiniMax", 4),
            _line(t0 + 39000, 3, 0, False, None, "glm", 0, "upstream_error", 529),
            _line(t0 + 39000, 3, 1, True, None, "DeepSeek", 5),
            _line(t0 + 44000, 4, 0, True, "jjjjjjjj", "glm", 0),
        ]

    def test_the_refusal_of_a_request_out_of_the_replay_still_counts(self):
        lines = self._sessionless_lines()
        with_it = _report(lines, (HOLD_2MIN,), last_step=5)
        assert _row(with_it, HOLD_2MIN)["kept"] == 1
        without = [line for line in lines if line["req_n"] != 3]
        # The session's own refusal is then 42.8 s old: outside the window.
        assert _row(_report(without, (HOLD_2MIN,), last_step=5), HOLD_2MIN)["kept"] == 0

    def test_the_highest_rung_read_counts_whether_or_not_its_request_had_a_session(self):
        lines = self._sessionless_lines()
        without = [line for line in lines if line["req_n"] != 3]
        assert _report(lines, (HOLD_OFF,))["last_step"] == 5
        # Without the sessionless walk to rung 5, MiniMax is the last rung.
        assert _report(without, (HOLD_OFF,))["last_step"] == 4

    def test_a_spared_walk_leaves_no_refusal_in_the_replayed_day(self):
        # A walks to MiniMax at 1 s (hold); its departure at 20 s is SPARED -
        # in the replayed day A makes no nominal attempt then, so no refusal
        # is noted at 20 s. C walked at 5 s and returns at 45 s: its own
        # refusal is 40 s old and stale, and there is nothing fresher - C's
        # hold is dropped for want of contention.
        t0 = sim.parse_ts("2026-12-28T00:00:00Z")
        lines = [
            _line(t0, 1, 0, True, "aaaaaaaa", "glm", 0),
            _line(t0 + 1000, 2, 0, False, "aaaaaaaa", "glm", 0, "upstream_error", 529),
            _line(t0 + 1000, 2, 1, True, "aaaaaaaa", "MiniMax", 4),
            _line(t0 + 5000, 3, 0, False, "cccccccc", "glm", 0, "upstream_error", 529),
            _line(t0 + 5000, 3, 1, True, "cccccccc", "MiniMax", 4),
            _line(t0 + 20000, 4, 0, False, "aaaaaaaa", "glm", 0, "upstream_error", 529),
            _line(t0 + 20000, 4, 1, True, "aaaaaaaa", "MiniMax", 4),
            _line(t0 + 45000, 5, 0, True, "cccccccc", "glm", 0),
        ]
        row = _row(_report(lines, (HOLD_2MIN,), last_step=5), HOLD_2MIN)
        assert (row["spared"], row["kept"], row["contention_gone"]) == (1, 0, 1)

    def test_a_client_cancel_under_a_hold_leaves_it_and_any_other_unserved_request_gives_up(self):
        # The client hung up 10 s after the walk: nothing says the step refused.
        t0 = sim.parse_ts("2026-12-28T00:00:00Z")
        def day(status):
            return [
                _line(t0, 1, 0, True, "kkkkkkkk", "glm", 0),
                _line(t0 + 1000, 2, 0, False, "kkkkkkkk", "glm", 0, "upstream_error", 529),
                _line(t0 + 1000, 2, 1, True, "kkkkkkkk", "MiniMax", 4),
                _line(t0 + 11000, 3, 0, True, "kkkkkkkk", None, 0, status),
                _line(t0 + 20000, 4, 0, True, "kkkkkkkk", "glm", 0),
            ]
        # Rung 5 is named: on this day alone the walk's rung would read as the last.
        cancel = _row(_report(day("client_cancel"), (HOLD_2MIN,), last_step=5), HOLD_2MIN)
        assert (cancel["kept"], cancel["give_up"], cancel["cancelled_under_hold"]) == (1, 0, 1)
        broken = _row(_report(day("broken"), (HOLD_2MIN,), last_step=5), HOLD_2MIN)
        assert (broken["kept"], broken["give_up"], broken["cancelled_under_hold"]) == (0, 1, 0)


class BackfilledDay(unittest.TestCase):
    """The same day as `usage-backfill-captures.py` writes it."""

    @classmethod
    def setUpClass(cls):
        cls.day = _report(_as_backfilled(_day()), last_model="DeepSeek")

    def test_the_pass_says_it_inferred(self):
        assert self.day["mode"] == sim.MODE_INFER
        assert self.day["nominal"] == "glm"

    def test_a_departure_is_a_walk_and_a_stay_is_neither_walk_nor_armed(self):
        assert self.day["stats"]["walks"] == 8
        assert self.day["stats"]["pinned_serves"] == 2
        assert self.day["stats"]["armed_serves"] == 0

    def test_a_failed_walk_left_no_line(self):
        assert self.day["stats"]["requests"] == 27
        assert self.day["stats"]["requests_unserved"] == 0

    def test_the_replay_reads_the_same_rules_on_the_inferred_walks(self):
        row = _row(self.day, HOLD_2MIN)
        assert row["give_up"] == 1
        assert row["requests_after"] == 13
        assert _row(self.day, HOLD_2MIN, hold_last=True)["kept"] == 5

    def test_the_inference_over_reads_an_armed_cascade_and_says_so(self):
        # H1 is a departure to the backfill: H2 is spared, H3 kept - one kept
        # more than the live pass. That is why the live pass is the reference.
        row = _row(self.day, HOLD_2MIN)
        assert (row["kept"], row["spared"]) == (4, 1)
        live = _report(_day(), (HOLD_OFF, HOLD_2MIN))
        assert _row(live, HOLD_2MIN)["kept"] == 3

    def test_without_a_last_model_no_model_is_read_as_last(self):
        day = _report(_as_backfilled(_day()))
        assert day["last_model"] is None
        assert _row(day, HOLD_2MIN)["kept"] == 5

    def test_the_role_of_a_backfilled_line_is_read_on_the_requested_id(self):
        # Role keywords only: a bare provider id is never guessed into a role.
        assert sim.role_of_model_req("claude-sonnet[1m]") == "sonnet"
        assert sim.role_of_model_req("claude-opus[1m]") == "opus"
        assert sim.role_of_model_req("glm-5.3") is None
        assert sim.role_of_model_req(None) is None


class Output(unittest.TestCase):
    """What leaves the tool - and what never does."""

    def _paths(self, lines):
        handle, path = tempfile.mkstemp(prefix="walk-hold-sim-out-", suffix=".ndjson")
        with os.fdopen(handle, "w", encoding="utf-8") as f:
            for line in lines:
                f.write(json.dumps(line) + "\n")
        return path

    def test_no_output_lists_a_session(self):
        path = self._paths(_day())
        try:
            report = sim.run([path], "sonnet", None, None, (HOLD_OFF, HOLD_2MIN), 30000)
            text = sim.render(report)
            dumped = json.dumps(report, sort_keys=True)
            for session in ("aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd", "eeeeeeee",
                            "ffffffff", "gggggggg", "hhhhhhhh", "iiiiiiii"):
                assert session not in text
                assert session not in dumped
            assert "replay, the last rung never held (default)" in text  # the two tables are there
            assert "replay, the last rung HELD too" in text
            assert "HELD too" in text and "never held" in text
            assert "kept requests by the step that holds them" in text
        finally:
            os.remove(path)

    def test_an_empty_window_is_not_a_verdict(self):
        path = self._paths(_day()[:1])  # one line of the sonnet role, then a window without it
        try:
            code = sim.main(["--ledger", path, "--role", "opus"])
            assert code == 2
        finally:
            os.remove(path)

    def test_the_window_is_read_on_the_ingestion_time_and_said(self):
        path = self._paths(_day())
        try:
            # Session A: three requests, four lines, inside 21 s; the other 33
            # lines of the role (37 on the day) are read and left out.
            report = sim.run([path], "sonnet", sim.parse_ts("2026-12-28T00:00:00Z"),
                             sim.parse_ts("2026-12-28T00:00:21Z"), (HOLD_2MIN,), 30000)
            assert report["served"] == 3
            assert report["stats"]["lines"] == 4
            assert report["stats"]["lines_of_role"] == 37
            assert report["stats"]["lines_after_window"] == 33
            assert report["stats"]["lines_before_window"] == 0
            assert "lines in window 4 (of the role read: 37)" in sim.render(report)
            # A written line sits AFTER its ingestion time: the request goes in.
            late = [dict(line, ts=_iso(sim.parse_ts(line["ts_req"]) + 600000)) for line in _day()[:1]]
            late_path = self._paths(late)
            try:
                late_report = sim.run([late_path], "sonnet", sim.parse_ts("2026-12-28T00:00:00Z"),
                                      sim.parse_ts("2026-12-28T00:00:21Z"), (HOLD_OFF,), 30000)
                assert late_report["served"] == 1
            finally:
                os.remove(late_path)
        finally:
            os.remove(path)

    def test_a_time_is_read_or_refused_never_defaulted(self):
        moment = sim.parse_ts("2026-12-28T00:00:00Z")
        assert sim._iso(moment) == "2026-12-28T00:00:00.000Z"
        assert sim.parse_ts("2026-12-28T01:00:00+01:00") == moment
        assert sim.parse_ts("2026-12-28T00:00:00") == moment
        assert sim.parse_ts("") is None
        assert sim.parse_ts("yesterday") is None
        assert sim.parse_ts(None) is None

    def test_a_line_that_is_not_a_ledger_line_is_counted_and_skipped(self):
        handle, path = tempfile.mkstemp(prefix="walk-hold-sim-bad-", suffix=".ndjson")
        with os.fdopen(handle, "w", encoding="utf-8") as f:
            f.write("not json\n")
            f.write(json.dumps({"v": 2, "role": "sonnet"}) + "\n")
            for line in _day()[:3]:
                f.write(json.dumps(line) + "\n")
        try:
            report = sim.run([path], "sonnet", None, None, (HOLD_OFF,), 30000)
            assert report["stats"]["lines_unparsable"] == 1
            assert report["stats"]["lines_other_shape"] == 1
            assert report["stats"]["lines"] == 3
            assert report["served"] == 2
        finally:
            os.remove(path)


if __name__ == "__main__":
    unittest.main(verbosity=2)
