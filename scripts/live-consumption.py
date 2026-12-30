#!/usr/bin/env python3
r"""live-consumption.py — consumption snapshot by machine:workspace:session (Epic #41 v0).

Consolidates the 2026-10-02 bricks (decompose_minimax.py, multiday_7z.py) into
the ONE dimension the committed organs did not already cover. The consolidation
was done the way this repo defines it — each brick function analysed, then
matched against what already ships, so that only the real gap is written here:

  brick function                         already shipped as
  -------------------------------------  ---------------------------------------
  req index by (pid, counter)            traffic-consumption.py load_requests()
                                         + traffic-mxws.py pass 1
  usage triple (coherent terminal, #600)  lib/usage_reader.py — ONE rule for
                                         every reader since #607, this script
                                         included (#1841)
  nearest-ts req<->resp join             traffic-consumption.py pick_request()
  machine x workspace x model rollup      traffic-mxws.py aggregate (incl. 7z days)
  session attribution                     billed-attrib.py — NATIVE lane only
  ---------------------------------------------------------------- gap, written here
  machine:workspace:SESSION, ALL LANES
  subagent / cron ventilation             billing-header parse, semantics reused
                                         from native-consumption.py (see trap 1)

Three traps encoded, all measured in this repo:

1. The subagent flag lives in the x-anthropic-billing-header SYSTEM block, NOT
   in `metadata.user_id`. Measured by ai-01's review of this script (#334 B1)
   on the 60 most recent req-* captures: `user_id` parses to exactly
   `(account_uuid, device_id, session_id)` and NEVER carries `is_subagent` —
   the first version of this script read it there, every line reported 0/0,
   and its synthetic fixtures had fabricated the shape they believed. The
   flag has THREE states, parsed from the billing-header segment only:
   `cc_is_subagent=true` -> subagent; header present without the flag ->
   main; header absent -> unknown (never guessed from anywhere else).
   The cc_workload=cron ventilation rides the same segment. Per-request
   stamp caveat (native-consumption.py trap 8): cron is stamped on the
   requests a cron fired, NOT on the whole session — "not cron here" is
   "this request was not stamped", never "a human is driving".
2. `system` is serialized AFTER `messages`: on a big capture the billing
   header sits in the dropped middle, past the 512K head and unreachable to
   the 128K tail through `tools[]` (~134K measured for #99). The header is
   therefore looked up in the capped read FIRST, then, on a miss, by a
   CHUNKED whole-file scan (`bytes.find` per block — no full load, no regex
   over the file). The found-rate is published in the digest so a silent
   depth regression is visible.
3. (pid, reqN) is not unique — the counter restarts with the container — so
   the key maps to a DATED LIST and the join picks the latest candidate that
   precedes its response. `metadata.user_id` still yields the SESSION id (the
   one thing it really carries); a user_id that does not parse is counted as
   `unattributed`, never guessed at.

The marker line can be ECHOED in conversation prose (a quoted capture inside
messages); the real system block is serialized after messages, so the LAST
occurrence in the file wins — same ordering argument as trap 2.

`Primary working directory` echoes are guarded the other way: only an
absolute path counts (Windows drive or POSIX root — containerized lanes send
POSIX paths, accepted since #334).

#1841 — the read itself. Built from the capture corpus (a 512 KiB head + 128 KiB
tail per req-* and per resp-*, the whole file again when the billing header is
out of reach), a 6 h hub window was about 13 000 files and 8 GB read, killed at
600 s. When the `usage-ledger/1` lines (#1697 — one per finished attempt) COVER
the window, the rows are read from there instead: same row shape, same sums. A
window the ledger does not cover — older than its first line, no ledger file,
or no line inside it — falls back to the capture path, and the digest says which
source was used.

  * the key is `machine:workspace:session8` on BOTH paths: the capture path
    truncates its 12-character id to 8 as well, and counts the prefixes that
    cover more than one id (`session8-collisions=N`, a declared limit);
  * a ledger row's workspace is its `cwd_tail`; when null, ONE capture of that
    session in the window (the first) names it; when that resolves to nothing
    the row is `?` — the same bucket as a capture that states no workspace;
    that capture is FOUND BY THE ROW'S OWN REQUEST NUMBER — `req_n` is the
    second number of `req-<pid>-<n>-<ts>-<src>.json` and `ts_req` is the
    instant that name carries — the names indexed once (one listdir, no file
    opened). The time-ordered walk this replaces opened captures for 879 s
    without finishing on the hub's 6 h window of 28/12: 21 573 req-* to find
    6 sessions (the coordinator's review of #2060);
  * every ledger line of the window is a row, one per attempt, like every
    resp-* capture: the cascade writes one capture per upstream attempt and the
    ledger one line per attempt. The `upstream_error` / `refused_local` lines
    are counted apart in the digest — they have no capture counterpart — with
    the number of distinct (instance, req_n), so that a reader can choose
    between attempts and requests;
  * `workload == "cron"` is the cron verdict (the same billing-header token the
    capture path reads); `subagent` is the line's own verdict (true / false /
    null = unknown, never guessed).

Both paths read usage with ONE rule, the coherent triple of #600
(`lib/usage_reader.py`). The capture path used to take the MAX per counter and
so over-counted a seeded stream (reqN 3566, 27/12: 359 467 prompt tokens read
for a request that carried 111 197) — its figures go DOWN on seeded streams
since #1841, which is a reading change, not a traffic one.

`--compare` joins the two paths of one window on `(instance, req_n)` — the
acceptance of #1841: the `ok` lines carry equal in / out / cache_read /
cache_create on both paths, and the rows present on one side only are printed
with their count, their reason and the tokens they carry. Exit 0 EQUAL, 1
DIFFERENT, 2 nothing to join.

Read-only. Emits a JSON snapshot and a markdown digest; the markdown is what an
hourly task is meant to drop where a human will see it.

Usage:
  python scripts/live-consumption.py [capture_dir] [--hours 3] [--json out.json] [--md out.md]
                                     [--ledger-dir DIR] [--no-ledger]
  python scripts/live-consumption.py [capture_dir] --hours 6 --compare
"""
import argparse
import json
import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone

REQ_NAME = re.compile(r"^req-(\d+)-(\d+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})")
RESP_NAME = re.compile(r"^resp-(\d+)-r?(\d+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})")
MACHINE_RE = re.compile(r'"machine"\s*:\s*"([^"]*)"')
WORKLOAD_RE = re.compile(r'"workload"\s*:\s*"([^"]*)"')
WORKDIR_RE = re.compile(r"Primary working directory:\s*(.+?)\\n")
SEP_RE = re.compile(r"[\\/]+")
# #1051 — le predicat `cc_is_subagent` n'existe qu'en UNE copie, partagee avec
# native-consumption.py (lib/subagent_flag.py). Ce script en portait la version
# d'origine, nee et testee ici (#334 B1) ; native-consumption.py portait deux
# autres predicats, et les trois avaient diverge.
def _load_lib(name):
    import importlib.util
    from pathlib import Path

    p = Path(__file__).resolve().parent / "lib" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, p)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_SF = _load_lib("subagent_flag")
# the normalisations of a ledger line live in ONE place (#2103 reads its rule there)
_DIMS = _load_lib("usage_dims")
# The billing-header marker, its k=v; run, and the flags that ride it. The
# segment regex stops at the closing quote of the system text block, so a
# match is the header's OWN fields, never what follows in the file.
BILLING_MARKER = _SF.BILLING_MARKER
BILLING_SEG_RE = _SF.BILLING_SEG_RE
BILLING_KV_RE = _SF.BILLING_KV_RE
billing_fields_of = _SF.billing_fields_of
# Chunked fallback (trap 2): 1 MB blocks with a 64 B overlap so a marker
# straddling two blocks is found; the k=v run is short, a 2 KB window from the
# match reads it whole.
SCAN_BLOCK = 1024 * 1024
SCAN_OVERLAP = 64
SCAN_WINDOW = 2048
# Attribution markers at three depths, measured on 254 sampled captures over
# a 2 h hub window: the ENVELOPE (`machine`, `workload`) opens the file; the
# workspace marker (`Primary working directory`, first occurrence inside
# messages) sits in the MIDDLE at p50 267 KB / p95 351 KB; and
# `body.metadata.user_id` closes the body, near the end. A head-only read
# measured 4 559 captures as `unattributed`; a 256 KB head then left a large
# share of attributed captures with workspace `-`. Hence a DEEP head that
# must reach the workdir marker, plus a short tail that only has to reach the
# trailing metadata. The billing header rides this capped read when it can
# and the chunked scan when it cannot (trap 2).
HEAD_BYTES = 512 * 1024
TAIL_BYTES = 128 * 1024


def ts_of(m):
    """`2026-10-04T21-09-18` -> aware datetime (UTC). The capture name spells the
    ISO timestamp with dashes in the time part."""
    return datetime.strptime(m.group(3) + "Z", "%Y-%m-%dT%H-%M-%SZ").replace(tzinfo=timezone.utc)


# The coherent-triple rule (#600) has ONE copy, in lane-out-trend.py; the
# delegation surface scripts/lib/usage_reader.py forwards to it. This path
# used to take the MAX per counter, which mixed the message_start seed (the
# previous turn's input) with the terminal block's cache read (#1841,
# coordinator arbitration of 27/12: the capture path adopts the ledger's rule).
_UR = _load_lib("usage_reader")


def extract_usage(text):
    """One coherent usage block (#600), read through the shared reader.

    The LAST block stating inputs (in + cache_read + cache_create > 0) wins
    WHOLE; `out` is the terminal cumulative output. A per-field MAX mixed two
    snapshots that were never emitted together: on reqN 3566 (27/12, ai-01
    sidecar) it read 249 387 + 110 080 = 359 467 prompt tokens for a request
    that carried 111 197 (seed 249 387 in message_start, terminal 1 117 +
    cache_read 110 080). A GLM zero block states no input and is never chosen.
    No usage block at all -> zeros (the same contract as before)."""
    trip = _UR.usage_triplet(text)
    if trip is None:
        return {"input_tokens": 0, "cache_read_input_tokens": 0,
                "cache_creation_input_tokens": 0, "output_tokens": 0}
    i, out, cr, cc = trip
    return {"input_tokens": i, "output_tokens": out,
            "cache_read_input_tokens": cr, "cache_creation_input_tokens": cc}


def user_id_session(uid):
    """Parse `body.metadata.user_id` — a JSON STRING — for its SESSION id.

    The session id is the one attribution field this string really carries
    (trap 1): a regex fallback would re-open the echo trap the docstring
    describes, so anything that does not parse as JSON yields None."""
    if not uid:
        return None
    try:
        d = json.loads(uid)
    except (json.JSONDecodeError, TypeError):
        return None
    if not isinstance(d, dict):
        return None
    sess = d.get("session_id")
    return sess[:12] if isinstance(sess, str) else None


# The capture envelope's user_id field. Kept as 12 characters here (#1841): the
# ROLLUP KEY takes the first 8 on both paths (`session8`), and the 12-character
# prefix is what the capture path still sees and counts collisions on.
UID_RE = re.compile(r'"user_id"\s*:\s*"((?:[^"\\]|\\.)*)"')


def session_of_raw(raw):
    """The 12-character session id a capture states, or None."""
    uid_m = UID_RE.search(raw)
    if not uid_m:
        return None
    try:
        uid = json.loads('"' + uid_m.group(1) + '"')
    except json.JSONDecodeError:
        return None
    return user_id_session(uid)


# billing_fields_of(raw) vient de lib/subagent_flag.py (#1051) : trois etats —
# cc_is_subagent=true -> True ; en-tete sans le drapeau -> False (principal) ;
# aucun en-tete -> None (inconnu, jamais devine). Le DERNIER segment gagne : le
# vrai bloc system est serialise apres messages, un echo cite dans la
# conversation vient donc avant lui.


def scan_billing_file(path):
    """Whole-file chunked search for the billing header (trap 2): on a big
    capture `system` lands past the head and behind `tools[]`, out of reach of
    both capped windows. `bytes.find` per block with an overlap — the file is
    never loaded whole and no regex runs over it. LAST hit wins, same as the
    capped parse."""
    fields = None
    with open(path, "rb") as f:
        prev = b""
        while True:
            block = f.read(SCAN_BLOCK)
            if not block:
                break
            buf = prev + block
            start = 0
            while True:
                at = buf.find(BILLING_MARKER, start)
                if at < 0:
                    break
                window = buf[at:at + SCAN_WINDOW]
                m = BILLING_SEG_RE.search(window.decode("utf-8", errors="replace"))
                if m:
                    pairs = dict(BILLING_KV_RE.findall(m.group(1)))
                    if pairs:
                        fields = pairs
                start = at + 1
            prev = buf[-SCAN_OVERLAP:]
    return _SF.fields_to_verdict(fields)


# The marker string is ECHOED in conversation prose — quoted rule text, harness
# summaries — and an echo captures a sentence fragment, not the path (measured
# live: workspace values like `CoursIA)` or a whole clause, splitting one
# session across two rows). Only an absolute path is accepted — a Windows
# drive OR a POSIX root (containerized lanes send POSIX paths, #334); echoes
# are skipped and the scan continues to the next occurrence.
PATHISH_RE = re.compile(r"^(?:[A-Za-z]:[\\/]|/)[^()<>|?*{}'\"]*$")


def workspace_of(raw):
    for m in WORKDIR_RE.finditer(raw):
        val = m.group(1).strip()
        if not PATHISH_RE.match(val):
            continue
        seg = SEP_RE.split(val)[-1]
        if seg:
            return seg
    return None


def pick_request(candidates, resp_ts):
    """The request PRECEDES its response: latest candidate whose ts <= resp_ts,
    else the earliest one (a clock skew must not silently drop the pair)."""
    if not candidates:
        return None
    prior = [c for c in candidates if c[0] <= resp_ts]
    if prior:
        return max(prior, key=lambda c: c[0])[1]
    return min(candidates, key=lambda c: c[0])[1]


def read_capped(path, head=HEAD_BYTES, tail=TAIL_BYTES):
    """Head + tail. See HEAD_BYTES for why one end is not enough. A file shorter
    than the sum is returned whole, so small fixtures behave as before."""
    size = os.path.getsize(path)
    # Binary mode: text mode refuses a nonzero end-relative seek, and the tail is
    # the whole point of this function.
    with open(path, "rb") as f:
        if size <= head + tail:
            blob = f.read()
        else:
            first = f.read(head)
            f.seek(-tail, os.SEEK_END)
            blob = first + f.read()
    return blob.decode("utf-8", errors="replace")


def collect_captures(capture_dir, hours, head=HEAD_BYTES, tail=TAIL_BYTES, now=None):
    cutoff = (now or datetime.now(timezone.utc)) - timedelta(hours=hours)
    reqs = defaultdict(list)
    resps = []
    unattributed = 0
    billing_total = 0
    billing_found = 0
    ids_by_s8 = defaultdict(set)
    # Name and window are filtered BEFORE any stat: on an SMB share os.path
    # .isfile is the dominant cost (measured >400 s elsewhere), and most
    # entries in a capture dir are neither req- nor resp-shaped (#334 nit).
    for name in os.listdir(capture_dir):
        rm = REQ_NAME.match(name) if name.endswith(".json") else None
        sm = RESP_NAME.match(name) if (rm is None and name.endswith(".sse")) else None
        if rm is None and sm is None:
            continue
        path = os.path.join(capture_dir, name)
        if not os.path.isfile(path):
            continue
        try:
            ts = ts_of(rm or sm)
        except ValueError:
            continue
        if ts < cutoff:
            continue
        if rm is not None:
            raw = read_capped(path, head, tail)
            mm = MACHINE_RE.search(raw)
            env = mm.group(1) if mm else None
            wl_m = WORKLOAD_RE.search(raw)
            wl_env = wl_m.group(1) if wl_m else None
            sess = session_of_raw(raw)
            if sess is None:
                unattributed += 1
            else:
                ids_by_s8[sess[:SESSION8_CHARS]].add(sess)
            billing_total += 1
            billing = billing_fields_of(raw)
            if billing is None:
                billing = scan_billing_file(path)
            if billing is not None:
                billing_found += 1
                # Envelope workload is exact when present (post-#98); the
                # header's own cc_workload covers pre-#98 captures — same
                # priority as native-consumption.py.
                cron = (wl_env == "cron") if wl_env else (billing["workload"] == "cron")
            else:
                cron = (wl_env == "cron")
            # Key on BOTH paths (#1841): session8, the workspace leaf in the
            # lower case the ledger's cwd_tail carries, `?` when the capture
            # states no workspace.
            ws = workspace_of(raw)
            reqs[(int(rm.group(1)), int(rm.group(2)))].append(
                (ts, {"machine": env or "(direct)", "ws": ws.lower() if ws else UNKNOWN_WORKSPACE,
                      "session": sess[:SESSION8_CHARS] if sess else "unattributed",
                      "sub": billing["sub"] if billing else None,
                      "cron": cron}))
            continue
        resps.append((ts, int(sm.group(1)), int(sm.group(2)),
                      extract_usage(read_capped(path, head, tail))))

    rows = []
    for ts, pid, reqn, usage in resps:
        info = pick_request(reqs.get((pid, reqn)), ts)
        if info is None:
            continue
        rows.append((info, usage))
    stats = {"billing_total": billing_total, "billing_found": billing_found,
             "session8_collisions": sum(1 for ids in ids_by_s8.values() if len(ids) > 1),
             "source": "captures"}
    return rows, unattributed, stats


# --- usage ledger (#1841) -----------------------------------------------------
# `usage-ledger/1` (#1697): one NDJSON line per finished attempt, one file per
# UTC day of the write (`usage-YYYY-MM-DD.ndjson` under `<capture_dir>/usage-ledger/`
# on the hub). Reading it is a few MB of NDJSON instead of a capped read of every
# capture of the window.
SESSION8_CHARS = 8
UNKNOWN_WORKSPACE = "?"
LEDGER_FILE_RE = re.compile(r"^usage-(\d{4}-\d{2}-\d{2})\.ndjson$")
# The two status words of a line that never reached a stream parser (#1841
# arbitration, 27/12): an upstream error answered before the parser has no
# resp-* capture, and a proxy-built answer neither. They are rows — one line
# per attempt — counted apart in the digest: they have no capture counterpart.
NO_CAPTURE_STATUSES = ("upstream_error", "refused_local")
# The capture's own instance: the `# instance=` header line of a resp-* file
# (#662) carries the same `/health` `instanceId` the ledger line publishes.
INSTANCE_RE = re.compile(r"^# instance=(\S+)", re.M)


def ledger_ts(value):
    """An ISO-8601 timestamp of a ledger line, aware UTC, or None."""
    if not isinstance(value, str):
        return None
    try:
        d = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return d.astimezone(timezone.utc) if d.tzinfo else None


def parse_ledger_line(line):
    """(time, row) or None. The window is bounded on `ts_req` (ingestion — the
    instant the capture NAME carries), `ts` when it is absent: like lane-board."""
    try:
        row = json.loads(line)
    except ValueError:
        return None
    if not isinstance(row, dict):
        return None
    t = ledger_ts(row.get("ts_req")) or ledger_ts(row.get("ts"))
    return (t, row) if t is not None else None


def ledger_files(ledger_dir, first_day, last_day):
    """The `usage-YYYY-MM-DD.ndjson` files whose UTC write day falls in
    [first_day, last_day] (both dates), sorted."""
    try:
        names = os.listdir(ledger_dir)
    except OSError:
        return []
    out = []
    for name in names:
        m = LEDGER_FILE_RE.match(name)
        if not m:
            continue
        day = datetime.strptime(m.group(1), "%Y-%m-%d").date()
        if first_day <= day <= last_day:
            out.append(os.path.join(ledger_dir, name))
    out.sort()
    return out


def ledger_earliest(ledger_dir):
    """The first timestamp the ledger holds (first parseable line of the
    earliest file, by day), or None when the directory has no ledger file."""
    try:
        names = sorted(n for n in os.listdir(ledger_dir) if LEDGER_FILE_RE.match(n))
    except OSError:
        return None
    for name in names:
        try:
            with open(os.path.join(ledger_dir, name), encoding="utf-8", errors="replace") as f:
                for line in f:
                    if not line.strip():
                        continue
                    parsed = parse_ledger_line(line)
                    if parsed is not None:
                        return parsed[0]
        except OSError:
            continue
    return None


def read_ledger_window(ledger_dir, cutoff, now):
    """(pairs, meta): pairs = [(t, row)] whose time lies in [cutoff, now]."""
    files = ledger_files(ledger_dir, cutoff.date(), now.date())
    pairs = []
    lines = 0
    malformed = 0
    for path in files:
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                for line in f:
                    if not line.strip():
                        continue
                    lines += 1
                    parsed = parse_ledger_line(line)
                    if parsed is None:
                        malformed += 1
                        continue
                    t, row = parsed
                    if cutoff <= t <= now:
                        pairs.append((t, row))
        except OSError:
            malformed += 1
    pairs.sort(key=lambda p: p[0])
    return pairs, {"files": files, "lines": lines, "malformed": malformed}


# --- the workspace lookup (#1841, the correction the coordinator asked on
# #2060) ----------------------------------------------------------------------
# A ledger row NAMES its capture: `req_n` is the second number of
# `req-<pid>-<n>-<ts>-<src>.json`, and `ts_req` is the instant that name
# carries — `logRequest` stamps both in the same call, so they agree to the
# second. The first version did NOT use that: it walked the window's req-*
# captures in time order and stopped when every session had been seen. On the
# hub's 6 h window of 28/12 that walk opened captures for 879 s without
# finishing — 21 573 req-* to find 6 sessions, because a session whose first
# request is late in the window keeps the walk going to that point (the
# coordinator's review of #2060). The names are now indexed ONCE — one
# listdir, no file opened — and a session is looked up through its own rows.
LOOKUP_ROWS = 3            # rows of one session tried, in time order
LOOKUP_TOLERANCE_S = 120   # a candidate's name may differ from ts_req by this


def index_requests(capture_dir):
    """req_n -> [(ts, name)] of every req-* capture of the directory, by time.

    NAMES ONLY: nothing is opened and nothing is stat'ed. The index is the
    whole point of the lookup — the walk it replaces opened a file per
    candidate capture."""
    by_n = defaultdict(list)
    try:
        names = os.listdir(capture_dir)
    except OSError:
        return by_n
    for name in names:
        if not name.endswith(".json"):
            continue
        rm = REQ_NAME.match(name)
        if rm is None:
            continue
        try:
            ts = ts_of(rm)
        except ValueError:
            continue
        by_n[int(rm.group(2))].append((ts, name))
    for cands in by_n.values():
        cands.sort()
    return by_n


def workspace_lookup(capture_dir, needed_rows, head=HEAD_BYTES, tail=TAIL_BYTES):
    """session8 -> workspace for the ledger rows whose `cwd_tail` is null.

    `needed_rows` maps a session8 to that session's rows IN TIME ORDER:
    [(row time, req_n)]. The first LOOKUP_ROWS rows are tried; for each, the
    req-* capture that carries the SAME NUMBER and the time nearest the row's
    own is opened — a capture is opened because its number matches, never
    because it is next in a walk. The capture that NAMES the session asked
    for decides: its workspace, or nothing when it states none (the row
    stays in the `?` bucket, as before). A capture naming ANOTHER session —
    the same number under another process — is refused; a row with no capture
    is a miss. A session nothing names stays unresolved: never dropped and
    never guessed.

    Returns (found, info): info counts the sessions asked, the ones resolved,
    the captures opened and the ones refused."""
    found = {}
    info = {"sessions": len(needed_rows), "found": 0, "opened": 0, "refused": 0}
    if not needed_rows:
        return found, info
    by_n = index_requests(capture_dir)
    for s8 in sorted(needed_rows):
        for t, rn in needed_rows[s8][:LOOKUP_ROWS]:
            if not isinstance(rn, int):
                continue
            cands = [c for c in by_n.get(rn, ())
                     if abs((c[0] - t).total_seconds()) <= LOOKUP_TOLERANCE_S]
            if not cands:
                continue          # miss: no capture carries that number
            # nearest in time first; the name breaks a tie, so the choice is
            # deterministic.
            cands.sort(key=lambda c: (abs((c[0] - t).total_seconds()), c[1]))
            decided = False
            for _, name in cands:
                path = os.path.join(capture_dir, name)
                try:
                    raw = read_capped(path, head, tail)
                except OSError:
                    continue
                info["opened"] += 1
                sess = session_of_raw(raw)
                if sess is None or sess[:SESSION8_CHARS] != s8:
                    # the same number under another process: refused, never
                    # attributed to the session asked for.
                    info["refused"] += 1
                    continue
                ws = workspace_of(raw)
                if ws:
                    found[s8] = ws.lower()
                    info["found"] += 1
                decided = True     # this capture IS the session: it decides
                break
            if decided:
                break
    return found, info


def ledger_usage(row):
    """The four usage counters of a ledger line, in the rollup's key names. A
    null counter (the line states no usage block) reads 0, never a guess."""
    return {"input_tokens": row.get("in") or 0,
            "output_tokens": row.get("out") or 0,
            "cache_read_input_tokens": row.get("cache_read") or 0,
            "cache_creation_input_tokens": row.get("cache_create") or 0}


def size_unknown_by_status(rows):
    """#2103 -- the lines whose input was never MEASURED, by status.

    A line whose usage never came from the provider states a null input
    (`usage_dims.input_measured`): it weighs 0 in every sum, and it is counted
    apart so a reader sees "cancelled, size unknown" instead of a context that
    was never measured. The lines that never reached a stream parser
    (`NO_CAPTURE_STATUSES`) have no usage frame at all -- they are already
    counted apart as failed attempts, so they are not counted twice here."""
    out = {}
    for row in rows:
        status = row.get("status")
        if status in NO_CAPTURE_STATUSES:
            continue
        if _DIMS.input_measured(row):
            continue
        key = status or "(sans statut)"
        out[key] = out.get(key, 0) + 1
    return out


def collect_from_ledger(capture_dir, hours, ledger_dir=None, head=HEAD_BYTES,
                        tail=TAIL_BYTES, now=None):
    """The rollup rows read from the usage ledger, or (None, reason) when the
    ledger does not cover the window (the caller then reads the captures)."""
    now = now or datetime.now(timezone.utc)
    cutoff = now - timedelta(hours=hours)
    if ledger_dir is None:
        ledger_dir = os.path.join(capture_dir, "usage-ledger")
    earliest = ledger_earliest(ledger_dir)
    if earliest is None:
        return None, "no usage-ledger file under " + ledger_dir
    if earliest > cutoff:
        return None, ("window starts before the first ledger line (%s > %s)"
                      % (earliest.strftime("%Y-%m-%dT%H:%M:%SZ"),
                         cutoff.strftime("%Y-%m-%dT%H:%M:%SZ")))
    pairs, meta = read_ledger_window(ledger_dir, cutoff, now)
    if not pairs:
        return None, "the ledger has no line in the window"
    needed_rows = defaultdict(list)
    for t, row in pairs:
        s8 = row.get("session8")
        if isinstance(s8, str) and s8 and not row.get("cwd_tail"):
            rn = row.get("req_n")
            needed_rows[s8].append((t, rn if isinstance(rn, int) else None))
    wmap, lookup_info = workspace_lookup(capture_dir, needed_rows, head, tail)
    rows = []
    unattributed = 0
    unknown_ws = 0
    failed = {}
    requests = set()
    for _, row in pairs:
        status = row.get("status")
        if status in NO_CAPTURE_STATUSES:
            failed[status] = failed.get(status, 0) + 1
        inst, rn = row.get("instance"), row.get("req_n")
        if isinstance(inst, str) and inst and isinstance(rn, int):
            requests.add((inst, rn))
        s8 = row.get("session8") if isinstance(row.get("session8"), str) and row.get("session8") else None
        if s8 is None:
            unattributed += 1
        cwd = row.get("cwd_tail")
        if isinstance(cwd, str) and cwd:
            ws = cwd
        elif s8 is not None and s8 in wmap:
            ws = wmap[s8]
        else:
            ws = UNKNOWN_WORKSPACE
            unknown_ws += 1
        sub = row.get("subagent")
        info = {"machine": row.get("machine") or "(direct)",
                "ws": ws,
                "session": s8 or "unattributed",
                "sub": sub if isinstance(sub, bool) else None,
                "cron": row.get("workload") == "cron"}
        rows.append((info, ledger_usage(row)))
    stats = {"billing_total": 0, "billing_found": 0,
             "session8_collisions": None,
             "source": "ledger",
             "ledger_rows": len(pairs),
             "ledger_files": len(meta["files"]),
             "ledger_lines": meta["lines"],
             "ledger_malformed": meta["malformed"],
             "workspace_unresolved": unknown_ws,
             "workspace_lookup": lookup_info,
             "ledger_failed": failed,
             # #2103 -- the lines whose input was never measured, by status: they
             # weigh 0 in the sums and are counted apart.
             "ledger_size_unknown": size_unknown_by_status(row for _, row in pairs),
             "ledger_requests": len(requests),
             "ledger_earliest": earliest.strftime("%Y-%m-%dT%H:%M:%SZ")}
    return (rows, unattributed, stats), None


def collect(capture_dir, hours, head=HEAD_BYTES, tail=TAIL_BYTES, ledger_dir=None,
            use_ledger=True, now=None):
    """The snapshot rows: from the usage ledger when it covers the window,
    else from the captures — the digest says which (`stats["source"]`), and a
    fallback carries its reason in `stats["fallback"]`."""
    reason = None
    if use_ledger:
        res, reason = collect_from_ledger(capture_dir, hours, ledger_dir=ledger_dir,
                                          head=head, tail=tail, now=now)
        if res is not None:
            return res
    else:
        reason = "ledger path disabled (--no-ledger)"
    rows, unattributed, stats = collect_captures(capture_dir, hours, head, tail, now=now)
    if reason:
        stats["fallback"] = reason
    return rows, unattributed, stats


# --- the two paths of one window, joined (#1841 acceptance) --------------------
USAGE_KEYS = ("input_tokens", "output_tokens", "cache_read_input_tokens",
              "cache_creation_input_tokens")
# the resp header (instance, parser, extra) closes long before this depth
HEADER_BYTES = 8192


def ledger_detail(pairs):
    """One record per ledger line of the window — the join facts and the four
    counters, nothing else. `measured` says whether the input counters state a
    measurement (#2103): a line whose usage never came from the provider states
    a null input, and it weighs 0."""
    out = []
    for t, row in pairs:
        inst, rn = row.get("instance"), row.get("req_n")
        out.append({"join": (inst, rn) if isinstance(inst, str) and inst and isinstance(rn, int) else None,
                    "attempt": row.get("attempt"), "status": row.get("status"),
                    "ts": t, "usage": ledger_usage(row), "measured": _DIMS.input_measured(row)})
    return out


def capture_detail(capture_dir, cutoff, now, head=HEAD_BYTES, tail=TAIL_BYTES):
    """One record per resp-* capture of the window: its instance (the
    `# instance=` header line), its request number (the name), its end time
    (the name) and the same four counters, read with the same rule."""
    out = []
    for name in os.listdir(capture_dir):
        sm = RESP_NAME.match(name) if name.endswith(".sse") else None
        if sm is None:
            continue
        path = os.path.join(capture_dir, name)
        if not os.path.isfile(path):
            continue
        try:
            ts = ts_of(sm)
        except ValueError:
            continue
        if ts < cutoff or ts > now:
            continue
        raw = read_capped(path, head, tail)
        im = INSTANCE_RE.search(raw[:HEADER_BYTES])
        inst = im.group(1) if im else None
        out.append({"join": (inst, int(sm.group(2))) if inst else None,
                    "attempt": None, "status": None, "ts": ts,
                    "usage": extract_usage(raw)})
    out.sort(key=lambda r: r["ts"])
    return out


def _side(rec, reason):
    return {"instance": (rec["join"] or (None, None))[0], "req_n": (rec["join"] or (None, None))[1],
            "attempt": rec.get("attempt"), "status": rec.get("status"), "reason": reason,
            "usage": rec["usage"]}


def _sum_usage(recs):
    """The four counters summed over records that each carry a `usage` dict."""
    return {k: sum(r["usage"][k] for r in recs) for k in USAGE_KEYS}


def compare_paths(capture_dir, hours, ledger_dir=None, head=HEAD_BYTES, tail=TAIL_BYTES,
                  now=None):
    """Join the two readers of ONE window on `(instance, req_n)`.

    A ledger line that reached a stream parser pairs, in attempt order, with
    the resp captures of the same request in time order. The `ok` pairs must
    carry the same four counters on both paths (`verdict`); every line or
    capture left on one side only is listed with its reason:
      * `upstream_error` / `refused_local` — no capture counterpart;
      * a line that reached a stream parser with no resp capture in the window;
      * a resp capture with no ledger line in the window (a request in flight
        at a relay mode change writes none — #2052; the ledger is bounded on
        `ts_req`, a capture on its end time).
    `(report, None)`, or `(None, reason)` when the ledger does not cover the
    window (there is then nothing to join)."""
    now = now or datetime.now(timezone.utc)
    cutoff = now - timedelta(hours=hours)
    if ledger_dir is None:
        ledger_dir = os.path.join(capture_dir, "usage-ledger")
    earliest = ledger_earliest(ledger_dir)
    if earliest is None:
        return None, "no usage-ledger file under " + ledger_dir
    if earliest > cutoff:
        return None, ("window starts before the first ledger line (%s > %s)"
                      % (earliest.strftime("%Y-%m-%dT%H:%M:%SZ"),
                         cutoff.strftime("%Y-%m-%dT%H:%M:%SZ")))
    pairs, _meta = read_ledger_window(ledger_dir, cutoff, now)
    led = ledger_detail(pairs)
    caps = capture_detail(capture_dir, cutoff, now, head, tail)

    def order(rec):
        a = rec.get("attempt")
        return (a if isinstance(a, int) else 0, rec["ts"])

    by_l, by_c = defaultdict(list), defaultdict(list)
    orphans = 0
    no_instance = 0
    no_capture = {}
    size_unknown = {}
    for r in led:
        if r["join"] is None:
            orphans += 1
            continue
        by_l[r["join"]].append(r)
        if r["status"] in NO_CAPTURE_STATUSES:
            no_capture[r["status"]] = no_capture.get(r["status"], 0) + 1
        elif not r["measured"]:
            # #2103 -- the input was never measured: it weighs 0 and is counted apart
            key = r["status"] or "(sans statut)"
            size_unknown[key] = size_unknown.get(key, 0) + 1
    for r in caps:
        if r["join"] is None:
            # a capture too old to carry the `# instance=` line cannot be
            # joined on (instance, req_n): counted, never paired by number alone
            no_instance += 1
        else:
            by_c[r["join"]].append(r)

    report = {"window_hours": hours, "ledger_lines": len(led),
              "capture_responses": len(caps), "capture_no_instance": no_instance,
              "requests_ledger": len(by_l), "requests_captures": len(by_c),
              "no_capture_counterpart": no_capture, "orphan_lines": orphans,
              "paired": 0, "ok_lines": 0, "ok_equal": 0, "ok_different": [],
              "ok_unmeasured": 0,
              "other_equal": 0, "other_different": 0,
              # #2103 -- the lines whose input was never measured, by status
              "size_unknown": size_unknown,
              "ledger_only": [], "capture_only": []}
    for join in sorted(set(by_l) | set(by_c), key=lambda k: (k[1], k[0])):
        lines = sorted((r for r in by_l.get(join, []) if r["status"] not in NO_CAPTURE_STATUSES),
                       key=order)
        for r in by_l.get(join, []):
            if r["status"] in NO_CAPTURE_STATUSES:
                report["ledger_only"].append(
                    _side(r, "`%s` line: no capture counterpart" % r["status"]))
        resps = by_c.get(join, [])
        for line, resp in zip(lines, resps):
            report["paired"] += 1
            # #2103 -- a line whose input was never measured states null; the
            # capture path publishes the SEED the client was served, so the two
            # paths cannot be compared on the input: `out` is compared alone.
            keys = USAGE_KEYS if line["measured"] else ("output_tokens",)
            same = all(line["usage"][k] == resp["usage"][k] for k in keys)
            if line["status"] == "ok":
                report["ok_lines"] += 1
                if not line["measured"]:
                    report["ok_unmeasured"] += 1
                if same:
                    report["ok_equal"] += 1
                else:
                    report["ok_different"].append(
                        {"instance": join[0], "req_n": join[1], "attempt": line.get("attempt"),
                         "ledger": line["usage"], "capture": resp["usage"]})
            elif same:
                report["other_equal"] += 1
            else:
                report["other_different"] += 1
        for line in lines[len(resps):]:
            report["ledger_only"].append(
                _side(line, "a `%s` line that reached a stream parser, with no resp "
                            "capture in the window" % line["status"]))
        for resp in resps[len(lines):]:
            report["capture_only"].append(
                {"instance": join[0], "req_n": join[1], "attempt": None, "status": None,
                 "reason": "resp capture with no ledger line in the window",
                 "usage": resp["usage"]})
    # what each one-sided side carries: the tokens one path saw and the other
    # did not (#2052 — a request in flight at a relay mode change writes no line)
    for key in ("ledger_only", "capture_only"):
        report[key + "_usage"] = _sum_usage(report[key])
    report["verdict"] = "DIFFERENT" if report["ok_different"] else "EQUAL"
    return report, None


def compare_exit_code(report):
    """The exit of `--compare`: 0 when the joined `ok` lines are equal, 1 as
    soon as one differs (2 is the caller's: nothing to join)."""
    return 0 if report["verdict"] == "EQUAL" else 1


def compare_to_markdown(report):
    ncap = report["no_capture_counterpart"]
    # both statuses named, a zero included: a status left out reads as uncounted
    ncap_txt = ", ".join("%s=%d" % (s, ncap.get(s, 0)) for s in NO_CAPTURE_STATUSES)
    lines = [f"# Live consumption — the two paths of the same {report['window_hours']}h window",
             "",
             f"- ledger lines: **{report['ledger_lines']}** · resp captures: "
             f"**{report['capture_responses']}** · requests `(instance, req_n)`: "
             f"ledger **{report['requests_ledger']}**, captures **{report['requests_captures']}**",
             f"- lines with no capture counterpart: **{sum(ncap.values())}** ({ncap_txt}) — "
             "`upstream_error` / `refused_local` never reach a stream parser, "
             "so they have no capture counterpart"]
    if report["orphan_lines"]:
        lines.append(f"- orphan ledger lines (no request number, never joined): "
                     f"**{report['orphan_lines']}**")
    if report.get("capture_no_instance"):
        lines.append(f"- resp captures with no `# instance=` line (never joined by "
                     f"number alone): **{report['capture_no_instance']}**")
    n_unknown = sum((report.get("size_unknown") or {}).values())
    if n_unknown:
        lines.append(f"- lines with no measured input (weigh 0, counted apart): "
                     f"**{n_unknown}** — cancelled, size unknown: "
                     f"**{(report.get('size_unknown') or {}).get('client_cancel', 0)}**")
    lines += [
        f"- paired lines: **{report['paired']}** — `ok` lines: **{report['ok_lines']}**, "
        f"equal on in / out / cache_read / cache_create: **{report['ok_equal']}**, "
        f"different: **{len(report['ok_different'])}**",
        f"- `ok` lines whose input was never measured (#2103): "
        f"**{report.get('ok_unmeasured', 0)}** — the capture path publishes the seed the "
        f"client was served, so their input is compared on `out` alone",
        f"- other paired lines (`client_cancel`, `broken`): equal "
        f"**{report['other_equal']}**, different **{report['other_different']}**",
        f"- rows on ONE side only — ledger: **{len(report['ledger_only'])}**, "
        f"captures: **{len(report['capture_only'])}**",
    ]
    for title, key in (("ledger", "ledger_only"), ("captures", "capture_only")):
        u = report[key + "_usage"]
        lines.append(f"  - {title} only carry in/out/cache_read/cache_create: "
                     f"{u['input_tokens']}/{u['output_tokens']}/"
                     f"{u['cache_read_input_tokens']}/{u['cache_creation_input_tokens']}")
    for title, key in (("ledger only", "ledger_only"), ("captures only", "capture_only")):
        reasons = {}
        for r in report[key]:
            reasons[r["reason"]] = reasons.get(r["reason"], 0) + 1
        for reason, n in sorted(reasons.items(), key=lambda kv: -kv[1]):
            lines.append(f"  - {n} × _{reason}_")
    for d in report["ok_different"][:20]:
        l, c = d["ledger"], d["capture"]
        lines.append(f"  - DIFFERENT `{d['instance'][:8]}` req_n {d['req_n']} attempt "
                     f"{d['attempt']}: ledger {l['input_tokens']}/{l['output_tokens']}/"
                     f"{l['cache_read_input_tokens']}/{l['cache_creation_input_tokens']} vs "
                     f"capture {c['input_tokens']}/{c['output_tokens']}/"
                     f"{c['cache_read_input_tokens']}/{c['cache_creation_input_tokens']} "
                     "(in/out/cache_read/cache_create)")
    if len(report["ok_different"]) > 20:
        lines.append(f"  - … {len(report['ok_different']) - 20} more")
    caveat = ""
    if report.get("ok_unmeasured"):
        caveat = (" (%d of them state no measured input: their input is compared on `out` alone)"
                  % report["ok_unmeasured"])
    lines += ["", "**VERDICT: %s**%s — the `ok` lines joined on `(instance, req_n)` carry %s "
              "the same four counters on both paths."
              % (report["verdict"], caveat,
                 "exactly" if report["verdict"] == "EQUAL" else "NOT")]
    return "\n".join(lines) + "\n"


def rollup(rows):
    per = defaultdict(lambda: {"n": 0, "in": 0, "out": 0, "cread": 0, "ccre": 0,
                               "main": 0, "subagent": 0, "unknown": 0, "cron": 0})
    for info, u in rows:
        key = f"{info['machine']}:{info['ws']}:{info['session']}"
        r = per[key]
        r["n"] += 1
        r["in"] += u["input_tokens"]
        r["out"] += u["output_tokens"]
        r["cread"] += u["cache_read_input_tokens"]
        r["ccre"] += u["cache_creation_input_tokens"]
        r["main" if info["sub"] is False else
          "subagent" if info["sub"] is True else "unknown"] += 1
        if info["cron"]:
            r["cron"] += 1
    return per


def to_markdown(per, hours, unattributed, stats):
    tot_out = sum(r["out"] for r in per.values())
    tot_n = sum(r["n"] for r in per.values())
    source = stats.get("source", "captures")
    what = "lines (one per attempt)" if source == "ledger" else "responses"
    bt, bf = stats.get("billing_total", 0), stats.get("billing_found", 0)
    rate = f"{100.0 * bf / bt:.1f}%" if bt else "n/a"
    lines = [f"# Live consumption — {hours}h window",
             "",
             f"- sessions/rows: **{len(per)}**  ·  {what}: **{tot_n}**  ·  OUT tokens: **{tot_out:,}**"]
    if source == "ledger":
        failed = stats.get("ledger_failed") or {}
        nfailed = sum(failed.values())
        # both statuses named, a zero included: a status left out reads as uncounted
        by_status = ", ".join("%s=%d" % (s, failed.get(s, 0)) for s in NO_CAPTURE_STATUSES)
        lk = stats.get("workspace_lookup") or {}
        lines += [
            f"- source: **usage ledger** — {stats.get('ledger_rows', tot_n)} line(s) in "
            f"{stats.get('ledger_files', 0)} file(s), first ledger line "
            f"{stats.get('ledger_earliest', 'n/a')}",
            f"- one row per attempt — distinct `(instance, req_n)`: "
            f"**{stats.get('ledger_requests', 0)}**",
            f"- `upstream_error` / `refused_local` lines, apart: **{nfailed}**"
            f" ({by_status}) — they have no capture counterpart",
            f"- rows with no `session8` (counted `unattributed`, never guessed): **{unattributed}**",
            f"- rows with no measured input (weigh 0, counted apart): "
            f"**{sum((stats.get('ledger_size_unknown') or {}).values())}** — cancelled, size unknown: "
            f"**{(stats.get('ledger_size_unknown') or {}).get('client_cancel', 0)}**",
            f"- rows whose workspace stayed unresolved (the `?` bucket): "
            f"**{stats.get('workspace_unresolved', 0)}**",
            f"- workspace lookup — sessions asked: **{lk.get('sessions', 0)}**, "
            f"resolved: **{lk.get('found', 0)}**, captures opened: "
            f"**{lk.get('opened', 0)}** (refused: {lk.get('refused', 0)}) — one "
            f"capture per session, opened by its request number",
        ]
    else:
        lines += [
            "- source: **captures**" + (f" — the ledger fell back: {stats['fallback']}"
                                        if stats.get("fallback") else ""),
            f"- captures with an unparseable `user_id` (counted `unattributed`, never guessed): **{unattributed}**",
            f"- billing header found on **{bf}/{bt}** request captures (**{rate}**) — "
            f"below ~100% means the header fell outside both capped windows and "
            f"needed the chunked scan (or was not found at all)",
            f"- session8-collisions={stats.get('session8_collisions', 0)} — `session8` "
            f"prefixes covering more than one 12-character id (a declared limit)",
        ]
    lines += ["",
              "| machine:workspace:session | resp | in | out | cache_read | cache_cre | cron | main/sub/unk |",
              "|---|---:|---:|---:|---:|---:|---:|---|"]
    for key in sorted(per, key=lambda k: -per[k]["out"])[:40]:
        r = per[key]
        lines.append(f"| {key} | {r['n']} | {r['in']:,} | {r['out']:,} | "
                     f"{r['cread']:,} | {r['ccre']:,} | {r['cron']} | "
                     f"{r['main']}/{r['subagent']}/{r['unknown']} |")
    if len(per) > 40:
        lines.append(f"\n_top 40 of {len(per)} sessions shown, ordered by OUT tokens._")
    return "\n".join(lines) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("capture_dir", nargs="?", default=r"D:\claudish-captures")
    ap.add_argument("--hours", type=float, default=3.0)
    ap.add_argument("--json", dest="json_out")
    ap.add_argument("--md", dest="md_out")
    ap.add_argument("--ledger-dir", dest="ledger_dir",
                    help="usage-ledger directory (default: <capture_dir>/usage-ledger)")
    ap.add_argument("--no-ledger", action="store_true",
                    help="read the captures even when the ledger covers the window")
    ap.add_argument("--compare", action="store_true",
                    help="join the two paths of the window on (instance, req_n): the `ok` "
                         "lines must carry the same four counters on both; exit 1 when they "
                         "differ, 2 when the ledger does not cover the window")
    args = ap.parse_args(argv)
    if args.compare:
        report, reason = compare_paths(args.capture_dir, args.hours,
                                       ledger_dir=args.ledger_dir)
        if report is None:
            print("# Live consumption — the two paths cannot be joined\n\n- %s" % reason)
            return 2
        md = compare_to_markdown(report)
        print(md)
        if args.json_out:
            with open(args.json_out, "w", encoding="utf-8") as f:
                json.dump(report, f, indent=2, sort_keys=True, default=str)
        if args.md_out:
            with open(args.md_out, "w", encoding="utf-8") as f:
                f.write(md)
        return compare_exit_code(report)
    rows, unattributed, stats = collect(args.capture_dir, args.hours,
                                        ledger_dir=args.ledger_dir,
                                        use_ledger=not args.no_ledger)
    per = rollup(rows)
    md = to_markdown(per, args.hours, unattributed, stats)
    print(md)
    if args.json_out:
        out = {"hours": args.hours, "unattributed": unattributed,
               "billing_total": stats["billing_total"],
               "billing_found": stats["billing_found"],
               "source": stats.get("source", "captures"),
               "sessions": per}
        for k in ("fallback", "session8_collisions", "ledger_rows", "ledger_files",
                  "ledger_failed", "ledger_requests", "workspace_unresolved",
                  "workspace_lookup"):
            if k in stats:
                out[k] = stats[k]
        with open(args.json_out, "w", encoding="utf-8") as f:
            json.dump(out, f, indent=2, sort_keys=True)
    if args.md_out:
        with open(args.md_out, "w", encoding="utf-8") as f:
            f.write(md)
    return 0


if __name__ == "__main__":
    sys.exit(main())
