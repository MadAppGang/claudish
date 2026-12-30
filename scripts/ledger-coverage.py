#!/usr/bin/env python3
"""ledger-coverage.py -- the #2052 reading: the request captures with NO ledger line.

WHY THIS EXISTS

#2052 fixed the ledger's relay plane: the plane is stamped at ADMISSION and
never read at the write. Its third acceptance criterion is a MEASUREMENT on a
real seat: "request captures without a ledger line = 0, or each one named with
its reason". No instrument read that direction. The corpus has a reader for
the ledger (`live-consumption.py`) and one for the captures
(`usage-backfill-captures.py`), and the backfill reads the OTHER direction (a
capture without a line is what a backfill CREATES). This tool reads the
direction the criterion names: a CAPTURE without a LINE.

THE JOIN

The key is the one #1697 documents: the request number keyed to the request
object at ingestion, in the life that wrote it. A capture carries its life in
the envelope (`instanceId`) and its number in its NAME; a ledger line carries
both (`instance`, `req_n`). The pair is `(instance, req_n)` -- the number
alone names nothing (it restarts at every process life, and `pid` is 1 in
every container life).

THE WINDOW

The ledger speaks only from its FIRST line: before it, a missing line is not a
symptom, it is a ledger that did not exist yet. Those captures are counted
apart (`outside_ledger`), never in the verdict.

AN EMPTY READING IS NOT AN ALL-CLEAR

Nothing to complain about and nothing to read are not the same thing. An empty
reading says `not measured` and exits 2; it never says the criterion is met:

  ledger_empty         the ledger holds NO line while request captures are
                       named in the corpus. The tool cannot tell an unwritten
                       ledger from a covered one. WITHOUT `--since` the window
                       is empty (it starts at the ledger's first line), so this
                       is the verdict. WITH `--since` the window is the one
                       asked for: there, every capture in it IS missing its
                       line, and the verdict is `criterion NOT met` (exit 3).
  no_capture_to_judge  the window holds no capture to judge (`in window` -
                       `in flight` = 0): nothing was read, so nothing is met.

THE REASONS (a missing capture is NAMED, never just counted)

  lost_closed_response  the response of that life exists and CLOSED
                        (`extra.closed`): the attempt finished, so a line was
                        owed. THIS IS THE #2052 SYMPTOM.
  no_response           no response of that life: the attempt never reached a
                        stream parser, so no line was owed (#1697 section 9).
  response_not_closed   the response exists but did not close: the stream was
                        abandoned (the client left, the process died).
  unknown               the response's `extra` cannot be read: the reason is
                        NOT guessed.
  in_flight             the capture is younger than `--grace`: its line may
                        still be written. Counted apart, never in the verdict.

WHAT IT CANNOT SEE

  * a NOMINAL relay forward writes no local request capture: the hub holds it;
  * a request refused BEFORE ingestion writes neither a capture nor a line
    (a lane-budget refusal, a malformed-body 400);
  * the reverse count (a line without a capture) is only meaningful where the
    captures of the same period are still present: the compaction task purges
    the loose captures after 30 days and never purges the ledger, so a line
    older than the corpus is counted as `purged`, not as a hole;
  * a capture whose envelope cannot be read cannot be joined: it is counted as
    `unjoinable`, never as a missing line.

USAGE

  python -I scripts/ledger-coverage.py --capture-dir D:/claudish-captures
  python -I scripts/ledger-coverage.py --capture-dir /captures --json out.json

Exit codes: 0 = criterion met (at least one capture was judged, and no capture
is without a line), 3 = at least one capture without a line, 2 = NOT MEASURED
(a blind spot, an empty ledger, or no capture to judge in the window), 1 = a
bad argument or an unreadable input. An empty reading is 2, never 0.
"""

import argparse
import importlib.util
import json
import os
import sys
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone

SCHEMA = "ledger-coverage/1"
HEAD_BYTES = 65536            # the envelope is written BEFORE the body: 64 KiB carries it
DEFAULT_GRACE_S = 900         # a capture younger than this may still get its line
JOIN_TOLERANCE_S = 2          # a capture name's ts and the ledger's ts_req agree to the second
RESP_TOLERANCE_MS = 1000      # a response's ts may precede the request's by a rounding
MAX_CANDIDATES = 64           # per counter: past this the overflow is a blind spot, not a scan

REASONS = ("lost_closed_response", "no_response", "response_not_closed", "unknown")


def _load_sibling(filename, modname):
    """A sibling instrument loaded by path (its name carries a dash)."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), filename)
    spec = importlib.util.spec_from_file_location(modname, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# The rules live in the instruments that own them: the capture NAME grammar
# and the capture readers in the backfill, the ledger line reader in the live
# consumption reader. Nothing here re-derives a rule those files carry.
_BACKFILL = _load_sibling("usage-backfill-captures.py", "usage_backfill_captures")
_LIVE = _load_sibling("live-consumption.py", "live_consumption")


def parse_iso(value, label):
    """An ISO-8601 instant as an aware UTC datetime, or None."""
    if value is None:
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        d = datetime.fromisoformat(text)
    except ValueError:
        raise SystemExit("--%s is not an ISO-8601 instant: %r" % (label, value))
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return d.astimezone(timezone.utc)


def ms(dt):
    """An aware UTC datetime as epoch milliseconds."""
    return int(dt.timestamp() * 1000)


def read_ledger(ledger_dir):
    """(rows, counts): every ledger line of the directory.

    `rows` holds `(time, line)` as the live reader parses them (`ts_req`, the
    ingestion instant, or `ts` when it is absent)."""
    rows = []
    counts = Counter()
    files = _LIVE.ledger_files(ledger_dir, date.min, date.max)
    counts["files"] = len(files)
    for path in files:
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                for raw in f:
                    if not raw.strip():
                        continue
                    counts["lines_read"] += 1
                    parsed = _LIVE.parse_ledger_line(raw)
                    if parsed is None:
                        counts["malformed"] += 1
                        continue
                    rows.append(parsed)
        except OSError:
            counts["file_unreadable"] += 1
    return rows, counts


def index_captures(capture_dir):
    """(requests, responses, counts): the capture NAMES, indexed.

    NAMES ONLY: nothing is opened and nothing is stat'ed. A corpus is
    millions of files; a body is read later, and only for the captures the
    verdict needs."""
    requests = defaultdict(list)   # n -> [(ts_ms, name)]
    responses = defaultdict(list)  # n -> [(ts_ms, name)]
    counts = Counter()
    try:
        names = os.listdir(capture_dir)
    except OSError:
        counts["dir_unreadable"] += 1
        return requests, responses, counts
    for name in names:
        if name.startswith("req-"):
            kind = "req"
        elif name.startswith("resp-"):
            kind = "resp"
        else:
            continue
        parsed = _BACKFILL.parse_name(name)
        if parsed is None:
            counts["name_unparsed"] += 1
            continue
        if kind == "req":
            requests[parsed["n"]].append((parsed["ts_ms"], name))
        else:
            responses[parsed["n"]].append((parsed["ts_ms"], name))
    for lst in requests.values():
        lst.sort()
    for lst in responses.values():
        lst.sort()
    counts["requests_named"] = sum(len(v) for v in requests.values())
    counts["responses_named"] = sum(len(v) for v in responses.values())
    return requests, responses, counts


def read_request_head(path):
    """(head, verdict): the envelope's own fields, read from a bounded prefix.

    The body may be hundreds of KiB; the envelope is written BEFORE it, so a
    64 KiB prefix carries it whole. The head is parsed by the backfill's own
    reader (`request_head`): the rule lives there, not here."""
    try:
        with open(path, "rb") as f:
            raw = f.read(HEAD_BYTES)
    except OSError:
        return None, "unreadable"
    cut = raw.find(b',"body":')
    if cut < 0:
        try:
            with open(path, "rb") as f:
                raw = f.read()
        except OSError:
            return None, "unreadable"
        cut = raw.find(b',"body":')
        if cut < 0:
            return None, "no_envelope"
    head, unparsable = _BACKFILL.request_head(raw[:cut] + b',"body":')
    if unparsable or not head:
        return None, "head_unparsable"
    return head, "ok"


def instance_of(head):
    """The capture's own life, or None: the rule is the backfill's `_ident`."""
    value = head.get("instanceId")
    return _BACKFILL._ident(value) if value else None


def response_facts(path):
    """A response's header facts: its life and its terminal `extra`."""
    try:
        facts = _BACKFILL.read_response(path)
    except OSError:
        return None
    if not facts.get("ok"):
        return None
    return facts


def classify(pairs, others):
    """(reason, detail): why a capture has no line.

    `pairs` holds the responses of THAT life, oldest first; `others` the
    responses of the same counter that belong to another life (the crossed
    pair the instance rule rejects)."""
    if not pairs:
        if others:
            return ("no_response",
                    "the response of that counter belongs to another life (%s): "
                    "this one never got one" % others[-1].get("instance"))
        return ("no_response",
                "no response of that life: the attempt never reached a parser")
    extra = pairs[-1].get("extra")
    if not isinstance(extra, dict):
        return ("unknown", "the response's extra cannot be read")
    if extra.get("closed"):
        return ("lost_closed_response",
                "the response closed (stop_reason=%s): the attempt finished, "
                "a line was owed" % extra.get("stop_reason"))
    return ("response_not_closed",
            "the response did not close (stop_reason=%s): the stream was "
            "abandoned" % extra.get("stop_reason"))


def measure(capture_dir, ledger_dir, since=None, until=None, grace_s=DEFAULT_GRACE_S,
            samples=10):
    """The reading. Pure over its inputs, so a pin can reach it."""
    now = datetime.now(timezone.utc)
    until_dt = until or now

    rows, ledger_counts = read_ledger(ledger_dir)
    # The coverage starts at the OLDEST line, not at the first one of the
    # file: the ledger's files are written in arrival order, and a line whose
    # `ts_req` precedes its predecessor's would otherwise fall out of the
    # window with the capture that names it.
    ledger_first = min((t for t, _ in rows), default=None)
    requests, responses, capture_counts = index_captures(capture_dir)

    since_dt = since or ledger_first
    clamped = False
    if since_dt is None:
        since_dt = until_dt
    elif ledger_first is not None and since_dt < ledger_first:
        # The ledger speaks only from its first line: before it, a missing
        # line is not a symptom.
        since_dt = ledger_first
        clamped = True
    since_ms = ms(since_dt)
    until_ms = ms(until_dt)

    # the ledger, indexed by the documented join key
    by_key = defaultdict(list)
    orphan_lines = 0
    in_window_lines = 0
    for t, line in rows:
        instance = line.get("instance")
        req_n = line.get("req_n")
        if not instance or req_n is None:
            orphan_lines += 1
            continue
        by_key[(instance, req_n)].append(line)
        if since_ms <= ms(t) < until_ms:
            in_window_lines += 1

    counts = Counter()
    counts["captures_in_window"] = 0
    counts["captures_outside_ledger"] = 0
    counts["with_line"] = 0
    counts["with_final_line"] = 0
    counts["lines_only_no_final"] = 0
    counts["unjoinable"] = 0
    for reason in REASONS:
        counts[reason] = 0
    counts["in_flight"] = 0
    missing_samples = []
    corpus_first_ms = None

    for n, entries in requests.items():
        for ts_ms, name in entries:
            if corpus_first_ms is None or ts_ms < corpus_first_ms:
                corpus_first_ms = ts_ms
            if ts_ms < since_ms or ts_ms >= until_ms:
                if ledger_first is None or ts_ms < ms(ledger_first):
                    counts["captures_outside_ledger"] += 1
                continue
            counts["captures_in_window"] += 1
            path = os.path.join(capture_dir, name)
            head, verdict = read_request_head(path)
            if head is None:
                counts["unjoinable"] += 1
                counts["capture_" + verdict] += 1
                continue
            instance = instance_of(head)
            if not instance:
                counts["unjoinable"] += 1
                counts["capture_without_instance"] += 1
                continue
            lines = by_key.get((instance, n))
            if lines:
                counts["with_line"] += 1
                if any(l.get("final") for l in lines):
                    counts["with_final_line"] += 1
                else:
                    counts["lines_only_no_final"] += 1
                continue
            # no line for this (instance, req_n): the capture is missing one
            if until_dt - datetime.fromtimestamp(ts_ms / 1000.0, timezone.utc) \
                    <= timedelta(seconds=grace_s):
                counts["in_flight"] += 1
                continue
            pairs = []
            others = []
            cands = [(ts, cname) for (ts, cname) in responses.get(n, [])
                     if ts >= ts_ms - RESP_TOLERANCE_MS]
            if len(cands) > MAX_CANDIDATES:
                counts["candidates_overflow"] += 1
                cands = cands[-MAX_CANDIDATES:]
            for _ts, cname in cands:
                facts = response_facts(os.path.join(capture_dir, cname))
                if facts is None:
                    counts["response_unreadable"] += 1
                    continue
                if facts.get("instance") == instance:
                    pairs.append(facts)
                else:
                    others.append(facts)
            reason, detail = classify(pairs, others)
            counts[reason] += 1
            if len(missing_samples) < samples:
                missing_samples.append({
                    "capture": name, "ts": _BACKFILL.iso_ms(ts_ms),
                    "instance": instance, "req_n": n,
                    "reason": reason, "detail": detail,
                })

    missing_total = sum(counts[r] for r in REASONS)

    # the reverse direction: a line whose capture is not there. Meaningful
    # only where the captures of the same period are still present (the
    # compaction task purges the loose captures, never the ledger).
    lines_without_capture = 0
    lines_expected_without_capture = 0
    lines_purged = 0
    covered = set()
    for t, line in rows:
        instance = line.get("instance")
        req_n = line.get("req_n")
        if not instance or req_n is None:
            continue
        if not (since_ms <= ms(t) < until_ms):
            continue
        key = (instance, req_n)
        if key in covered:
            continue
        found = False
        for ts_c, cname in requests.get(req_n, []):
            if abs(ts_c / 1000.0 - t.timestamp()) <= JOIN_TOLERANCE_S:
                covered.add(key)
                found = True
                break
        if found:
            continue
        if corpus_first_ms is not None and ms(t) < corpus_first_ms:
            lines_purged += 1
        else:
            lines_without_capture += 1
            if line.get("status") in _LIVE.NO_CAPTURE_STATUSES:
                lines_expected_without_capture += 1

    # A blind spot is anything the verdict could not read: a capture it could
    # not join, a response it could not open, a line it could not parse.
    blind = Counter()
    for verdict in ("unreadable", "head_unparsable", "no_envelope",
                    "without_instance"):
        blind["capture_" + verdict] = counts.get("capture_" + verdict, 0)
    blind["response_unreadable"] = counts.get("response_unreadable", 0)
    blind["candidates_overflow"] = counts.get("candidates_overflow", 0)
    blind["name_unparsed"] = capture_counts.get("name_unparsed", 0)
    blind["ledger_malformed"] = ledger_counts.get("malformed", 0)
    blind["ledger_file_unreadable"] = ledger_counts.get("file_unreadable", 0)
    blind["capture_dir_unreadable"] = capture_counts.get("dir_unreadable", 0)

    # An EMPTY reading is NOT an all-clear. Two cases, each named, because
    # "nothing to complain about" and "nothing to read" are not the same
    # thing:
    #   ledger_empty         the ledger holds NO line while the corpus holds
    #                        request captures: the tool cannot tell an
    #                        unwritten ledger from a covered one.
    #   no_capture_to_judge  the window holds nothing to judge (every capture
    #                        is still in flight): there is no capture to read.
    ledger_empty = (ledger_first is None
                    and capture_counts.get("requests_named", 0) > 0)
    judgeable = counts["captures_in_window"] - counts["in_flight"]
    no_capture_to_judge = (judgeable == 0)
    blind["ledger_empty"] = 1 if ledger_empty else 0
    blind_total = sum(blind.values())

    accounted = (counts["with_line"] + missing_total + counts["in_flight"]
                 + counts["unjoinable"])
    accounting_ok = accounted == counts["captures_in_window"]

    if missing_total > 0:
        # A named missing line outranks every empty reading: with --since
        # given over an empty ledger, every capture IS missing its line.
        verdict = "criterion NOT met"
    elif ledger_empty:
        verdict = "not measured (the ledger is empty)"
    elif no_capture_to_judge:
        verdict = "not measured (no capture to judge)"
    elif blind_total > 0:
        verdict = "not measured (a blind spot)"
    else:
        verdict = "criterion met"

    return {
        "v": 1, "schema": SCHEMA,
        "capture_dir": capture_dir, "ledger_dir": ledger_dir,
        "window": {
            "since": _BACKFILL.iso_ms(since_ms),
            "until": _BACKFILL.iso_ms(until_ms),
            "ledger_first": _BACKFILL.iso_ms(ms(ledger_first)) if ledger_first else None,
            "clamped_to_ledger_first": clamped,
            "grace_s": grace_s,
        },
        "captures": {
            "in_window": counts["captures_in_window"],
            "judgeable": judgeable,
            "outside_ledger": counts["captures_outside_ledger"],
            "named": capture_counts.get("requests_named", 0),
            "with_line": counts["with_line"],
            "with_final_line": counts["with_final_line"],
            "lines_but_no_final": counts["lines_only_no_final"],
            "unjoinable": counts["unjoinable"],
        },
        "ledger": {
            "files": ledger_counts.get("files", 0),
            "lines_read": ledger_counts.get("lines_read", 0),
            "lines_in_window": in_window_lines,
            "orphan_lines": orphan_lines,
            "lines_without_capture": lines_without_capture,
            "lines_expected_without_capture": lines_expected_without_capture,
            "lines_purged": lines_purged,
        },
        "missing": missing_total,
        "missing_by_reason": {r: counts[r] for r in REASONS},
        "in_flight": counts["in_flight"],
        "ledger_empty": ledger_empty,
        "no_capture_to_judge": no_capture_to_judge,
        "missing_samples": missing_samples,
        "blind_spots": dict(blind),
        "blind_total": blind_total,
        "accounting_ok": accounting_ok,
        "verdict": verdict,
    }


def print_report(rep):
    err = sys.stderr
    w = rep["window"]
    c = rep["captures"]
    l = rep["ledger"]
    err.write("ledger-coverage -- capture dir %s, ledger %s\n"
              % (rep["capture_dir"], rep["ledger_dir"]))
    err.write("  window: %s -> %s (exclusive), grace %ds\n"
              % (w["since"], w["until"], w["grace_s"]))
    err.write("  ledger's first line: %s%s\n"
              % (w["ledger_first"] or "(none)",
                 " (window clamped to it)" if w["clamped_to_ledger_first"] else ""))
    err.write("  request captures: %d named, %d in window, %d before the ledger's "
              "first line\n" % (c["named"], c["in_window"], c["outside_ledger"]))
    err.write("  ledger lines: %d read in %d file(s), %d in window, %d orphan\n"
              % (l["lines_read"], l["files"], l["lines_in_window"], l["orphan_lines"]))
    err.write("  >>> captures WITHOUT a ledger line: %d\n" % rep["missing"])
    for reason in REASONS:
        err.write("      %-22s %d\n" % (reason, rep["missing_by_reason"][reason]))
    err.write("      %-22s %d (not counted)\n" % ("in_flight", rep["in_flight"]))
    err.write("  captures with a line: %d (with a final line: %d, lines but no "
              "final line: %d)\n" % (c["with_line"], c["with_final_line"],
                                     c["lines_but_no_final"]))
    err.write("  ledger lines without a capture: %d (of which expected "
              "upstream_error/refused_local: %d, purged with the captures: %d)\n"
              % (l["lines_without_capture"], l["lines_expected_without_capture"],
                 l["lines_purged"]))
    if rep["blind_total"]:
        err.write("  blind spots: %s\n" % ", ".join(
            "%s %d" % kv for kv in sorted(rep["blind_spots"].items()) if kv[1]))
    err.write("  accounting: %s\n" % ("sums back" if rep["accounting_ok"]
                                      else "DOES NOT SUM BACK"))
    for s in rep["missing_samples"]:
        err.write("    %s %s %s -- %s: %s\n"
                  % (s["capture"], s["ts"], s["reason"], s["req_n"], s["detail"]))
    if rep["ledger_empty"]:
        err.write("  BLIND SPOT ledger_empty: the ledger holds NO line while %d "
                  "request capture(s) are named\n" % c["named"])
    if rep["no_capture_to_judge"]:
        err.write("  NOT MEASURED: no capture to judge in the window\n")
    err.write("  VERDICT: %s\n" % rep["verdict"])


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="count the request captures that have NO usage-ledger line (#2052)")
    ap.add_argument("--capture-dir", required=True,
                    help="the capture directory (the one holding req-*.json)")
    ap.add_argument("--ledger-dir",
                    help="the usage-ledger directory (default: <capture-dir>/usage-ledger)")
    ap.add_argument("--since", help="ISO-8601 start (default: the ledger's first line)")
    ap.add_argument("--until", help="ISO-8601 end, exclusive (default: now)")
    ap.add_argument("--grace", type=int, default=DEFAULT_GRACE_S,
                    help="a capture younger than this may still get its line (default: %d)"
                         % DEFAULT_GRACE_S)
    ap.add_argument("--samples", type=int, default=10,
                    help="how many missing captures to detail (default: 10)")
    ap.add_argument("--json", dest="json_path",
                    help="write the JSON reading here ('-' for stdout)")
    args = ap.parse_args(argv)

    capture_dir = os.path.abspath(args.capture_dir)
    ledger_dir = os.path.abspath(args.ledger_dir or
                                 os.path.join(capture_dir, "usage-ledger"))
    if not os.path.isdir(capture_dir):
        sys.stderr.write("ERROR: no capture directory at %s\n" % capture_dir)
        return 1
    if not os.path.isdir(ledger_dir):
        sys.stderr.write("ERROR: no usage-ledger directory at %s\n" % ledger_dir)
        return 1

    rep = measure(capture_dir, ledger_dir,
                  since=parse_iso(args.since, "since"),
                  until=parse_iso(args.until, "until"),
                  grace_s=args.grace, samples=args.samples)
    print_report(rep)
    if args.json_path:
        text = json.dumps(rep, ensure_ascii=True, indent=1) + "\n"
        if args.json_path == "-":
            sys.stdout.write(text)
        else:
            with open(args.json_path, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
    if not rep["accounting_ok"]:
        return 2
    if rep["missing"] > 0:
        return 3
    # an empty reading is exit 2, never 0: "nothing to judge" is not "met"
    if rep["ledger_empty"] or rep["no_capture_to_judge"] or rep["blind_total"] > 0:
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
