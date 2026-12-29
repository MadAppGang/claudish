#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""walk-hold-sim.py — replay a day of usage-ledger lines with the walk hold of #2075 on.

WHY THIS EXISTS

The one-shot overload walk (#299-B) serves "this request only": a session whose
nominal is contended is sent out again at each of its next requests, and each
way out and each way back reads the context afresh. The walk hold (#2075) keeps
a walk-served session on the step it was served on, for
`CLAUDISH_FAILOVER_WALK_HOLD_MS`, while the nominal bucket is still refusing
some session (`CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS`). Whether that pays is a
question the ledger answers after a trial. What can be answered BEFORE it is
how many sessions and requests would have been kept on their step. This tool
replays the observed day and prints two sequences side by side: the one the
ledger holds, and the one the hold would have produced.

WHAT IS REPLAYED (the "Behaviour" lines of #2075)

* the hold is written when a walk's step has SERVED — a failed walk writes none;
* it is read at the next request of the same session: the request is served by
  the held step while its expiry (fixed at the walk, never extended) has not
  passed AND the nominal bucket was refused within FRESH_MS by ANY session;
  otherwise the hold is dropped and the request follows the observed path;
* never the last rung — the day is replayed twice: with
  `CLAUDISH_FAILOVER_WALK_HOLD_LAST` unset (the default, the figure to quote)
  and set to `1`;
* a session served by a step WITHOUT a nominal attempt on its line is under an
  armed cascade: it never reads the hold and writes none - the hold waits;
* a client cancel under a hold leaves the hold untouched; any other unserved
  request (broken stream, exhausted cascade) gives up - today's path;
* a request without a session is out of the replay; its refusal still counts,
  because contention is read "by any session";
* requests are replayed in INGESTION order (`ts_req`), never in file order: a
  line is written when its attempt ends, so a long request sits below the
  returns that followed its start.

TWO KINDS OF INPUT, TWO STRENGTHS

* LIVE lines — the proxy's own `usage-ledger/1`, `role` and `step` present.
  Every rule above is read on the line. This is the reference pass: the one to
  run on the hub. The last rung is `--last-step`, or the highest rung read.
* BACKFILLED lines — `scripts/usage-backfill-captures.py`: `role`, `step` and
  `http` are null, and a refusal answered before the parser leaves no capture.
  A walk is INFERRED: a request served by a model other than the role's most
  served one, whose previous request was served by that model (a DEPARTURE).
  A stay is read as neither a walk nor a refusal. The pass is then an
  APPROXIMATION, not a bound, in both directions: it misses a re-walk (no
  refusal signal, no hold from a stay) and it reads an armed cascade's first
  pinned serve as a walk. Quote the LIVE pass; the backfilled one is a scale.
  The last rung is `--last-model`; without it no model is read as last.

The pass that ran is the first line of the output. They are never mixed.

WHAT IT DOES NOT KNOW

* the nominal's bucket is not on the line: contention is keyed by ROLE.
* a held request makes no nominal attempt, so the refusals of the replayed day
  are the observed ones minus those of the held requests; nothing else is
  re-derived — the slots a held request frees are not modelled.
* whether the step would have ACCEPTED a request it never saw (`busy`,
  `content`, `context`): the ledger holds no trace of it. When the observed
  request went to another step, the hold is dropped and the observed path is
  followed (a give-up); the true give-up rate is a trial figure.
* what a kept request would have cost at the step: the token columns are the
  observed lines' own. A request kept on its step has no line of its own.

    python -I scripts/walk-hold-sim.py --ledger /captures/usage-ledger/usage-2026-12-28.ndjson \
        --role sonnet --last-step 5 --since 2026-12-28T00:00:00Z --until 2026-12-28T20:00:00Z
    python -I scripts/walk-hold-sim.py --ledger usage-2026-12-27.ndjson --role sonnet \
        --last-model deepseek-flash --hold-ms 0 60000 120000 300000

Read-only on every input. Standard library only. A line carries no message
body, key or client address, and neither does the output: sessions are
counted, never listed. Exit 2 when the window holds no served request of the
role: an empty day is not a verdict. The rules are pinned, each against a
mutant, in `scripts/tests/test_walk_hold_sim.py` and `..._mutants.py`.
"""

import argparse
import bisect
import collections
import datetime
import json
import sys

ROLES = ("sonnet", "opus", "haiku", "fable")
DEFAULT_HOLDS = (0, 30000, 60000, 120000, 300000, 600000)
MODE_LIVE = "live"
MODE_INFER = "infer"


def role_of_model_req(model_req):
    """The role a requested id names — the four role keywords, as the proxy's
    `roleFromModelName()` reads them. None for anything else (never guessed)."""
    if not isinstance(model_req, str):
        return None
    low = model_req.lower()
    for role in ROLES:
        if role in low:
            return role
    return None


def parse_ts(value):
    """ISO 8601 (the ledger's `Z` form included) to epoch milliseconds. None
    when absent or unreadable — never a default time."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        moment = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    return int(moment.timestamp() * 1000)


def median(values):
    vals = sorted(v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool))
    if not vals:
        return None
    half = len(vals) // 2
    if len(vals) % 2:
        return vals[half]
    return (vals[half - 1] + vals[half]) / 2.0


def fmt(value):
    """An integer with a space for its grouping: ASCII, for any console."""
    if value is None:
        return "-"
    if isinstance(value, float):
        return fmt(int(value)) if value.is_integer() else "%.1f" % value
    return "{:,}".format(value).replace(",", " ")


def load(paths, role, since_ms, until_ms):
    """Every line of the role inside the window, grouped by request."""
    stats = collections.Counter()
    requests = {}
    order = 0
    for path in paths:
        try:
            handle = open(path, "r", encoding="utf-8")
        except OSError as exc:
            raise SystemExit("walk-hold-sim: cannot read %s: %s" % (path, exc))
        with handle:
            for raw in handle:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    line = json.loads(raw)
                except ValueError:
                    stats["lines_unparsable"] += 1
                    continue
                if not isinstance(line, dict) or line.get("v") != 1:
                    stats["lines_other_shape"] += 1
                    continue
                line_role = line.get("role")
                if line_role is None:
                    line_role = role_of_model_req(line.get("model_req"))
                if line_role != role:
                    continue
                stats["lines_of_role"] += 1
                t_req = parse_ts(line.get("ts_req"))
                if t_req is None:
                    t_req = parse_ts(line.get("ts"))
                if t_req is None:
                    stats["lines_without_time"] += 1
                    continue
                if since_ms is not None and t_req < since_ms:
                    stats["lines_before_window"] += 1
                    continue
                if until_ms is not None and t_req >= until_ms:
                    stats["lines_after_window"] += 1
                    continue
                stats["lines"] += 1
                req_n = line.get("req_n")
                key = (line.get("instance"), req_n) if req_n is not None else ("line", order)
                order += 1
                req = requests.get(key)
                if req is None:
                    req = requests[key] = {"key": key, "order": order, "t": t_req,
                                           "lines": [], "session": line.get("session8")}
                req["lines"].append(line)
    return list(requests.values()), stats


def classify(requests, stats, role, nominal_arg, last_step_arg, last_model_arg):
    """One verdict per request: what served it, whether the nominal was tried
    and did not serve, whether it is a walk. Live and inferred requests are
    told apart line by line: the mode of the pass is the mode of its lines."""
    served = []
    refusals_shape = collections.Counter()
    mode = MODE_INFER
    max_step_read = 0
    # Ingestion order, never file order: a line is written when its attempt
    # ends, so a long request sits BELOW the returns that followed its start.
    requests.sort(key=lambda req: (req["t"], req["order"]))
    for req in requests:
        lines = req["lines"]
        live = any(line.get("step") is not None for line in lines)
        if live:
            mode = MODE_LIVE
        final = next((line for line in lines if line.get("final") is True), None)
        refusals = []
        for line in lines:
            step = line.get("step")
            if isinstance(step, int) and not isinstance(step, bool) and step > max_step_read:
                max_step_read = step
        if live:
            for line in lines:
                # A nominal attempt (rung 0) that is not the answer the client
                # received: the walk's own reason to exist. Its `status` and
                # `http` are printed by the caller, never filtered here.
                if line.get("step") == 0 and line.get("final") is not True and line.get("status") != "ok":
                    refusals.append(parse_ts(line.get("ts")) or req["t"])
                    refusals_shape[(line.get("status"), line.get("http"))] += 1
        is_served = bool(final) and final.get("status") == "ok" and bool(final.get("model_served"))
        req.update({
            "live": live,
            "served": is_served,
            "status": final.get("status") if final else None,
            "model": final.get("model_served") if is_served else None,
            "step": final.get("step") if final else None,
            "tokens_in": final.get("in") if is_served else None,
            "refusals": sorted(refusals),
            "nominal_tried": bool(refusals),
            "on_step": False, "is_last": False, "walk": False, "pinned": False, "armed": False,
            "departure": False,
        })
        if not is_served:
            stats["requests_unserved"] += 1
            continue
        if not req["session"]:
            stats["served_without_session"] += 1
            continue
        served.append(req)

    counts = collections.Counter(req["model"] for req in served)
    nominal = nominal_arg
    if nominal is None and counts:
        on_rung_zero = collections.Counter(req["model"] for req in served if req["step"] == 0)
        nominal = (on_rung_zero or counts).most_common(1)[0][0]
    if last_step_arg is None and mode == MODE_LIVE and max_step_read >= 1:
        # On live lines the highest rung read IS the deepest one reached on the
        # day, served or not, with a session or not: a walk that never reached
        # it writes no hold there either way.
        last_step_arg = max_step_read
    served.sort(key=lambda req: (req["t"], req["order"]))

    # The previous SERVED request of the same session decides a departure —
    # in both modes: "goes from the nominal to a step" is read on the sequence.
    previous = {}
    for req in served:
        prev = previous.get(req["session"])
        req["prev"] = prev
        previous[req["session"]] = req
        on_step = (req["step"] or 0) >= 1 if req["live"] else req["model"] != nominal
        is_last = (req["step"] == last_step_arg if req["live"] and last_step_arg is not None
                   else (not req["live"]) and last_model_arg is not None and req["model"] == last_model_arg)
        from_nominal = prev is not None and prev["model"] == nominal
        if req["live"]:
            walk = on_step and req["nominal_tried"]
        else:
            # Inferred: a departure only. A first request in the window has no
            # previous one to leave, so it is not read as a walk.
            walk = on_step and from_nominal
            if walk:
                req["refusals"] = [req["t"]]
        req.update({
            "on_step": on_step,
            "is_last": is_last,
            "walk": walk,
            "pinned": on_step and not walk,
            # Armed is a LIVE verdict only: a step served with no nominal
            # attempt on the line. A backfilled stay is not read as armed.
            "armed": req["live"] and on_step and not walk,
            "departure": on_step and from_nominal,
        })
        stats["walks"] += 1 if walk else 0
        stats["pinned_serves"] += 1 if req["pinned"] else 0
        stats["armed_serves"] += 1 if req["armed"] else 0
        stats["walks_on_last_rung"] += 1 if walk and is_last else 0
    return served, nominal, mode, refusals_shape, last_step_arg


def _contended(refusal_times, now, fresh_ms):
    """True when a nominal refusal was noted at or before `now`, within
    `fresh_ms`. The list is kept sorted by the replay."""
    if fresh_ms <= 0:
        return False
    index = bisect.bisect_right(refusal_times, now) - 1
    return index >= 0 and now - refusal_times[index] <= fresh_ms


def replay(requests, hold_ms, fresh_ms, hold_last):
    """The replayed day: one outcome per served request that did not simply
    follow the observed path, and the counters of the hold's own life."""
    holds = {}
    refusal_times = []
    outcome = {}
    counts = collections.Counter()
    for req in requests:  # time order, served or not: a refusal is a refusal
        session = req["session"]
        hold = holds.get(session) if session else None
        if hold is not None and req["t"] >= hold["expires"]:
            del holds[session]
            hold = None
            counts["expired"] += 1
        if hold is not None and not _contended(refusal_times, req["t"], fresh_ms):
            del holds[session]
            hold = None
            counts["contention_gone"] += 1
        if hold is not None:
            if req["armed"]:
                # Under an armed cascade the hold is neither read nor written:
                # it waits, as it does in the proxy's map, for the next request
                # that may read it.
                counts["armed_under_hold"] += 1
                continue
            elif not req["served"] and req["status"] == "client_cancel":
                # The client hung up before any verdict: nothing says the held
                # step refused the request, so the hold stays as it was.
                counts["cancelled_under_hold"] += 1
                continue
            elif req["served"] and req["model"] == hold["model"]:
                # The observed day already served this request by the held
                # step (a walk that landed there again): the hold spares the
                # nominal attempt. No nominal attempt, so no refusal.
                outcome[req["key"]] = {"kind": "spared", "model": hold["model"]}
                counts["spared"] += 1
                continue
            elif req["served"] and not req["on_step"]:
                # The observed day served it by the nominal: the hold KEEPS it
                # on the step it was served by. The ledger cannot tell whether
                # the step would have accepted it - assumed it does.
                outcome[req["key"]] = {"kind": "kept", "model": hold["model"]}
                counts["kept"] += 1
                continue
            else:
                # The observed request went to another step, or was not served
                # at all: the held step did not take it. Dropped, today's path.
                del holds[session]
                counts["give_up"] += 1
        # Only a request that follows the observed path attempts the nominal:
        # a request served by the hold leaves no refusal of its own, whether or
        # not its session is in the replay.
        for moment in req["refusals"]:
            bisect.insort(refusal_times, moment)
        if (hold_ms > 0 and req["served"] and req["walk"]
                and not (req["is_last"] and not hold_last)):
            holds[session] = {"model": req["model"], "expires": req["t"] + hold_ms}
            counts["writes"] += 1
    return outcome, counts


def sequences(served, outcome, nominal):
    """Observed and replayed sequences, per session, in request order. A held
    request takes the held step's model — a step, then."""
    by_session = collections.OrderedDict()
    for req in served:
        by_session.setdefault(req["session"], []).append(req)
    observed, replayed = [], []
    for reqs in by_session.values():
        observed.append([(req["model"], req["on_step"]) for req in reqs])
        sim = []
        for req in reqs:
            hit = outcome.get(req["key"])
            model = hit["model"] if hit else req["model"]
            sim.append((model, model != nominal))
        replayed.append(sim)
    return by_session, observed, replayed


def count_changes(seqs):
    """Adjacent pairs of a sequence that change model, by direction, and the
    count of changes per session (index order)."""
    counts = collections.Counter()
    per_session = []
    for seq in seqs:
        changes = 0
        for prev, cur in zip(seq, seq[1:]):
            if prev[0] == cur[0]:
                continue
            changes += 1
            if cur[1] and prev[1]:
                counts["step_to_step"] += 1
            elif cur[1]:
                counts["out"] += 1
            elif prev[1]:
                counts["back"] += 1
            else:
                counts["nominal_to_nominal"] += 1
        per_session.append(changes)
    total = sum(per_session)
    return {"requests": total, "sessions": sum(1 for value in per_session if value),
            "out": counts["out"], "back": counts["back"],
            "step_to_step": counts["step_to_step"], "nominal_to_nominal": counts["nominal_to_nominal"],
            "per_session": per_session}


def served_models(served, nominal):
    """The observed day per step model: the goes and the stays of #2075's
    table, with the median `in` of each, and the runs' lengths."""
    table = collections.OrderedDict()
    for req in served:
        if req["on_step"]:
            table.setdefault(req["model"], {"goes": 0, "stays": 0, "goes_in": [], "stays_in": [],
                                            "runs": 0, "one_request_runs": 0})
    for req in served:
        if not req["on_step"]:
            continue
        row = table[req["model"]]
        prev = req["prev"]
        if prev is not None and prev["model"] == req["model"]:
            row["stays"] += 1
            row["stays_in"].append(req["tokens_in"])
        else:
            row["goes"] += 1
            row["goes_in"].append(req["tokens_in"])
    # A run: consecutive requests of one session on the same step model.
    last = {}
    open_run = {}
    for req in served:
        model = req["model"]
        if not req["on_step"]:
            last.pop(req["session"], None)
            _close_run(open_run, req["session"], table)
            continue
        if last.get(req["session"]) == model:
            open_run[req["session"]][0] += 1
        else:
            _close_run(open_run, req["session"], table)
            open_run[req["session"]] = [1, model]
        last[req["session"]] = model
    for session in list(open_run):
        _close_run(open_run, session, table)
    return table


def _close_run(open_run, session, table):
    run = open_run.pop(session, None)
    if run is None:
        return
    table[run[1]]["runs"] += 1
    if run[0] == 1:
        table[run[1]]["one_request_runs"] += 1


ZERO_COUNTERS = ("lines", "lines_of_role", "lines_unparsable", "lines_other_shape",
                 "lines_without_time", "lines_before_window", "lines_after_window",
                 "requests", "requests_unserved", "served_without_session",
                 "walks", "pinned_serves", "armed_serves", "walks_on_last_rung")


def run(paths, role, since_ms, until_ms, hold_values, fresh_ms, nominal=None, last_step=None,
        last_model=None):
    stats = collections.Counter()
    requests, load_stats = load(paths, role, since_ms, until_ms)
    stats.update(load_stats)
    stats["requests"] = len(requests)
    served, nominal, mode, refusals_shape, last_step = classify(
        requests, stats, role, nominal, last_step, last_model)
    # A counter that stayed at zero is a zero, not an absent key.
    for key in ZERO_COUNTERS:
        if key not in stats:
            stats[key] = 0
    sessions = len({req["session"] for req in served})
    _, observed, _ = sequences(served, {}, nominal)
    before = count_changes(observed)
    rows = []
    for hold_last in (False, True):
        for hold_ms in hold_values:
            outcome, counts = replay(requests, hold_ms, fresh_ms, hold_last)
            _, _, replayed = sequences(served, outcome, nominal)
            after = count_changes(replayed)
            kept = [req for req in served if outcome.get(req["key"], {}).get("kind") == "kept"]
            kept_by_model = collections.Counter(outcome[req["key"]]["model"] for req in kept)
            kept_in_by_model = collections.Counter()
            for req in kept:
                kept_in_by_model[outcome[req["key"]]["model"]] += req["tokens_in"] or 0
            paired = [(b, a) for b, a in zip(before["per_session"], after["per_session"]) if b > 0]
            rows.append({
                "hold_ms": hold_ms, "hold_last": hold_last,
                "sessions_before": before["sessions"], "sessions_after": after["sessions"],
                "sessions_fewer": sum(1 for b, a in zip(before["per_session"], after["per_session"])
                                      if a < b),
                "changes_median_before": median([b for b, _ in paired]),
                "changes_median_after": median([a for _, a in paired]),
                "requests_before": before["requests"], "requests_after": after["requests"],
                "out_before": before["out"], "out_after": after["out"],
                "back_before": before["back"], "back_after": after["back"],
                "step_to_step_after": after["step_to_step"],
                "kept": counts["kept"], "spared": counts["spared"],
                "writes": counts["writes"], "give_up": counts["give_up"],
                "expired": counts["expired"], "contention_gone": counts["contention_gone"],
                "armed_under_hold": counts["armed_under_hold"],
                "cancelled_under_hold": counts["cancelled_under_hold"],
                "kept_in_sum": sum(req["tokens_in"] or 0 for req in kept),
                "kept_in_median": median([req["tokens_in"] for req in kept]),
                "kept_by_model": dict(kept_by_model), "kept_in_by_model": dict(kept_in_by_model),
            })
    return {
        "role": role, "mode": mode, "nominal": nominal,
        "last_step": last_step, "last_model": last_model, "fresh_ms": fresh_ms,
        "stats": dict(stats), "sessions": sessions, "served": len(served),
        "refusals_shape": {"%s %s" % key: value for key, value in sorted(
            refusals_shape.items(), key=lambda item: -item[1])},
        "models": {model: {"goes": row["goes"], "stays": row["stays"],
                           "goes_in_median": median(row["goes_in"]),
                           "stays_in_median": median(row["stays_in"]),
                           "runs": row["runs"], "one_request_runs": row["one_request_runs"]}
                   for model, row in served_models(served, nominal).items()},
        "rows": rows,
    }


def render(report):
    out = []
    stats = report["stats"]
    out.append("walk-hold-sim - role %s - input %s - freshness %s ms" % (
        report["role"],
        "LIVE (role and step read on the line)"
        if report["mode"] == MODE_LIVE else
        "BACKFILLED (walks inferred from departures: an approximation, not the reference pass)",
        fmt(report["fresh_ms"])))
    if report["mode"] == MODE_INFER:
        out.append("  nominal read as the role's most served model; a stay is not a walk, a refusal is a departure only")
    out.append("lines in window %s (of the role read: %s) - requests %s - unserved %s - served with a session %s in %s sessions - without a session %s" % (
        fmt(stats.get("lines", 0)), fmt(stats.get("lines_of_role", 0)), fmt(stats.get("requests", 0)),
        fmt(stats.get("requests_unserved", 0)), fmt(report["served"]), fmt(report["sessions"]),
        fmt(stats.get("served_without_session", 0))))
    last_word = (("step %s" % report["last_step"]) if report["last_step"] is not None
                 else (report["last_model"] if report["last_model"] is not None else "NOT READ"))
    apart = (("serves with no nominal attempt (armed) %s" % fmt(stats.get("armed_serves")))
             if report["mode"] == MODE_LIVE else
             ("stays, read as neither walk nor refusal %s" % fmt(stats.get("pinned_serves"))))
    out.append("nominal %s - walks %s (on the last rung %s) - %s - last rung: %s" % (
        report["nominal"], fmt(stats.get("walks")), fmt(stats.get("walks_on_last_rung")),
        apart, last_word))
    if report["refusals_shape"]:
        out.append("nominal attempts that did not serve, by status and http: " + " - ".join(
            "%s x%d" % (key, value) for key, value in report["refusals_shape"].items()))
    out.append("")
    out.append("observed day, per step model (the table of #2075):")
    out.append("  %-34s %8s %12s %8s %12s %8s %14s" % (
        "model", "goes", "median in", "stays", "median in", "runs", "one-request"))
    for model, row in report["models"].items():
        out.append("  %-34s %8s %12s %8s %12s %8s %14s" % (
            model, fmt(row["goes"]), fmt(row["goes_in_median"]), fmt(row["stays"]),
            fmt(row["stays_in_median"]), fmt(row["runs"]), fmt(row["one_request_runs"])))
    out.append("")
    for hold_last in (False, True):
        out.append("replay, the last rung %s" % ("HELD too (--hold-last)" if hold_last else "never held (default)"))
        out.append("  %-9s  %8s %8s %8s   %9s %9s %7s   %8s %8s %9s %8s %8s" % (
            "hold ms", "sessions", "sessions", "with", "requests", "requests", "",
            "kept", "probe", "give-", "holds", "holds"))
        out.append("  %-9s  %8s %8s %8s   %9s %9s %7s   %8s %8s %9s %8s %8s" % (
            "", "changing", "changing", "fewer", "changing", "changing", "delta",
            "", "spared", "ups", "written", "dropped"))
        out.append("  %-9s  %8s %8s %8s   %9s %9s %7s   %8s %8s %9s %8s %8s" % (
            "", "before", "after", "", "before", "after", "", "", "", "", "", ""))
        for row in report["rows"]:
            if row["hold_last"] != hold_last:
                continue
            dropped = row["expired"] + row["contention_gone"]
            out.append("  %-9s  %8s %8s %8s   %9s %9s %7s   %8s %8s %9s %8s %8s" % (
                fmt(row["hold_ms"]) if row["hold_ms"] else "off",
                fmt(row["sessions_before"]), fmt(row["sessions_after"]), fmt(row["sessions_fewer"]),
                fmt(row["requests_before"]), fmt(row["requests_after"]),
                fmt(row["requests_after"] - row["requests_before"]),
                fmt(row["kept"]), fmt(row["spared"]), fmt(row["give_up"]), fmt(row["writes"]),
                fmt(dropped)))
        longest = [row for row in report["rows"] if row["hold_last"] == hold_last
                   and row["hold_ms"] == max(r["hold_ms"] for r in report["rows"])]
        if longest:
            out.append("  at the longest hold: median changes of a session that changes: %s before, %s after" % (
                fmt(longest[0]["changes_median_before"]), fmt(longest[0]["changes_median_after"])))
            if longest[0]["kept_by_model"]:
                out.append("  at the longest hold, the kept requests by the step that holds them (their observed `in` on the nominal):")
                for model, value in sorted(longest[0]["kept_by_model"].items(), key=lambda item: -item[1]):
                    out.append("    %-34s %8s %14s" % (
                        model, fmt(value), fmt(longest[0]["kept_in_by_model"].get(model, 0))))
        out.append("")
    out.append("sessions changing: with at least one model change in the day; a departure always remains, so that count moves little - read the requests.")
    out.append("kept: requests the observed day served by the nominal, which the hold keeps on the step.")
    out.append("spared: requests the observed day sent out again by a walk, which the hold serves without a nominal attempt.")
    out.append("give-ups: the observed request went to another step or was not served - the hold is dropped, the observed path is followed; a client cancel leaves the hold untouched.")
    out.append("holds dropped: the expiry passed, or no nominal refusal within the freshness window.")
    return "\n".join(out)


def _iso(ms):
    return datetime.datetime.fromtimestamp(ms / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _bound(text):
    """`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM[:SS]Z` to epoch ms, or None."""
    if not text:
        return None
    if len(text) == 10:
        text += "T00:00:00Z"
    value = parse_ts(text)
    if value is None:
        raise argparse.ArgumentTypeError("not a UTC day or instant: %r" % text)
    return value


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Replay a day of usage-ledger lines with the walk hold of #2075 on. "
                    "Read-only; sessions are counted, never listed.")
    parser.add_argument("--ledger", action="extend", nargs="+", required=True, metavar="NDJSON",
                        help="a usage-ledger file (live or backfilled); repeatable or space-separated")
    parser.add_argument("--role", default="sonnet", choices=ROLES)
    parser.add_argument("--since", type=_bound, default=None, help="UTC day or instant (inclusive)")
    parser.add_argument("--until", type=_bound, default=None, help="UTC day or instant (exclusive)")
    parser.add_argument("--hold-ms", type=int, action="extend", nargs="+", default=None, metavar="MS",
                        help="CLAUDISH_FAILOVER_WALK_HOLD_MS values to replay; 0 is the observed day; "
                             "repeatable or space-separated (default: %s)"
                        % " ".join(str(v) for v in DEFAULT_HOLDS))
    parser.add_argument("--fresh-ms", type=int, default=30000, metavar="MS",
                        help="CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS (default 30000)")
    parser.add_argument("--nominal", default=None, metavar="MODEL",
                        help="the role's nominal model (default: the most served on rung 0)")
    parser.add_argument("--last-step", type=int, default=None, metavar="N",
                        help="LIVE lines: the rung number of the cascade's last step "
                             "(its `step` on the line = its index + 1; default: the highest read)")
    parser.add_argument("--last-model", default=None, metavar="MODEL",
                        help="BACKFILLED lines: the model the last rung serves (not read by default)")
    parser.add_argument("--json", action="store_true", help="print the report as JSON")
    args = parser.parse_args(argv)
    hold_values = sorted({value for value in (args.hold_ms or DEFAULT_HOLDS) if value >= 0})
    report = run(args.ledger, args.role, args.since, args.until,
                 hold_values, args.fresh_ms, args.nominal, args.last_step, args.last_model)
    if args.json:
        payload = dict(report)
        payload["since"] = _iso(args.since) if args.since else None
        payload["until"] = _iso(args.until) if args.until else None
        print(json.dumps(payload, indent=1, sort_keys=True))
    else:
        print(render(report))
    # An empty window is not a verdict: the lines are read, there is none.
    return 0 if report["served"] else 2


if __name__ == "__main__":
    sys.exit(main())
