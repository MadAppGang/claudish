#!/usr/bin/env python3
"""Read IIS W3C traffic by seat; timestamps are request completion times (UTC).

A compares each complete 30-minute window with the maximum served count in
any earlier, non-overlapping 30-minute window ending in the preceding 3 hours.
It requires at least 10 baseline requests and a health request in the latest
10-minute bucket, regardless of its response status. Each result describes
the bucket ending at bucket_end_utc; the
current bucket can be incomplete. This baseline is a heuristic, not evidence
of an outage. Served means HTTP 200 with Win32 status 0; that still does not
prove the client received the full response.
No IP address or raw log record is written to output. An optional hub log
counts Bun requests with one message and a 100-token limit as candidates,
and only those asking the model of the relay's deep probe or that of its
second attempt; this signature is not a unique identifier of a return probe.
"""
import argparse
import collections
import datetime as dt
import json
import re

SEAT = re.compile(r"^myia-[a-z0-9-]+$")

# The relay's deep return probe (packages/cli/src/fork/server/relay.ts) makes
# up to two attempts in one tick: the first asks DEFAULT_PROBE_MODEL, the
# second, only when the first fails, DEFAULT_PROBE_FALLBACK_MODEL. The hub
# line carries no probe marker, and the watchdog of a seat's host sends the
# same shape on another model (glm-5.2), so the model asked is what tells a
# return probe from it. A seat overriding either on its sidecar passes the
# value with --probe-model / --probe-fallback-model.
DEFAULT_PROBE_MODEL = "claude-haiku-4-5-20251001"
DEFAULT_PROBE_FALLBACK_MODEL = "glm-5.3"


def seat_name(value):
    # The untrusted workspace suffix may itself contain a client address.
    machine = (value or "").split(":", 1)[0]
    return machine if SEAT.fullmatch(machine) else "unknown"


def read_log(path):
    buckets = collections.defaultdict(collections.Counter)
    fields = None
    skipped = 0
    with open(path, encoding="utf-8-sig", errors="replace") as stream:
        for line in stream:
            if line.startswith("#Fields:"):
                fields = line.split()[1:]
            elif line.startswith("#") or not line.strip():
                continue
            elif not fields or len(parts := line.split()) != len(fields):
                skipped += 1
            else:
                row = dict(zip(fields, parts))
                try:
                    event_time = dt.datetime.fromisoformat(row["date"] + "T" + row["time"])
                    stamp = event_time.replace(minute=event_time.minute // 10 * 10, second=0, microsecond=0)
                    key = (seat_name(row.get("X-Claudish-Machine")), stamp)
                    method, port = row["cs-method"], row["s-port"]
                    uri, status = row["cs-uri-stem"], row["sc-status"]
                    if method == "POST" and uri.startswith("/v1/") and port == "443":
                        buckets[key]["post443_" + (status if re.fullmatch(r"[0-9]{3}", status) else "unknown")] += 1
                        if status == "200" and row.get("sc-win32-status") == "0":
                            buckets[key]["served"] += 1
                        elif status == "200" and not re.fullmatch(r"[0-9]+", row.get("sc-win32-status", "")):
                            buckets[key]["served_unknown"] += 1
                    if method == "POST" and uri.startswith("/v1/") and port == "80":
                        buckets[key]["post80"] += 1
                        first = buckets[key].get("first_post80")
                        if first is None or event_time < first:
                            buckets[key]["first_post80"] = event_time
                    if method == "GET" and uri == "/health":
                        buckets[key]["health"] += 1
                except (KeyError, ValueError):
                    skipped += 1
    return buckets, skipped


def read_hub_candidates(path, probe_model=DEFAULT_PROBE_MODEL, fallback_model=DEFAULT_PROBE_FALLBACK_MODEL):
    """Count candidates, not proven probes, from timestamped hub Request lines.

    Two counts per seat and bucket: lines asking the probe model (the relay's
    first attempt) and lines asking the fallback model (its second). The
    fallback id is also a model ordinary traffic can ask for, so the two are
    kept apart. The comparison is exact: a near name is another request.
    """
    counts = collections.Counter()
    fallbacks = collections.Counter()
    with open(path, encoding="utf-8-sig", errors="replace") as stream:
        for line in stream:
            if "[claudish] [Request] " not in line:
                continue
            parts = line.split()
            try:
                stamp = dt.datetime.fromisoformat(parts[0].replace("Z", "+00:00"))
                if stamp.tzinfo is None:
                    continue
                stamp = stamp.astimezone(dt.timezone.utc).replace(tzinfo=None)
                stamp = stamp.replace(minute=stamp.minute // 10 * 10, second=0, microsecond=0)
            except (ValueError, IndexError):
                continue
            fields = dict(part.split("=", 1) for part in parts if "=" in part)
            if (fields.get("msgs") == "1" and
                    fields.get("max_tokens") == "100" and
                    re.fullmatch(r"Bun/[^\s/]+", fields.get("ua", ""))):
                key = (seat_name(fields.get("machine")), stamp)
                if fields.get("model") == probe_model:
                    counts[key] += 1
                elif fields.get("model") == fallback_model:
                    fallbacks[key] += 1
    return counts, fallbacks


def report(buckets, until=None):
    seats = sorted({seat for seat, _ in buckets})
    for seat in seats:
        stamps = sorted(stamp for s, stamp in buckets if s == seat)
        if not stamps:
            continue
        start, end = stamps[0], stamps[-1]
        if until is not None:
            end = max(end, until - dt.timedelta(minutes=10))
        at = start
        while at <= end:
            current = buckets.get((seat, at), {})
            window = [buckets.get((seat, at - dt.timedelta(minutes=10 * i)), {}) for i in range(3)]
            served = sum(v.get("served", 0) for v in window)
            health = sum(v.get("health", 0) for v in window)
            candidates = []
            unknown = sum(v.get("served_unknown", 0) for v in window)
            for offset in range(3, 19):
                wstart = at - dt.timedelta(minutes=10 * (offset + 2))
                if wstart < start:
                    continue
                previous = [buckets.get((seat, at - dt.timedelta(minutes=10 * (offset + j))), {}) for j in range(3)]
                candidates.append(sum(v.get("served", 0) for v in previous))
                unknown += sum(v.get("served_unknown", 0) for v in previous)
            baseline = max(candidates, default=0)
            complete = at - dt.timedelta(minutes=20) >= start
            if seat == "unknown":
                flag_a, reason = None, "unattributed-aggregate"
            elif unknown:
                flag_a, reason = None, "win32-status-unknown"
            elif not complete or baseline < 10:
                flag_a, reason = None, "insufficient-baseline"
            elif current.get("health", 0) == 0:
                flag_a, reason = None, "no-current-health-probe"
            else:
                flag_a, reason = served * 10 < baseline, "evaluated"
            statuses = {k[8:]: v for k, v in current.items() if k.startswith("post443_")}
            first80 = current.get("first_post80")
            yield {
                "seat": seat,
                "seat_scope": "unknown-aggregate" if seat == "unknown" else "machine",
                "source_coverage": "unverified",
                "bucket_has_seat_rows": bool(buckets.get((seat, at))),
                "window_seat_buckets_with_rows": sum(bool(buckets.get((seat, at - dt.timedelta(minutes=10 * i)))) for i in range(3)),
                "bucket_utc": at.isoformat() + "Z",
                "bucket_end_utc": (at + dt.timedelta(minutes=10)).isoformat() + "Z",
                "post443_by_status": statuses,
                "post80": current.get("post80", 0),
                "first_post80_utc": first80.isoformat() + "Z" if first80 else None,
                "health": current.get("health", 0),
                "flag_a": flag_a,
                "flag_a_reason": reason,
                "flag_b": current.get("post80", 0) > 0,
                "baseline_30m": baseline,
                "served_30m": served,
                "health_30m": health,
                "served_status_unknown": unknown > 0,
                "hub_deep_probes": None,
            }
            at += dt.timedelta(minutes=10)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log")
    parser.add_argument("--day", help="UTC log day YYYY-MM-DD; required if the file spans days")
    parser.add_argument("--hub-log", help="existing timestamped docker logs from the hub (not the sidecar)")
    parser.add_argument("--last30-ending", help="UTC end, aligned to ten minutes, e.g. 2026-12-11T16:00:00Z")
    parser.add_argument("--probe-model", default=DEFAULT_PROBE_MODEL,
                        help="model asked by the relay's deep probe, as the hub logs it (a sidecar's CLAUDISH_RELAY_PROBE_MODEL when set); default: the relay's own")
    parser.add_argument("--probe-fallback-model", default=DEFAULT_PROBE_FALLBACK_MODEL,
                        help="model asked by the second attempt of that probe (CLAUDISH_RELAY_PROBE_FALLBACK_MODEL when set); default: the relay's own")
    args = parser.parse_args()
    args.probe_model = args.probe_model.strip()
    args.probe_fallback_model = args.probe_fallback_model.strip()
    if not args.probe_model:
        parser.error("--probe-model must not be empty: it would count nothing")
    end = None
    if args.last30_ending:
        try:
            end = dt.datetime.fromisoformat(args.last30_ending.removesuffix("Z"))
            if not args.last30_ending.endswith("Z") or end.tzinfo or end.minute % 10 or end.second or end.microsecond:
                raise ValueError()
        except ValueError:
            parser.error("--last30-ending must be a ten-minute-aligned UTC timestamp ending in Z")
    buckets, skipped = read_log(args.log)
    if not buckets:
        parser.error("IIS log has no usable request or health rows; coverage is unknown")
    hub, fallback = read_hub_candidates(args.hub_log, args.probe_model, args.probe_fallback_model) if args.hub_log else (None, None)
    hub_excluded = 0
    if buckets:
        days = {stamp.date() for _, stamp in buckets}
        if args.day:
            try:
                day = dt.date.fromisoformat(args.day)
            except ValueError:
                parser.error("--day must be YYYY-MM-DD")
            if day not in days:
                parser.error("--day has no usable IIS rows")
        elif len(days) == 1:
            day = next(iter(days))
        else:
            parser.error("IIS log spans multiple dates; select the UTC day with --day")
        iis_excluded_buckets = sum(1 for _, stamp in buckets if stamp.date() != day)
        buckets = collections.defaultdict(collections.Counter, {key: value for key, value in buckets.items() if key[1].date() == day})
        latest_iis = max(stamp for _, stamp in buckets)
        if end is not None and end > latest_iis + dt.timedelta(minutes=10):
            parser.error("--last30-ending exceeds the latest observed IIS bucket; coverage is unknown")
        if end is not None and (end - dt.timedelta(minutes=10)).date() != day:
            parser.error("--last30-ending must end within the selected IIS day")
        if hub is not None:
            hub_excluded = (sum(n for (_, stamp), n in hub.items() if stamp.date() != day)
                            + sum(n for (_, stamp), n in fallback.items() if stamp.date() != day))
            hub = collections.Counter({key: n for key, n in hub.items() if key[1].date() == day})
            fallback = collections.Counter({key: n for key, n in fallback.items() if key[1].date() == day})
            for key in list(hub) + list(fallback):
                buckets[key]  # include seats seen only at the hub
        latest = max(stamp for _, stamp in buckets)
        if end is not None and abs(end - latest) > dt.timedelta(days=2):
            parser.error("--last30-ending must be within two days of the log")
    elif hub:
        parser.error("cannot join a hub log to an empty IIS day")
    print(json.dumps({"notice": "IIS completion timestamps; hub counts are signature candidates only (lines asking the relay's probe model or its fallback), not verified probes; input coverage not verified; baseline heuristic", "day_utc": day.isoformat(), "skipped_rows": skipped, "iis_buckets_outside_day": iis_excluded_buckets, "hub_log_supplied": hub is not None, "hub_candidates_outside_day": hub_excluded, "hub_probe_model": args.probe_model, "hub_probe_fallback_model": args.probe_fallback_model}))
    for row in report(buckets, until=end):
        stamp = dt.datetime.fromisoformat(row["bucket_utc"].removesuffix("Z"))
        row["hub_probe_candidates"] = hub.get((row["seat"], stamp), 0) if hub is not None else None
        row["hub_probe_fallback_candidates"] = fallback.get((row["seat"], stamp), 0) if fallback is not None else None
        if end is None:
            print(json.dumps(row, sort_keys=True))
        elif stamp == end - dt.timedelta(minutes=10):
            seat = row["seat"]
            window = [buckets.get((seat, stamp - dt.timedelta(minutes=10 * i)), {}) for i in range(3)]
            totals = collections.Counter()
            for item in window:
                for key, value in item.items():
                    if key.startswith("post443_"):
                        totals[key[8:]] += value
            row["post443_by_status_30m"] = dict(totals)
            row["post80_30m"] = sum(item.get("post80", 0) for item in window)
            first_events = [item["first_post80"] for item in window if "first_post80" in item]
            row["first_post80_30m_utc"] = min(first_events).isoformat() + "Z" if first_events else None
            row["hub_probe_candidates_30m"] = sum(hub.get((seat, stamp - dt.timedelta(minutes=10 * i)), 0) for i in range(3)) if hub is not None else None
            row["hub_probe_fallback_candidates_30m"] = sum(fallback.get((seat, stamp - dt.timedelta(minutes=10 * i)), 0) for i in range(3)) if fallback is not None else None
            row["flag_b_30m"] = row["post80_30m"] > 0
            row["window_end_utc"] = end.isoformat() + "Z"
            print(json.dumps(row, sort_keys=True))


if __name__ == "__main__":
    main()
