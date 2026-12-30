#!/usr/bin/env python3
"""Pins for ledger-coverage.py -- the #2052 reading (captures without a line).

The tool reads the direction #2052's third criterion names: a REQUEST CAPTURE
that has NO usage-ledger line. The pins pin the parts that could turn a
verdict into a claim:

  P1  a capture whose response CLOSED and that has no line -> lost_closed_response
      (the attempt finished, a line was owed: the #2052 symptom)
  P2  a capture with no response of its life -> no_response (no line was owed)
  P3  a capture that HAS a line -> not missing, and counted with_line
  P4  a capture older than the ledger's first line -> outside_ledger, NOT a
      symptom: the ledger did not exist yet
  P5  a response of ANOTHER life (same counter, other instance) -> not paired:
      the instance rule holds the crossed pair out
  P6  two lives sharing one counter -> each capture pairs with ITS response
  P7  a capture younger than the grace -> in_flight, never in the verdict
  P8  the counts sum back
  P9  a line whose capture is gone, with an expected status -> counted apart,
      not a hole
  P10 a capture whose envelope carries no instance -> unjoinable (a blind
      spot), never a missing line
  P11 the CLI: the exit code is 3 when a capture misses its line, 0 when none
      does, and the JSON document carries the same figure
  P12 an EMPTY ledger over a corpus of captures is NOT an all-clear: exit 2,
      the verdict says the ledger is empty, the blind spot is named
      (`ledger_empty`); with --since the window asked for is judged, and every
      capture in it is missing (exit 3)
  P13 a window with NO capture to judge (an empty corpus over a non-empty
      ledger, or only captures still in flight) is NOT an all-clear: exit 2,
      the verdict says no capture to judge

Run standalone (no pytest needed):
  python scripts/tests/test_ledger_coverage.py
Or under pytest:
  pytest scripts/tests/test_ledger_coverage.py
"""

import importlib.util
import json
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone

try:  # the CI runs this file twice, once with a cp1252 stdio
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:  # pragma: no cover - a stdio without reconfigure
    pass

_HERE = os.path.dirname(os.path.abspath(__file__))
_TOOL = os.path.join(_HERE, "..", "ledger-coverage.py")

spec = importlib.util.spec_from_file_location("ledger_coverage", _TOOL)
lc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lc)

FAILS = []


def check(name, cond, detail=""):
    if cond:
        print("  ok   %s" % name)
    else:
        print("  FAIL %s %s" % (name, detail))
        FAILS.append(name)


def name_ts(iso):
    """An ISO instant as the capture NAME carries it (dashes, not colons)."""
    return iso.replace(":", "-").replace(".", "-")


def write_req(cap_dir, pid, n, iso, instance, src="direct"):
    """A `req-*.json` capture: the envelope, then the body."""
    name = "req-%d-%d-%s-%s.json" % (pid, n, name_ts(iso), src)
    head = {"device_id8": "deadbeef", "entrypoint": "cli", "hops": None,
            "instanceId": instance, "lane": "myia-po-2027",
            "machine": "myia-po-2027", "model": "claude-sonnet", "pid": pid,
            "src": src, "ts": iso, "workload": "interactive"}
    path = os.path.join(cap_dir, name)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(head)[:-1] + ',"body":{"messages":[]}}')
    return name


def write_req_no_instance(cap_dir, pid, n, iso, src="direct"):
    """A `req-*.json` capture whose envelope carries no life."""
    name = "req-%d-%d-%s-%s.json" % (pid, n, name_ts(iso), src)
    head = {"device_id8": "deadbeef", "entrypoint": "cli", "hops": None,
            "lane": "myia-po-2027", "machine": "myia-po-2027",
            "model": "claude-sonnet", "pid": pid, "src": src, "ts": iso,
            "workload": "interactive"}
    path = os.path.join(cap_dir, name)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(head)[:-1] + ',"body":{"messages":[]}}')
    return name


def write_resp(cap_dir, pid, n, iso, instance, closed=True,
               stop_reason="tool_use", label="anthropic", model="claude-sonnet"):
    """A `resp-*.sse` capture: the header lines, then nothing (the tool reads
    the header only)."""
    name = "resp-%d-r%d-%s-%s-%s.sse" % (pid, n, name_ts(iso), label, model)
    extra = {"closed": closed, "stop_reason": stop_reason,
             "sawMessageStop": True, "path": "normal"}
    lines = ["# claudish response capture",
             "# parser=%s model=%s reqN=%d pid=%d" % (label, model, n, pid),
             "# instance=%s" % instance,
             "# elapsed_ms=100 events~=1",
             "# notes=",
             "# extra=%s" % json.dumps(extra)]
    path = os.path.join(cap_dir, name)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    return name


def write_ledger(ledger_dir, day, lines):
    """One `usage-YYYY-MM-DD.ndjson` of the ledger."""
    path = os.path.join(ledger_dir, "usage-%s.ndjson" % day)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        for line in lines:
            f.write(json.dumps(line) + "\n")
    return path


def ledger_line(instance, req_n, ts_req, status="ok", final=True, attempt=0):
    """One `usage-ledger/1` line, the keys the reader joins on."""
    return {"v": 1, "ts": ts_req, "ts_req": ts_req, "instance": instance,
            "req_n": req_n, "attempt": attempt, "final": final,
            "status": status, "relay": "autonomous", "machine": "myia-po-2027",
            "model_req": "claude-sonnet", "model_served": "claude-sonnet",
            "in": 10, "out": 5, "cache_read": 0, "cache_create": 0}


def build(tmp):
    """A corpus with one instance, one life of captures, and one ledger line."""
    cap = os.path.join(tmp, "captures")
    led = os.path.join(tmp, "captures", "usage-ledger")
    os.makedirs(cap)
    os.makedirs(led)
    return cap, led


def pin_missing_closed_response():
    """P1: the #2052 symptom -- a closed response, no line."""
    inst = "aaaaaaaa-1111-4111-8111-111111111111"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 100, "2026-12-28T08:00:00.000Z", inst)
        write_resp(cap, 1, 100, "2026-12-28T08:00:05.000Z", inst, closed=True)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 99, "2026-12-28T07:59:00.000Z")])
        rep = lc.measure(cap, led)
        check("P1 a closed response with no line is a lost line",
              rep["missing"] == 1
              and rep["missing_by_reason"]["lost_closed_response"] == 1,
              json.dumps(rep["missing_by_reason"]))
        check("P1 the verdict says the criterion is not met",
              rep["verdict"] == "criterion NOT met", rep["verdict"])


def pin_no_response():
    """P2: no response of that life -- no line was owed."""
    inst = "bbbbbbbb-2222-4222-8222-222222222222"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 200, "2026-12-28T08:10:00.000Z", inst)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 199, "2026-12-28T08:09:00.000Z")])
        rep = lc.measure(cap, led)
        check("P2 a capture with no response is no_response",
              rep["missing"] == 1 and rep["missing_by_reason"]["no_response"] == 1,
              json.dumps(rep["missing_by_reason"]))


def pin_capture_with_line():
    """P3: a capture that has its line is not missing."""
    inst = "cccccccc-3333-4333-8333-333333333333"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 300, "2026-12-28T08:20:00.000Z", inst)
        write_resp(cap, 1, 300, "2026-12-28T08:20:05.000Z", inst)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 300, "2026-12-28T08:20:00.000Z")])
        rep = lc.measure(cap, led)
        check("P3 a capture with a line is not missing",
              rep["missing"] == 0 and rep["captures"]["with_line"] == 1,
              "missing=%d with_line=%d" % (rep["missing"], rep["captures"]["with_line"]))
        check("P3 the line carries its final flag",
              rep["captures"]["with_final_line"] == 1,
              str(rep["captures"]["with_final_line"]))


def pin_before_the_ledger():
    """P4: before the ledger's first line, a missing line is not a symptom."""
    inst = "dddddddd-4444-4444-8444-444444444444"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 400, "2026-12-28T06:00:00.000Z", inst)
        write_resp(cap, 1, 400, "2026-12-28T06:00:05.000Z", inst)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 401, "2026-12-28T07:00:00.000Z")])
        rep = lc.measure(cap, led)
        check("P4 a capture older than the ledger's first line is not missing",
              rep["missing"] == 0, "missing=%d" % rep["missing"])
        check("P4 it is counted apart, as outside the ledger's coverage",
              rep["captures"]["outside_ledger"] == 1,
              str(rep["captures"]["outside_ledger"]))


def pin_instance_rule():
    """P5: a response of another life is not this capture's response."""
    inst = "eeeeeeee-5555-4555-8555-555555555555"
    other = "ffffffff-6666-4666-8666-666666666666"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 500, "2026-12-28T08:30:00.000Z", inst)
        write_resp(cap, 1, 500, "2026-12-28T08:30:05.000Z", other)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 499, "2026-12-28T08:29:00.000Z")])
        rep = lc.measure(cap, led)
        check("P5 a response of another life does not close the gap",
              rep["missing"] == 1 and rep["missing_by_reason"]["no_response"] == 1,
              json.dumps(rep["missing_by_reason"]))


def pin_two_lives_one_counter():
    """P6: two lives share one counter; each capture pairs with its own."""
    a = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    b = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 600, "2026-12-28T08:40:00.000Z", a)
        write_req(cap, 1, 600, "2026-12-28T08:40:30.000Z", b)
        write_resp(cap, 1, 600, "2026-12-28T08:40:05.000Z", a)
        write_resp(cap, 1, 600, "2026-12-28T08:40:35.000Z", b)
        write_ledger(led, "2026-12-28",
                     [ledger_line(a, 600, "2026-12-28T08:40:00.000Z")])
        rep = lc.measure(cap, led)
        check("P6 the instance, not the counter, decides the pair",
              rep["missing"] == 1
              and rep["missing_by_reason"]["lost_closed_response"] == 1,
              json.dumps(rep["missing_by_reason"]))
        check("P6 the line joined its own capture",
              rep["captures"]["with_line"] == 1,
              str(rep["captures"]["with_line"]))


def pin_in_flight():
    """P7: a capture younger than the grace may still get its line."""
    inst = "33333333-cccc-4ccc-8ccc-cccccccccccc"
    now = datetime.now(timezone.utc)
    fresh = (now - timedelta(seconds=30)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    earlier = (now - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 700, fresh, inst)
        write_ledger(led, now.strftime("%Y-%m-%d"),
                     [ledger_line(inst, 699, earlier)])
        rep = lc.measure(cap, led, grace_s=900)
        check("P7 a fresh capture is in flight, not missing",
              rep["missing"] == 0 and rep["in_flight"] == 1,
              "missing=%d in_flight=%d" % (rep["missing"], rep["in_flight"]))


def pin_accounting():
    """P8: the counts sum back."""
    inst = "44444444-dddd-4ddd-8ddd-dddddddddddd"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 800, "2026-12-28T08:50:00.000Z", inst)
        write_resp(cap, 1, 800, "2026-12-28T08:50:05.000Z", inst)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 800, "2026-12-28T08:50:00.000Z")])
        rep = lc.measure(cap, led)
        check("P8 the counts sum back", rep["accounting_ok"] is True,
              "captures=%d with_line=%d missing=%d in_flight=%d unjoinable=%d"
              % (rep["captures"]["in_window"], rep["captures"]["with_line"],
                 rep["missing"], rep["in_flight"], rep["captures"]["unjoinable"]))


def pin_line_without_capture():
    """P9: a line whose capture is gone, with an expected status."""
    inst = "55555555-eeee-4eee-8eee-eeeeeeeeeeee"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 900, "2026-12-28T09:00:00.000Z", inst)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 900, "2026-12-28T09:00:00.000Z"),
                      ledger_line(inst, 901, "2026-12-28T09:00:10.000Z",
                                  status="upstream_error", final=True)])
        rep = lc.measure(cap, led)
        check("P9 a line with no capture is counted apart",
              rep["ledger"]["lines_without_capture"] == 1
              and rep["ledger"]["lines_expected_without_capture"] == 1,
              json.dumps(rep["ledger"]))
        check("P9 it is not a missing capture", rep["missing"] == 0,
              "missing=%d" % rep["missing"])


def pin_unjoinable():
    """P10: a capture with no life cannot be joined -- a blind spot."""
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req_no_instance(cap, 1, 1000, "2026-12-28T09:10:00.000Z")
        write_ledger(led, "2026-12-28",
                     [ledger_line("66666666-ffff-4fff-8fff-ffffffffffff", 999,
                                  "2026-12-28T09:09:00.000Z")])
        rep = lc.measure(cap, led)
        check("P10 a capture with no instance is unjoinable, not missing",
              rep["missing"] == 0 and rep["captures"]["unjoinable"] == 1,
              "missing=%d unjoinable=%d" % (rep["missing"],
                                            rep["captures"]["unjoinable"]))
        check("P10 it is a blind spot", rep["blind_total"] >= 1,
              "blind=%d" % rep["blind_total"])


def pin_cli():
    """P11: the exit code and the JSON document carry the same figure."""
    inst = "77777777-1111-4111-8111-111111111111"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 1100, "2026-12-28T09:20:00.000Z", inst)
        write_resp(cap, 1, 1100, "2026-12-28T09:20:05.000Z", inst)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 1099, "2026-12-28T09:19:00.000Z")])
        out = os.path.join(tmp, "reading.json")
        rc = lc.main(["--capture-dir", cap, "--ledger-dir", led, "--json", out])
        with open(out, encoding="utf-8") as f:
            doc = json.load(f)
        check("P11 the exit code is 3 when a capture misses its line", rc == 3,
              "rc=%r" % rc)
        check("P11 the JSON carries the same figure",
              doc["missing"] == 1 and doc["schema"] == "ledger-coverage/1",
              json.dumps({"missing": doc["missing"], "schema": doc["schema"]}))
        # the same corpus with the line written: rc 0
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 1099, "2026-12-28T09:19:00.000Z"),
                      ledger_line(inst, 1100, "2026-12-28T09:20:00.000Z")])
        rc = lc.main(["--capture-dir", cap, "--ledger-dir", led])
        check("P11 the exit code is 0 when every capture has its line", rc == 0,
              "rc=%r" % rc)


def read_doc(path):
    """The JSON reading the CLI wrote."""
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def run_cli(cap, led, *extra):
    """(exit code, JSON reading) of one CLI call."""
    out = os.path.join(os.path.dirname(cap), "reading.json")
    rc = lc.main(["--capture-dir", cap, "--ledger-dir", led, "--json", out]
                 + list(extra))
    return rc, read_doc(out)


def pin_ledger_empty():
    """P12: an empty ledger over captures is not an all-clear."""
    inst = "88888888-2222-4222-8222-222222222222"
    with tempfile.TemporaryDirectory() as tmp:
        cap, led = build(tmp)
        write_req(cap, 1, 1200, "2026-12-28T09:30:00.000Z", inst)
        write_resp(cap, 1, 1200, "2026-12-28T09:30:05.000Z", inst)
        rc, doc = run_cli(cap, led)
        check("P12 an empty ledger over captures exits 2, never 0", rc == 2,
              "rc=%r" % rc)
        check("P12 the verdict says not measured, the ledger is empty",
              doc["verdict"] == "not measured (the ledger is empty)",
              doc["verdict"])
        check("P12 the blind spot is named ledger_empty",
              doc["blind_spots"].get("ledger_empty") == 1
              and doc["ledger"]["lines_read"] == 0,
              json.dumps(doc["blind_spots"]))
        # WITH --since: the window asked for is judged, and there every
        # capture IS missing its line.
        rc, doc = run_cli(cap, led, "--since", "2026-12-28T00:00:00Z")
        check("P12 with --since over an empty ledger every capture is missing: exit 3",
              rc == 3 and doc["missing"] == 1, "rc=%r missing=%d"
              % (rc, doc["missing"]))
        check("P12 its verdict names the missing line",
              doc["verdict"] == "criterion NOT met", doc["verdict"])


def pin_no_capture_to_judge():
    """P13: a window with no capture to judge is not an all-clear."""
    inst = "99999999-3333-4333-8333-333333333333"
    with tempfile.TemporaryDirectory() as tmp:
        # (a) a non-empty ledger, a corpus with NO request capture
        cap, led = build(tmp)
        write_ledger(led, "2026-12-28",
                     [ledger_line(inst, 1300, "2026-12-28T09:40:00.000Z")])
        rc, doc = run_cli(cap, led)
        check("P13a a window with no capture exits 2, never 0", rc == 2,
              "rc=%r" % rc)
        check("P13a the verdict says not measured, no capture to judge",
              doc["verdict"] == "not measured (no capture to judge)",
              doc["verdict"])
        # the new keys are read with .get(): absent on an older tool, that is
        # a FAIL, never a traceback that would hide the pins after it
        check("P13a the JSON carries the flag and the zero",
              doc.get("no_capture_to_judge") is True
              and doc["captures"].get("judgeable") == 0,
              json.dumps(doc["captures"]))
    with tempfile.TemporaryDirectory() as tmp:
        # (b) the only capture of the window is still in flight
        now = datetime.now(timezone.utc)
        fresh = (now - timedelta(seconds=30)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        cap, led = build(tmp)
        write_req(cap, 1, 1400, fresh, inst)
        write_ledger(led, now.strftime("%Y-%m-%d"),
                     [ledger_line(inst, 1399, fresh)])
        rc, doc = run_cli(cap, led)
        check("P13b a window whose only capture is in flight exits 2, never 0",
              rc == 2 and doc["in_flight"] == 1, "rc=%r in_flight=%d"
              % (rc, doc["in_flight"]))
        check("P13b the verdict says not measured, no capture to judge",
              doc["verdict"] == "not measured (no capture to judge)",
              doc["verdict"])


def main():
    pin_missing_closed_response()
    pin_no_response()
    pin_capture_with_line()
    pin_before_the_ledger()
    pin_instance_rule()
    pin_two_lives_one_counter()
    pin_in_flight()
    pin_accounting()
    pin_line_without_capture()
    pin_unjoinable()
    pin_cli()
    pin_ledger_empty()
    pin_no_capture_to_judge()
    if FAILS:
        print("FAILED: %d pin(s): %s" % (len(FAILS), ", ".join(FAILS)))
        return 1
    print("ALL PINS GREEN")
    return 0


if __name__ == "__main__":
    sys.exit(main())
