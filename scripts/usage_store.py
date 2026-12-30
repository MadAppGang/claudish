#!/usr/bin/env python3
"""Incremental SQLite store for `usage-ledger/1` lines -- grain B of #116 (#1698).

LAYERING (#116, resume comment of the 13/12).  L0: the proxy appends one JSON
line per finished upstream attempt to `usage-YYYY-MM-DD.ndjson` (grain A,
#1697); the capture backfill writes the same line with
`source: "backfill-captures"` (grain C, #1699).  This file is L1 (ingest), L2
(the materialised aggregates) and the coverage table; `scripts/usage-query.py`
is L3 (access).  Their output is ingested here unchanged: nothing below knows
who wrote a line.

WHAT A PASS GUARANTEES

  Incremental.  One cursor per file `(file, offset, inode, size, mtime)`, and
  the first bytes of the file.  A pass reads only what was appended since the
  previous one.  A last line without its newline is left for the next pass: a
  truncated line is never parsed, and so never counted.

  Idempotent.  A line is one fact, and the FIRST line met under a key is that
  fact: a later line under the same key is ignored, whatever its bytes.  The
  key is `(instance, req_n, attempt)`.  A null `attempt` is the fact of its
  `(instance, req_n)` -- one request, whose attempt the line does not say.  A
  line whose `instance` or `req_n` is null names no request to share (a
  backfill range without `instanceId`, #1699): the digest of its bytes is its
  key.  Reading a file again from zero -- rotation, truncation, a copy under
  another root -- changes no count.

  Atomic.  Facts, aggregates, coverage, parse errors and cursors are written
  in ONE transaction.  An interrupted pass leaves no trace: no fact without
  its aggregate, no cursor past what was read.

  Whole, per file.  A fact is written with the cursor of its file, never
  without one: a file the pass did not read through to its cursor -- it
  failed midway, or the cursor could not be taken -- leaves what it produced
  to the next pass and counts `files_unreadable` (#1716).  A fact held ahead
  of its cursor is a line the coverage files under `(unknown)`, and keeps
  there: `check` fails at every pass until `rebuild`.

  Never stopped by a bad line.  Unreadable, another version, missing keys, a
  `ts` with no place: counted in `parse_errors` by (hour, source, root) and
  printed by every query.  A file that holds no parseable line files its
  errors under `(none)`: they belong to no hour, every query prints them on a
  line of their own, and `check` does not read that row as a line carrier
  (#1716).  A line is never repaired and a key never invented.

DERIVED, AND CHECKED

  `agg_hour`, `sessions` and `coverage` are materialised views of `requests`.
  `rebuild` recomputes them from the facts; `check` compares them with the
  facts hour by hour and exits non-zero on any difference.

LIMITS, DECLARED

  * The hour of a fact is the hour of `ts` (end of the response), UTC.
  * A line without `session8` is in `agg_hour` and `coverage`, not in
    `sessions`: it has no session.
  * `cwd_tail` is the LAST segment of the working directory (#116): the parent
    of a worktree is not in the line.  Such a leaf joins the class
    `(worktree)` unless `--fold <leaf>=<workspace>` declared the parent
    (scripts/lib/usage_dims.py).
  * Every `*.ndjson` under a root is read: grain C names its own output file.
  * A null `attempt` joins the null-attempt fact of its request, never a fact
    held under a complete key: whether they are the same attempt is not in the
    lines, and nothing is merged that the lines cannot tell apart.
  * A file the pass does not read through to its cursor (locked, vanished,
    refused) is counted in `files_unreadable`, not in `files_read`, and keeps
    no fact from that pass.  Its cursor stays where it was, so the next pass
    reads it again from there: a transient failure heals by itself.
  * `parse_errors` counts the lines that were written and could not be read.
    A line the writer dropped before writing (grain A: bounded queue) is not
    here to be counted.
  * A file whose every line was unreadable has no hour to count its errors
    under: they land under `(none)`, outside every window, and every query
    prints them on a line of their own.  A coverage row that carries errors
    and no line is not compared as a line carrier by `check` -- it holds no
    line to compare (#1716).

Run:
  python scripts/usage_store.py ingest --dir <root> [--dir ...]
      [--backfill-dir <root>] [--fleet m1,m2] [--fold wt-12=claudish]
      [--db ~/.claudish/usage.sqlite] [--json]
  python scripts/usage_store.py rebuild [--db ...]
  python scripts/usage_store.py check [--db ...]

Exit: 0 the pass ran and `check` holds; 1 `check` differs from the facts, or
the store could not be used; 2 the ask is wrong: a declared root is not a
directory (the code argparse gives an argument it refuses), or the OS
refused to list it -- the other roots are read as asked, and the pass is not
green.  A directory below a root whose listing is refused does not fail the
pass: each is said on stderr, and the report counts them.
"""
import argparse
import datetime
import hashlib
import importlib.util
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

SCHEMA_VERSION = "usage-store/1"
DEFAULT_DB = str(Path("~", ".claudish", "usage.sqlite").expanduser())
LEDGER_SUFFIX = ".ndjson"
SOURCES = ("ledger", "backfill-captures")

# `usage-ledger/1`: every key is in every line, null when unknown (#116).
LEDGER_KEYS = (
    "v", "ts", "ts_req", "instance", "req_n", "attempt", "final",
    "machine", "workspace", "cwd_tail", "session8", "device8", "entrypoint",
    "workload", "lane", "inbound_key", "subagent",
    "model_req", "role", "provider", "model_served", "parser", "step", "direction",
    "status", "http", "stop_reason", "closed",
    "in", "cache_read", "cache_create", "out", "ttft_ms", "elapsed_ms", "relay",
)

TOKEN_KEYS = ("in", "cache_read", "cache_create", "out")
TIME_KEYS = ("ttft_ms", "elapsed_ms")
# #2103 -- the two statuses that never reached a stream parser: they have no
# usage frame at all, so they are failed attempts, not unmeasured lines (the
# same split as scripts/live-consumption.py's NO_CAPTURE_STATUSES).
NO_USAGE_FRAME_STATUSES = ("upstream_error", "refused_local")
_INT_KEYS = frozenset(("req_n", "attempt", "step", "http") + TOKEN_KEYS)
_NUM_KEYS = frozenset(TIME_KEYS)
_TYPED_KEYS = tuple(k for k in LEDGER_KEYS if k in _INT_KEYS or k in _NUM_KEYS)
_TYPED_AT = tuple(LEDGER_KEYS.index(k) for k in _TYPED_KEYS)

AGG_DIMS = ("hour", "machine", "workspace", "provider_family", "payer_class",
            "model_served", "role", "workload", "subagent", "status")
AGG_NULL_SUMS = ("in", "cache_read", "cache_create", "out", "ttft_ms_sum", "elapsed_ms_sum")
SESSION_SUMS = ("in", "cache_read", "cache_create", "out")

NO_HOUR = "(none)"
NO_ROOT = "(unknown)"

_CHUNK = 1 << 20
_BATCH = 5000
_HEAD = 512

_FACT_COLS = LEDGER_KEYS + ("source", "file", "ts_hour", "ts_s", "line_hash", "ingest_seq")


class StoreError(Exception):
    """The store cannot be used as asked -- said, never worked around."""


class LineError(Exception):
    """One line that could not be read.  `kind` says why; the pass goes on."""

    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind


def _q(name):
    return '"' + name.replace('"', '""') + '"'


def _k(*values):
    """The canonical key of an aggregate row.

    SQLite does not treat two NULLs as equal in `ON CONFLICT`, and a missing
    `machine` must group with the other missing ones: the key is the JSON of
    the dimension values, where a null is a value like any other.
    """
    return json.dumps(list(values), ensure_ascii=True, separators=(",", ":"))


def _sum_case(col):
    q = '"' + col + '"'
    return ("{q} = CASE WHEN {q} IS NULL AND excluded.{q} IS NULL THEN NULL"
            " ELSE COALESCE({q}, 0) + COALESCE(excluded.{q}, 0) END").format(q=q)


def _ddl():
    fact_cols = []
    for key in LEDGER_KEYS:
        kind = "INTEGER" if key in _INT_KEYS else ("REAL" if key in _NUM_KEYS else "")
        fact_cols.append("  " + _q(key) + (" " + kind if kind else ""))
    fact_cols += [
        '  "source" TEXT NOT NULL',
        '  "file" TEXT NOT NULL',
        '  "ts_hour" TEXT',
        '  "ts_s" INTEGER',
        '  "line_hash" BLOB NOT NULL',
        '  "ingest_seq" INTEGER NOT NULL',
        '  PRIMARY KEY ("instance", "req_n", "attempt")',
        '  UNIQUE ("line_hash")',
    ]
    return [
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        'CREATE TABLE IF NOT EXISTS files ("file" TEXT PRIMARY KEY, root TEXT NOT NULL,'
        ' size INTEGER NOT NULL, mtime REAL NOT NULL, inode INTEGER NOT NULL,'
        ' "offset" INTEGER NOT NULL, head BLOB NOT NULL)',
        "CREATE TABLE IF NOT EXISTS requests (\n" + ",\n".join(fact_cols) + ")",
        'CREATE INDEX IF NOT EXISTS requests_seq ON requests("ingest_seq")',
        'CREATE INDEX IF NOT EXISTS requests_hour ON requests("ts_hour")',
        # A null `attempt` is no licence to count one request twice: among the
        # facts whose `attempt` is null, (instance, req_n) is unique.  A NULL
        # never equals another in a unique index, so a line whose `instance`
        # or `req_n` is null stays out of it: it names no request to share.
        'CREATE UNIQUE INDEX IF NOT EXISTS requests_null_attempt ON requests("instance", "req_n")'
        ' WHERE "attempt" IS NULL',
        "CREATE TABLE IF NOT EXISTS agg_hour (\n  k TEXT PRIMARY KEY,\n  "
        + ",\n  ".join(_AGG_DIMS) + ",\n  n INTEGER NOT NULL,\n  "
        + ",\n  ".join('"%s"' % c for c in AGG_NULL_SUMS) + ")",
        "CREATE INDEX IF NOT EXISTS agg_hour_hour ON agg_hour(hour)",
        'CREATE TABLE IF NOT EXISTS sessions (k TEXT PRIMARY KEY, session8 TEXT, machine TEXT,'
        ' workspace TEXT, first_ts TEXT, last_ts TEXT, first_ts_s INTEGER, last_ts_s INTEGER,'
        ' n INTEGER NOT NULL, "in" INTEGER, cache_read INTEGER, cache_create INTEGER,'
        ' "out" INTEGER, providers TEXT)',
        'CREATE TABLE IF NOT EXISTS parse_errors ("file" TEXT NOT NULL, "offset" INTEGER NOT NULL,'
        ' kind TEXT NOT NULL, hour TEXT, source TEXT NOT NULL, root TEXT NOT NULL,'
        ' PRIMARY KEY ("file", "offset"))',
        "CREATE INDEX IF NOT EXISTS parse_errors_hour ON parse_errors(hour, source, root)",
        "CREATE TABLE IF NOT EXISTS coverage (k TEXT PRIMARY KEY, hour TEXT, source TEXT, root TEXT,"
        ' lines INTEGER NOT NULL, parse_errors INTEGER NOT NULL, first_ts TEXT, last_ts TEXT,'
        " first_ts_s INTEGER, last_ts_s INTEGER, gap_max_s REAL)",
    ]


_AGG_DIMS = tuple(AGG_DIMS)  # the column order of agg_hour: its DDL and its upsert read one list


_INSERT_FACT = ("INSERT OR IGNORE INTO requests (" + ", ".join(_q(c) for c in _FACT_COLS)
                + ") VALUES (" + ",".join("?" * len(_FACT_COLS)) + ")")
_CURSOR_UPSERT = ('INSERT OR REPLACE INTO files ("file", root, size, mtime, inode, "offset", head)'
                  " VALUES (?,?,?,?,?,?,?)")
_UPSERT_AGG = (
    "INSERT INTO agg_hour (k, " + ", ".join(_AGG_DIMS) + ", n, "
    + ", ".join('"%s"' % c for c in AGG_NULL_SUMS) + ")\nVALUES ("
    + ",".join("?" * (1 + len(_AGG_DIMS) + 1 + len(AGG_NULL_SUMS))) + ")\n"
    "ON CONFLICT(k) DO UPDATE SET\n  n = n + excluded.n,\n  "
    + ",\n  ".join(_sum_case(c) for c in AGG_NULL_SUMS))
_UPSERT_SESSION = (
    "INSERT INTO sessions (k, session8, machine, workspace, first_ts, last_ts, first_ts_s,"
    ' last_ts_s, n, "in", cache_read, cache_create, "out", providers)\n'
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)\n"
    "ON CONFLICT(k) DO UPDATE SET\n"
    "  first_ts = CASE WHEN excluded.first_ts_s < sessions.first_ts_s THEN excluded.first_ts"
    " ELSE sessions.first_ts END,\n"
    "  first_ts_s = MIN(excluded.first_ts_s, sessions.first_ts_s),\n"
    "  last_ts = CASE WHEN excluded.last_ts_s > sessions.last_ts_s THEN excluded.last_ts"
    " ELSE sessions.last_ts END,\n"
    "  last_ts_s = MAX(excluded.last_ts_s, sessions.last_ts_s),\n"
    "  n = n + excluded.n,\n  " + ",\n  ".join(_sum_case(c) for c in SESSION_SUMS) + ",\n"
    "  providers = excluded.providers")
_UPSERT_COVERAGE = (
    "INSERT INTO coverage (k, hour, source, root, lines, parse_errors, first_ts, last_ts,"
    " first_ts_s, last_ts_s, gap_max_s)\nVALUES (?,?,?,?,?,0,?,?,?,?,?)\n"
    "ON CONFLICT(k) DO UPDATE SET\n"
    "  lines = lines + excluded.lines,\n"
    "  first_ts = CASE WHEN coverage.first_ts_s IS NULL OR excluded.first_ts_s < coverage.first_ts_s"
    " THEN excluded.first_ts ELSE coverage.first_ts END,\n"
    "  first_ts_s = CASE WHEN coverage.first_ts_s IS NULL OR excluded.first_ts_s < coverage.first_ts_s"
    " THEN excluded.first_ts_s ELSE coverage.first_ts_s END,\n"
    "  last_ts = CASE WHEN coverage.last_ts_s IS NULL OR excluded.last_ts_s > coverage.last_ts_s"
    " THEN excluded.last_ts ELSE coverage.last_ts END,\n"
    "  last_ts_s = CASE WHEN coverage.last_ts_s IS NULL OR excluded.last_ts_s > coverage.last_ts_s"
    " THEN excluded.last_ts_s ELSE coverage.last_ts_s END,\n"
    "  gap_max_s = MAX(COALESCE(coverage.gap_max_s, 0), COALESCE(excluded.gap_max_s, 0),"
    " CASE WHEN coverage.last_ts_s IS NOT NULL THEN MAX(excluded.first_ts_s - coverage.last_ts_s, 0)"
    " ELSE 0 END)")
_INSERT_COVERAGE_BASE = (
    "INSERT OR IGNORE INTO coverage (k, hour, source, root, lines, parse_errors)"
    " VALUES (?,?,?,?,0,0)")
_INSERT_PARSE_ERROR = (
    'INSERT OR IGNORE INTO parse_errors ("file", "offset", kind, hour, source, root)'
    " VALUES (?,?,?,?,?,?)")


# --- reading one line ---------------------------------------------------------

def parse_ts(ts):
    """ISO 8601 -> (epoch seconds, the UTC hour 'YYYY-MM-DDTHH'), or (None, None).

    A stamp without an offset is read as UTC: the schema writes UTC.  What does
    not parse has no place, and a line without a place is not a fact.
    """
    if not isinstance(ts, str) or not ts.strip():
        return None, None
    text = ts.strip()
    if text[-1] in "Zz":
        text = text[:-1] + "+00:00"
    try:
        moment = datetime.datetime.fromisoformat(text)
    except ValueError:
        return None, None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    moment = moment.astimezone(datetime.timezone.utc)
    return int(moment.timestamp()), moment.strftime("%Y-%m-%dT%H")


def _value(key, value):
    """The value as the store can hold it.  A number that is not one is NULL."""
    if value is None:
        return None
    if key in _INT_KEYS or key in _NUM_KEYS:
        if isinstance(value, bool):
            return None
        if isinstance(value, int):
            return value
        if isinstance(value, float):
            if value.is_integer():
                return int(value)
            return value if key in _NUM_KEYS else None
        if isinstance(value, str) and value.strip().lstrip("-").isdigit():
            return int(value)
        return None
    if isinstance(value, (dict, list)):
        return json.dumps(value, separators=(",", ":"), ensure_ascii=True)
    return value


def parse_line(raw, default_source):
    """ONE complete line -> (row, hour, ts_s, digest, coerced), or LineError.

    `row` carries the line's 35 keys as read, then `source`; the caller adds
    the columns it owns.  Nothing is repaired: another version, a missing key,
    a source that is not one of the two, a `ts` with no place -- each is said
    and the line is left out.  `digest` is of the line's bytes: a line met
    twice is one fact.  `coerced` counts the values that were not numbers.
    """
    body = raw.strip(b"\xef\xbb\xbf \t\r\n")
    if not body:
        raise LineError("empty")
    try:
        obj = json.loads(body.decode("utf-8", errors="replace"))
    except ValueError:
        raise LineError("not-json") from None
    if not isinstance(obj, dict):
        raise LineError("not-object")
    version = obj.get("v")
    if isinstance(version, bool) or version != 1:
        raise LineError("bad-version")
    if any(key not in obj for key in LEDGER_KEYS):
        raise LineError("missing-keys")
    source = obj.get("source")
    if source is None:
        source = default_source
    if source not in SOURCES:
        raise LineError("bad-source")
    ts_s, hour = parse_ts(obj["ts"])
    if hour is None:
        raise LineError("bad-ts")
    row = [_value(key, obj[key]) for key in LEDGER_KEYS]
    row.append(source)
    coerced = sum(1 for key, at in zip(_TYPED_KEYS, _TYPED_AT) if obj[key] is not None and row[at] is None)
    return row, hour, ts_s, hashlib.sha1(body).digest(), coerced


def _complete_lines(fh, start, state):
    """(offset, raw bytes) for every line that ends with a newline, from `start`.

    A last line without its newline is NOT yielded: `state["tail"]` holds its
    bytes and `state["offset"]` the position after the last complete line.
    """
    fh.seek(start)                     # the file was opened at its first byte
    pos = start
    tail = b""
    while True:
        chunk = fh.read(_CHUNK)
        if not chunk:
            state["offset"] = pos
            state["tail"] = tail
            return
        data = tail + chunk
        cut = data.rfind(b"\n")
        if cut < 0:
            tail = data
            continue
        for raw in data[:cut].split(b"\n"):
            pos += len(raw) + 1
            yield pos, raw
        tail = data[cut + 1:]


def _plan(roots, source):
    """([(path, root, source)], [the roots that are not directories],
    [the roots whose listing the OS refused], [the other directories refused]).

    A refusal is `(path, why)`.  os.walk hands a listing it could not do to
    `onerror` and walks on: without one, nothing under it is planned and
    nothing is said (#1716).
    """
    plans, missing, refused_roots, refused_dirs = [], [], [], []
    for root in roots:
        root_abs = os.path.abspath(root)
        if not os.path.isdir(root_abs):
            missing.append(root)
            continue

        def onerror(exc, here=root_abs, as_root=refused_roots, below=refused_dirs):
            listed = os.path.normcase(os.path.abspath(exc.filename or ""))
            (as_root if listed == os.path.normcase(here) else below).append(
                (exc.filename, exc.strerror or str(exc)))

        # A refused directory must never silently disappear from the plan.
        for dirpath, dirnames, filenames in os.walk(root_abs, onerror=onerror):
            dirnames.sort()
            for name in sorted(filenames):
                if name.endswith(LEDGER_SUFFIX):
                    plans.append((os.path.join(dirpath, name), root_abs, source))
    plans.sort()
    return plans, missing, refused_roots, refused_dirs


def hours_between(since, until):
    """The hours of [since, until), both 'YYYY-MM-DDTHH'."""
    first = datetime.datetime.strptime(since, "%Y-%m-%dT%H")
    last = datetime.datetime.strptime(until, "%Y-%m-%dT%H")
    out = []
    while first < last:
        out.append(first.strftime("%Y-%m-%dT%H"))
        first += datetime.timedelta(hours=1)
    return out


def _add(acc, at, value):
    if value is not None:
        acc[at] = value if acc[at] is None else acc[at] + value


def _same(x, y):
    if x is None or y is None:
        return x is None and y is None
    return abs(x - y) <= 1e-6 * max(1.0, abs(x), abs(y))


def _compare(facts, derived, names):
    """[(key, what differs)] -- the first differing measure of each key."""
    out = []
    for key in sorted(set(facts) | set(derived)):
        f, d = facts.get(key), derived.get(key)
        if f is None or d is None:
            out.append((key, "present in the %s only" % ("aggregate" if f is None else "facts")))
            continue
        for at, name in enumerate(names):
            if not _same(f[at], d[at]):
                out.append((key, "%s: facts %s, aggregate %s" % (name, f[at], d[at])))
                break
    return out


# --- the normalisations -------------------------------------------------------

_DIMS = None


def _dims():
    """scripts/lib/usage_dims.py -- one copy, the only place of the normalisations."""
    global _DIMS
    if _DIMS is None:
        spec = importlib.util.spec_from_file_location(
            "usage_dims", Path(__file__).resolve().parent / "lib" / "usage_dims.py")
        _DIMS = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_DIMS)
    return _DIMS


# --- the BLIND line -----------------------------------------------------------

# The unknown is named, never read as "no traffic" -- the rule the capture
# readers hold (scripts/lib/blind_spot.py, #933).  The CAUSES are the ledger's
# own: a ledger has no outage archive to reconcile.  A machine with no line is
# one whose root is not among the roots this store ingests, or whose proxy
# does not write the ledger yet (grain A, #1697).
LEDGER_BLIND_TEXT = ('no ledger line from {machine} in this window: not "no traffic"'
                     ' (the root holding its ledger is not ingested here,'
                     ' or its proxy does not write the ledger yet)')


def blind_text(machine):
    """The BLIND line of a machine: `LEDGER_BLIND_TEXT`, the machine named."""
    return LEDGER_BLIND_TEXT.format(machine=machine)


# --- deriving the aggregates from the facts -----------------------------------

def _update_aggregates(conn, since_seq, fold):
    """Fold the facts newer than `since_seq` into agg_hour and sessions."""
    dims = _dims()
    family_of, workspace_of, role_of, payer_of = dims.provider_family, dims.workspace, dims.role, dims.payer_class
    agg, ses = {}, {}
    cur = conn.cursor()
    cur.row_factory = None
    cur.execute(
        'SELECT "ts_hour", "machine", "workspace", "cwd_tail", "provider", "model_served", "parser",'
        ' "role", "model_req", "workload", "subagent", "status", "session8", "ts", "ts_s",'
        ' "in", "cache_read", "cache_create", "out", "ttft_ms", "elapsed_ms"'
        ' FROM requests WHERE "ingest_seq" > ?', (since_seq,))
    while True:
        rows = cur.fetchmany(20000)
        if not rows:
            break
        for (hour, machine, ws_raw, cwd_tail, provider, model_served, parser, role_raw,
             model_req, workload, subagent, status, session8, ts, ts_s,
             n_in, c_read, c_create, n_out, ttft, elapsed) in rows:
            family = family_of(provider, model_served, parser)
            ws = workspace_of(ws_raw, cwd_tail, fold)
            by = (hour, machine, ws, family, payer_of(family, provider), model_served,
                  role_of(role_raw, model_req), workload, subagent, status)
            a = agg.get(by)
            if a is None:
                agg[by] = a = [0, None, None, None, None, None, None]
            a[0] += 1
            _add(a, 1, n_in)
            _add(a, 2, c_read)
            _add(a, 3, c_create)
            _add(a, 4, n_out)
            _add(a, 5, ttft)
            _add(a, 6, elapsed)
            if session8:
                skey = (session8, machine, ws)
                s = ses.get(skey)
                if s is None:
                    ses[skey] = s = [ts_s, ts, ts_s, ts, 0, None, None, None, None, set()]
                if ts_s < s[0]:
                    s[0], s[1] = ts_s, ts
                if ts_s > s[2]:
                    s[2], s[3] = ts_s, ts
                s[4] += 1
                _add(s, 5, n_in)
                _add(s, 6, c_read)
                _add(s, 7, c_create)
                _add(s, 8, n_out)
                s[9].add(family)
    conn.executemany(_UPSERT_AGG, [(_k(*by),) + by + tuple(a) for by, a in agg.items()])
    if not ses:
        return
    keys = list(ses)
    stored = {}
    for at in range(0, len(keys), 500):
        chunk = keys[at:at + 500]
        for row in conn.execute("SELECT k, providers FROM sessions WHERE k IN ("
                                + ",".join("?" * len(chunk)) + ")", [_k(*k) for k in chunk]):
            stored[row[0]] = set(json.loads(row[1])) if row[1] else set()
    rows = []
    for skey, s in ses.items():
        s[9] |= stored.get(_k(*skey), set())
        rows.append((_k(*skey), skey[0], skey[1], skey[2], s[1], s[3], s[0], s[2],
                      s[4], s[5], s[6], s[7], s[8], json.dumps(sorted(s[9]), ensure_ascii=True)))
    conn.executemany(_UPSERT_SESSION, rows)


def _update_coverage_lines(conn, since_seq):
    """Fold the facts newer than `since_seq` into coverage (the lines it holds)."""
    groups = {}
    cur = conn.cursor()
    cur.row_factory = None
    cur.execute(
        'SELECT r."ts_hour", r."source", f."root", r."ts", r."ts_s" FROM requests r'
        ' LEFT JOIN files f ON f."file" = r."file" WHERE r."ingest_seq" > ?', (since_seq,))
    while True:
        rows = cur.fetchmany(20000)
        if not rows:
            break
        for hour, source, root, ts, ts_s in rows:
            root = root or NO_ROOT          # a fact whose file has no cursor row
            g = groups.get((hour, source, root))
            if g is None:
                g = groups[(hour, source, root)] = [0, None, None, None, None, []]
            g[0] += 1
            if g[1] is None or ts_s < g[1]:
                g[1], g[2] = ts_s, ts
            if g[3] is None or ts_s > g[3]:
                g[3], g[4] = ts_s, ts
            g[5].append(ts_s)
    rows = []
    for (hour, source, root), g in groups.items():
        stamps = g[5]
        stamps.sort()
        gap = max((b - a for a, b in zip(stamps, stamps[1:])), default=0)
        rows.append((_k(hour, source, root), hour, source, root, len(stamps),
                     g[2], g[4], g[1], g[3], gap))
    conn.executemany(_UPSERT_COVERAGE, rows)


def _sync_coverage_errors(conn):
    """coverage.parse_errors is a COUNT over parse_errors, never a running sum."""
    groups = conn.execute("SELECT DISTINCT hour, source, root FROM parse_errors").fetchall()
    if not groups:
        return
    conn.executemany(_INSERT_COVERAGE_BASE, [(_k(g[0], g[1], g[2]), g[0], g[1], g[2]) for g in groups])
    conn.execute(
        "UPDATE coverage SET parse_errors = ("
        " SELECT COUNT(*) FROM parse_errors p"
        " WHERE p.hour = coverage.hour AND p.source = coverage.source AND p.root = coverage.root)"
        " WHERE (hour, source, root) IN (SELECT hour, source, root FROM parse_errors)")


# --- the store ----------------------------------------------------------------

def meta_get(conn, key, default=None):
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return default if row is None else json.loads(row[0])


class UsageStore:
    def __init__(self, path):
        self.path = os.path.abspath(path)
        parent = os.path.dirname(self.path)
        if parent and not os.path.isdir(parent):
            os.makedirs(parent, exist_ok=True)
        self.conn = sqlite3.connect(self.path, timeout=30.0, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA busy_timeout = 30000")
        self.conn.execute("PRAGMA cache_size = -65536")
        for statement in _ddl():
            try:
                self.conn.execute(statement)
            except sqlite3.IntegrityError as exc:
                self.conn.close()          # the store is not opened: no handle is left behind
                if 'requests_null_attempt' not in statement:
                    raise
                # A store written before this index can hold two null-attempt
                # facts for one request.  The lines cannot tell them apart, so
                # nothing is merged here: the store is said to be old.
                raise StoreError("store predates the partial unique index; it needs rebuild") from exc
        schema = meta_get(self.conn, "schema")
        if schema is None:
            self.conn.execute("INSERT INTO meta (key, value) VALUES ('schema', ?)", (json.dumps(SCHEMA_VERSION),))
        elif schema != SCHEMA_VERSION:
            raise StoreError("store %s was written by %s, this reader is %s: build a new store"
                             " from the ledger files" % (self.path, schema, SCHEMA_VERSION))

    def close(self):
        self.conn.close()

    def _resume_offset(self, key, stat):
        """Where to resume `key`, or 0 to read it again from its first byte."""
        row = self.conn.execute('SELECT "offset", inode, head FROM files WHERE "file" = ?', (key,)).fetchone()
        if row is None:
            return 0
        resume = int(row["offset"])
        if stat.st_size < resume or (stat.st_ino and row["inode"] and stat.st_ino != row["inode"]):
            return 0                        # truncated, or another file under the same name
        if resume > 0:
            with open(key, "rb") as fh:
                fh.seek(resume - 1)
                if fh.read(1) != b"\n":
                    return 0                # the boundary moved: not the same bytes
                head = bytes(row["head"])
                if head:
                    fh.seek(0)
                    if fh.read(len(head)) != head:
                        return 0            # same length, other content
        return resume

    def ingest(self, dirs=(), backfill_dirs=(), fleet=None, fold=None, hook=None):
        """One pass, ONE transaction.  Returns what the pass did.

        `files_read` counts the files read to their end AND kept;
        `files_unreadable` the files the pass did not read through (locked,
        vanished, refused).  Their cursor is left where it was and the pass
        keeps nothing they produced: the next pass reads them, whole.
        `refused_roots` and `refused_dirs` name the directories the OS would
        not list, as `(path, why)`.

        `hook(stage)` is called after 'facts', 'aggregates' and 'coverage':
        the place where a pin interrupts the pass.
        """
        t0 = time.perf_counter()
        st = {"files_seen": 0, "files_read": 0, "files_unreadable": 0, "lines_read": 0,
              "facts_new": 0, "dup_ignored": 0, "parse_errors": 0, "partial_pending": 0,
              "coerced": 0, "bytes_read": 0, "missing_roots": [], "elapsed_ms": 0}
        plans, missing, refused_roots, refused_dirs = _plan(dirs, SOURCES[0])
        more, missing_more, roots_more, dirs_more = _plan(backfill_dirs, SOURCES[1])
        plans += more
        st["missing_roots"] = missing + missing_more
        st["refused_roots"] = refused_roots + roots_more
        st["refused_dirs"] = refused_dirs + dirs_more
        for path, why in st["refused_roots"] + st["refused_dirs"]:
            print("usage_store: cannot list directory: %s: %s" % (path, why), file=sys.stderr)
        fold_all = dict(meta_get(self.conn, "fold", {}))
        if fold:
            fold_all.update(fold)
        conn = self.conn
        conn.execute("BEGIN IMMEDIATE")
        try:
            before = conn.execute('SELECT COALESCE(MAX("ingest_seq"), 0) FROM requests').fetchone()[0]
            seq = before
            batch, errors = [], []

            def flush():
                if batch:
                    conn.executemany(_INSERT_FACT, batch)
                    batch.clear()

            for path, root, default_source in plans:
                st["files_seen"] += 1
                try:
                    stat = os.stat(path)
                except OSError:
                    st["files_unreadable"] += 1
                    continue
                key = os.path.normcase(os.path.abspath(path))
                try:
                    start = self._resume_offset(key, stat)
                except OSError:
                    st["files_unreadable"] += 1
                    continue               # gone between the stat and the open: the next pass reads it
                if start >= stat.st_size:
                    continue               # known to its last byte: neither read nor unreadable
                state = {"offset": start, "tail": b""}
                batch_start, seq_start = len(batch), seq
                file_errors, first_hour, last_hour = [], None, None
                try:
                    with open(path, "rb") as fh:
                        for pos, raw in _complete_lines(fh, start, state):
                            st["lines_read"] += 1
                            try:
                                row, hour, ts_s, digest, coerced = parse_line(raw, default_source)
                            except LineError as exc:
                                file_errors.append((pos, exc.kind, last_hour))
                                continue
                            st["coerced"] += coerced
                            if first_hour is None:
                                first_hour = hour
                            last_hour = hour
                            seq += 1
                            batch.append(tuple(row + [key, hour, ts_s, digest, seq]))
                            st["bytes_read"] += len(raw) + 1
                except OSError:
                    # Unreadable before its last byte.  What was read is NOT
                    # kept: the facts it produced are dropped with the cursor
                    # it did not get, and the next pass reads it again, whole -- a
                    # line is one fact.
                    st["files_unreadable"] += 1
                    del batch[batch_start:]
                    seq = seq_start
                    continue
                offset = state["offset"]
                if state["tail"]:
                    st["partial_pending"] += 1
                try:
                    after = os.stat(path)
                    with open(path, "rb") as fh:
                        head = fh.read(_HEAD)
                except OSError:
                    # Read to its end, but its cursor could not be taken: the
                    # same rule, what it produced is left to the next pass.
                    st["files_unreadable"] += 1
                    del batch[batch_start:]
                    seq = seq_start
                    continue
                if after.st_size < offset:
                    offset = 0                # truncated while it was being read
                conn.execute(_CURSOR_UPSERT, (key, root, int(after.st_size), float(after.st_mtime),
                                              int(after.st_ino), offset, head))
                st["files_read"] += 1      # read to its end AND kept: never counted before the cursor
                for pos, kind, hour in file_errors:
                    errors.append((key, pos, kind, hour or first_hour or NO_HOUR, default_source, root))
            flush()
            if hook:
                hook("facts")
            _update_aggregates(conn, before, fold_all)
            if hook:
                hook("aggregates")
            _update_coverage_lines(conn, before)
            conn.executemany(_INSERT_PARSE_ERROR, errors)
            _sync_coverage_errors(conn)
            if hook:
                hook("coverage")
            if fleet:
                known = set(meta_get(conn, "fleet", []))
                conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('fleet', ?)",
                             (json.dumps(sorted(known | set(fleet))),))
            if fold:
                conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('fold', ?)",
                             (json.dumps(fold_all, sort_keys=True),))
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        st["parse_errors"] = len(errors)
        st["facts_new"] = conn.execute('SELECT COUNT(*) FROM requests WHERE "ingest_seq" > ?', (before,)).fetchone()[0]
        st["dup_ignored"] = seq - before - st["facts_new"]
        st["elapsed_ms"] = int(round((time.perf_counter() - t0) * 1000))
        return st

    def rebuild(self):
        """Recompute the three aggregates from the facts.  Also ONE transaction."""
        conn = self.conn
        conn.execute("BEGIN IMMEDIATE")
        try:
            self._derive()
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise

    def _derive(self):
        """Empty and refill the aggregates from the facts, inside the caller's transaction."""
        conn = self.conn
        for table in ("agg_hour", "sessions", "coverage"):
            conn.execute("DELETE FROM " + table)
        _update_aggregates(conn, -1, meta_get(conn, "fold", {}))
        _update_coverage_lines(conn, -1)
        _sync_coverage_errors(conn)

    def prune(self, before_hour):
        """Drop the facts and parse errors older than `before_hour` ('YYYY-MM-DDTHH').

        The aggregates are recomputed in the same transaction, so `check` holds
        after it.  A line with no hour is kept.  Returns the facts dropped.  The
        freed pages are reused: the file stops growing, it does not shrink.  The
        ledger files are not touched; a file read again from zero gives its old
        facts back until the next prune.
        """
        conn = self.conn
        conn.execute("BEGIN IMMEDIATE")
        try:
            dropped = conn.execute('DELETE FROM requests WHERE "ts_hour" < ?', (before_hour,)).rowcount
            errors = conn.execute("DELETE FROM parse_errors WHERE hour < ? AND hour <> ?",
                                  (before_hour, NO_HOUR)).rowcount
            if dropped or errors:
                self._derive()
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        return dropped

    def check(self):
        """(ok, lines): each aggregate against the facts it derives from."""
        conn = self.conn
        out, ok = [], True

        def say(bad, what, count):
            nonlocal ok
            if bad:
                ok = False
                out.append("%s DIFFERS from the facts on %d key(s):" % (what, len(bad)))
                out.extend("  %s: %s" % item for item in bad[:10])
            else:
                out.append("%s = the facts on %d key(s)" % (what, count))

        measures = ("requests", "in", "cache_read", "cache_create", "out", "ttft_ms", "elapsed_ms")
        facts = {r[0]: r[1:] for r in conn.execute(
            'SELECT "ts_hour", COUNT(*), SUM("in"), SUM("cache_read"), SUM("cache_create"), SUM("out"),'
            ' SUM("ttft_ms"), SUM("elapsed_ms") FROM requests GROUP BY "ts_hour"')}
        aggs = {r[0]: r[1:] for r in conn.execute(
            'SELECT hour, SUM(n), SUM("in"), SUM("cache_read"), SUM("cache_create"), SUM("out"),'
            " SUM(ttft_ms_sum), SUM(elapsed_ms_sum) FROM agg_hour GROUP BY hour")}
        say(_compare(facts, aggs, measures), "agg_hour", len(facts))

        dims = _dims()
        facts = {}
        cur = conn.cursor()
        cur.row_factory = None
        cur.execute(
            'SELECT "session8", "machine", "workspace", "cwd_tail", COUNT(*),'
            ' SUM("in"), SUM("cache_read"), SUM("cache_create"), SUM("out")'
            " FROM requests WHERE \"session8\" IS NOT NULL GROUP BY 1, 2, 3, 4")
        for row in cur.fetchall():
            key = _k(row[0], row[1], dims.workspace(row[2], row[3], meta_get(conn, "fold", {})))
            acc = facts.get(key)
            if acc is None:
                facts[key] = acc = [0, None, None, None, None]
            for at in range(5):
                _add(acc, at, row[4 + at])
        stored = {r[0]: list(r[1:]) for r in conn.execute(
            'SELECT k, n, "in", cache_read, cache_create, "out" FROM sessions')}
        say(_compare(facts, stored, ("requests", "in", "cache_read", "cache_create", "out")),
            "sessions", len(facts))

        facts = {(r[0], r[1], r[2] or NO_ROOT): [r[3]] for r in conn.execute(
            'SELECT r."ts_hour", r."source", f."root", COUNT(*) FROM requests r'
            ' LEFT JOIN files f ON f."file" = r."file" GROUP BY 1, 2, 3')}
        # A coverage row that carries errors and no line is not a line carrier:
        # the errors of a file with no parseable line belong to no hour (#1716).
        stored = {(r[0], r[1], r[2]): [r[3]] for r in conn.execute(
            "SELECT hour, source, root, SUM(lines) FROM coverage"
            " WHERE lines > 0 OR parse_errors = 0 GROUP BY 1, 2, 3")}
        say(_compare(facts, stored, ("lines",)), "coverage", len(facts))

        counted = conn.execute("SELECT COUNT(*) FROM parse_errors").fetchone()[0]
        held = conn.execute("SELECT COALESCE(SUM(parse_errors), 0) FROM coverage").fetchone()[0]
        if counted != held:
            ok = False
            out.append("parse_errors: %d counted, %d held by coverage" % (counted, held))
        else:
            out.append("coverage holds the %d parse error(s) counted" % counted)

        # #2103 -- the lines whose input was never MEASURED (the usage never came
        # from the provider -- the same rule as usage_dims.input_measured, asked
        # here in SQL). They weigh 0 in every sum: a null is not a number. They
        # are counted apart here, by status, so a reader sees "cancelled, size
        # unknown" instead of a context that was never measured. The two
        # statuses that never reached a stream parser have no usage frame at
        # all: they are failed attempts, not unmeasured lines.
        unknown = {status or "(no status)": n for status, n in conn.execute(
            'SELECT status, COUNT(*) FROM requests WHERE "in" IS NULL AND cache_read IS NULL'
            ' AND cache_create IS NULL AND status NOT IN (?, ?) GROUP BY status',
            NO_USAGE_FRAME_STATUSES)}
        by_status = ", ".join("%s=%d" % (s, n) for s, n in sorted(unknown.items()))
        out.append("lines with no measured input (weigh 0, counted apart): %d — cancelled, size unknown: %d (%s)"
                   % (sum(unknown.values()), unknown.get("client_cancel", 0), by_status))
        return ok, out


def coverage_summary(conn, since, until):
    """What the window holds and what it cannot show -- every answer carries it."""
    payload = {"since": since, "until": until, "lines": 0, "parse_errors": 0,
               "first_ts": None, "last_ts": None, "gap_max_s": None,
               "fleet": None, "sources": [], "no_hour": [], "blind": []}
    hours = hours_between(since, until)
    groups = {}
    for hour, source, root, lines, errors, first_s, last_s, first_ts, last_ts, gap in conn.execute(
            "SELECT hour, source, root, lines, parse_errors, first_ts_s, last_ts_s, first_ts,"
            " last_ts, gap_max_s FROM coverage WHERE hour >= ? AND hour < ? ORDER BY source, root, hour",
            (since, until)):
        g = groups.get((source, root))
        if g is None:
            g = groups[(source, root)] = {"lines": 0, "parse_errors": 0, "first_s": None, "last_s": None,
                                          "first_ts": None, "last_ts": None, "gap": 0, "hours": []}
        g["lines"] += lines
        g["parse_errors"] += errors
        if lines and first_s is not None:
            g["hours"].append(hour)
            if g["first_s"] is None or first_s < g["first_s"]:
                g["first_s"], g["first_ts"] = first_s, first_ts
            if g["last_s"] is None or last_s > g["last_s"]:
                g["last_s"], g["last_ts"] = last_s, last_ts
            g["gap"] = max(g["gap"], gap or 0)
    # the silence between two hours that both hold a line
    previous = {}
    for source, root, first_s, last_s in conn.execute(
            "SELECT source, root, first_ts_s, last_ts_s FROM coverage"
            " WHERE hour >= ? AND hour < ? AND lines > 0 ORDER BY hour", (since, until)):
        before = previous.get((source, root))
        if before is not None and first_s is not None:
            groups[(source, root)]["gap"] = max(groups[(source, root)]["gap"], first_s - before)
        previous[(source, root)] = last_s
    first_s_all, last_s_all = None, None
    for (source, root), g in sorted(groups.items()):
        with_line = set(g["hours"])
        without = [h for h in hours if h not in with_line]
        payload["sources"].append({
            "source": source, "root": root, "lines": g["lines"], "parse_errors": g["parse_errors"],
            "first_ts": g["first_ts"], "last_ts": g["last_ts"], "gap_max_s": g["gap"] or None,
            "hours_without_line": len(without), "first_hours_without_line": without[:5]})
        payload["lines"] += g["lines"]
        payload["parse_errors"] += g["parse_errors"]
        if g["first_s"] is not None and (first_s_all is None or g["first_s"] < first_s_all):
            first_s_all, payload["first_ts"] = g["first_s"], g["first_ts"]
        if g["last_s"] is not None and (last_s_all is None or g["last_s"] > last_s_all):
            last_s_all, payload["last_ts"] = g["last_s"], g["last_ts"]
        if g["gap"]:
            payload["gap_max_s"] = max(payload["gap_max_s"] or 0, g["gap"])
    # errors held by a row of no hour (a file whose every line was unreadable):
    # they fall outside every window, and every answer still prints them (#1716).
    for source, root, errors in conn.execute(
            "SELECT source, root, parse_errors FROM coverage WHERE hour = ? AND parse_errors > 0"
            " ORDER BY source, root", (NO_HOUR,)):
        payload["no_hour"].append({"source": source, "root": root, "parse_errors": errors})
        payload["parse_errors"] += errors
    fleet = meta_get(conn, "fleet")
    if fleet is not None:
        payload["fleet"] = list(fleet)
        seen = {r[0] for r in conn.execute(
            'SELECT DISTINCT "machine" FROM agg_hour WHERE hour >= ? AND hour < ?', (since, until))}
        payload["blind"] = [{"machine": m, "reason": blind_text(m)} for m in fleet if m not in seen]
    return payload


# --- the command --------------------------------------------------------------

def _db_argument(parser):
    parser.add_argument("--db", default=DEFAULT_DB, metavar="STORE",
                        help="the store file (default ~/.claudish/usage.sqlite)")


def _parse_fold(items):
    fold = {}
    for item in items:
        leaf, sep, parent = item.partition("=")
        if not sep or not leaf.strip() or not parent.strip():
            raise ValueError("--fold expects LEAF=WORKSPACE, got %r" % item)
        fold[leaf.strip()] = parent.strip()
    return fold


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="usage_store.py",
        description="Incremental store for usage-ledger/1 lines (#1698): ingest, rebuild, check.")
    sub = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")
    ingest = sub.add_parser("ingest", help="read what was appended since the previous pass;"
                                            " exit 2 on a root that is not a directory or cannot be listed")
    _db_argument(ingest)
    ingest.add_argument("--dir", action="append", default=[], metavar="ROOT",
                        help="a root holding the proxy's usage-*.ndjson lines (repeatable)")
    ingest.add_argument("--backfill-dir", action="append", default=[], metavar="ROOT",
                        help="a root holding scripts/usage-backfill-captures.py output (repeatable)")
    ingest.add_argument("--fleet", default="", metavar="M1,M2",
                        help="the machines of the fleet: stored, so that a query can name the ones it cannot see")
    ingest.add_argument("--fold", action="append", default=[], metavar="LEAF=WORKSPACE",
                        help="declare the workspace a worktree leaf belongs to (repeatable)")
    ingest.add_argument("--json", action="store_true", help="print the pass as JSON")
    rebuild = sub.add_parser("rebuild", help="recompute the aggregates and the coverage from the facts")
    _db_argument(rebuild)
    check = sub.add_parser("check", help="compare the aggregates with the facts; exit 1 on any difference")
    _db_argument(check)
    args = parser.parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    try:
        fold = _parse_fold(args.fold) if args.command == "ingest" else None
    except ValueError as exc:
        parser.error(str(exc))
    try:
        store = UsageStore(args.db)
    except StoreError as exc:
        print("usage_store: %s" % exc, file=sys.stderr)
        return 1
    try:
        if args.command == "ingest":
            fleet = [m.strip() for m in args.fleet.split(",") if m.strip()]
            stats = store.ingest(args.dir, args.backfill_dir, fleet=fleet or None, fold=fold)
            ok, lines = store.check()
            if args.json:
                print(json.dumps({"pass": stats, "check": {"ok": ok, "lines": lines}}, indent=2))
            else:
                print("ingest: files %d (read %d, unreadable %d) | lines %d | facts +%d (already known: %d)"
                      " | parse errors %d | partial lines left for the next pass %d"
                      " | values a number could not hold %d | %d ms"
                      % (stats["files_seen"], stats["files_read"], stats["files_unreadable"],
                         stats["lines_read"], stats["facts_new"],
                         stats["dup_ignored"], stats["parse_errors"], stats["partial_pending"],
                         stats["coerced"], stats["elapsed_ms"]))
                if stats["refused_roots"] or stats["refused_dirs"]:
                    print("unreadable directories %d"
                          % (len(stats["refused_roots"]) + len(stats["refused_dirs"])))
                print("\n".join(lines))
            if stats["missing_roots"]:
                print("usage_store: NOT a directory, nothing read there: %s"
                      % ", ".join(stats["missing_roots"]), file=sys.stderr)
            if stats["refused_roots"]:
                return 2            # said above: the other roots were read, the pass is not green
            if stats["missing_roots"]:
                return 2            # the code says it too; the check's lines above keep their say
            return 0 if ok else 1
        if args.command == "rebuild":
            store.rebuild()
        ok, lines = store.check()
        print("\n".join(lines))
        return 0 if ok else 1
    except (StoreError, sqlite3.Error) as exc:
        # sqlite3.Error is "database is locked" when a reader holds the store:
        # said, never an empty pass.
        print("usage_store: %s" % exc, file=sys.stderr)
        return 1
    finally:
        store.close()


if __name__ == "__main__":
    sys.exit(main())
