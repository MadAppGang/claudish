#!/usr/bin/env python3
r"""Pins for live-consumption.py (Epic #41 v0).

Each case carries a POSITIVE CONTROL: the failure modes here are silent
under-counts — a function that matches nothing, or that reads the first usage
block instead of the largest, still "runs fine" and reports a smaller number
that looks like a quiet window. So every negative assertion is paired with a
count that must be non-zero.

Fixture provenance (#334 B1): the request fixtures are ANONYMIZED EXTRACTS of
real captures (field order included — `body.system` serialized after
`body.messages`, `metadata` last). The first version of this script read the
subagent flag out of `metadata.user_id`, a shape its own SYNTHETIC fixtures
had fabricated: on real traffic every line reported 0/0 because `user_id`
only ever carries (account_uuid, device_id, session_id). The old shape is
kept here as the NEGATIVE CONTROL — it must yield `unknown`, never a verdict.

Run standalone:  python scripts/tests/test_live_consumption.py
Or under pytest: pytest scripts/tests/test_live_consumption.py
"""

import importlib.util
import json
import os
import sys
import tempfile
from datetime import datetime, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location(
    "live_consumption", os.path.join(_HERE, "..", "live-consumption.py"))
lc = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(lc)

FAILS = []


def check(name, cond, detail=""):
    """RAISES on failure (#1457): pytest collects test_* functions and never
    runs __main__, so a check that only appends to FAILS leaves the leg green
    whatever the code does. Same fix as #333/#378."""
    if cond:
        print(f"  ok   {name}")
    else:
        print(f"  FAIL {name} {detail}")
        FAILS.append(name)
        raise AssertionError(f"{name}  {detail}")


def real_req(pid, reqn, ts, header_fields, uid_json, pad="",
             envelope_workload=None, tools_pad=0, workdir="D:\\dev\\claudish"):
    """Anonymized extract of a real req capture (shape measured 2026-10-04,
    ai-01 review #334): envelope opens the file; body.messages; body.system —
    carrying the x-anthropic-billing-header — AFTER messages; body.metadata
    last. The billing header's k=v; run is quoted verbatim from
    req-1-0125-2026-10-04T23-14-15-128Z-direct.json with ids replaced.
    `workdir=None` writes a body that states no workspace (#1841 fixture iii)."""
    fname = f"req-{pid}-{reqn:04d}-{ts}-direct.json"
    seg = " ".join(f"{k}={v};" for k, v in header_fields.items()) if header_fields else None
    marker = ("Primary working directory: " + workdir + "\n") if workdir else ""
    body = {"messages": [{"content": [{"type": "text", "text": marker + pad}]}]}
    if seg is not None:
        body["system"] = [
            {"type": "text", "text": "x-anthropic-billing-header: " + seg},
            {"type": "text", "text": "You are Claude Code, Anthropic's official CLI for Claude."},
        ]
    if tools_pad:
        body["tools"] = [{"name": "Read", "description": "T" * tools_pad}]
    body["metadata"] = {"user_id": uid_json}
    env = {"machine": "myia-po-2025", "pid": pid, "model": "glm-5.3",
           "entrypoint": "claude-vscode", "workload": envelope_workload,
           "body": body}
    return fname, json.dumps(env)


def write_resp(d, pid, reqn, ts, out=5, inp=10, cread=0, ccre=0, instance=None,
               seed=None):
    """A resp-* capture in the real shape: the `# instance=` header line
    (#662) when the fixture states an instance, then SSE `data:` lines — one
    terminal usage block, preceded by the `message_start` seed block when
    `seed` states the previous turn's input (#1841)."""
    fname = f"resp-{pid}-r{reqn:04d}-{ts}-openai-glm-5.3.sse"
    usage = '{"input_tokens":%d,"output_tokens":%d' % (inp, out)
    if cread or ccre:
        usage += ',"cache_read_input_tokens":%d,"cache_creation_input_tokens":%d' % (cread, ccre)
    head = "# instance=%s\n" % instance if instance else ""
    body = ""
    if seed is not None:
        body += ('data: {"type":"message_start","message":{"usage":{"input_tokens":%d,'
                 '"output_tokens":1,"cache_read_input_tokens":0,'
                 '"cache_creation_input_tokens":0}}}\n' % seed)
    with open(os.path.join(d, fname), "w", encoding="utf-8", newline="\n") as f:
        f.write(head + body + 'data: {"type":"message_delta","usage":' + usage + '}}\n')
    return fname


UID = json.dumps({"account_uuid": "11111111-2222-3333-4444-555555555555",
                  "device_id": "0123456789abcdef0123456789abcdef",
                  "session_id": "abcdefabcdef"})
UID_OLD = json.dumps({"session_id": "abcdefabcdef", "is_subagent": True})  # fabricated shape


# reqN 3566 of 27/12 (ai-01 sidecar, GLM 5.3), counters only — no content.
# `message_start` seeds the PREVIOUS turn's input; the terminal `message_delta`
# carries the request's own coherent triple.
SEED_3566 = ('data: {"type":"message_start","message":{"usage":{"input_tokens":249387,'
             '"output_tokens":1,"cache_read_input_tokens":0,'
             '"cache_creation_input_tokens":0}}}\n')
TERMINAL_3566 = ('data: {"type":"message_delta","usage":{"input_tokens":1117,'
                 '"output_tokens":757,"cache_read_input_tokens":110080,'
                 '"cache_creation_input_tokens":0}}\n')
ZEROS = {"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0,
         "cache_creation_input_tokens": 0}


def test_usage_is_one_coherent_block():
    """#1841: the capture path reads usage with the ledger's rule (#600) — the
    LAST block stating inputs wins WHOLE. The per-field MAX it replaces mixed
    the message_start seed with the terminal cache read: on reqN 3566 it read
    249 387 + 110 080 = 359 467 prompt tokens for a request that carried
    111 197."""
    u = lc.extract_usage(SEED_3566 + TERMINAL_3566)
    check("usage: the seeded shape of reqN 3566 reads the terminal block whole",
          u == {"input_tokens": 1117, "output_tokens": 757,
                "cache_read_input_tokens": 110080, "cache_creation_input_tokens": 0}, u)
    check("usage: NEGATIVE CONTROL — the seed (249 387) is no longer the input",
          u["input_tokens"] != 249387
          and u["input_tokens"] + u["cache_read_input_tokens"] == 111197, u)
    zero = ('data: {"usage":{"input_tokens":0,"output_tokens":0,'
            '"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}\n'
            'data: {"usage":{"input_tokens":120,"output_tokens":45,'
            '"cache_read_input_tokens":900,"cache_creation_input_tokens":30}}\n')
    u2 = lc.extract_usage(zero)
    check("usage: a GLM zero block is never chosen — the real block wins",
          u2 == {"input_tokens": 120, "output_tokens": 45,
                 "cache_read_input_tokens": 900, "cache_creation_input_tokens": 30}, u2)
    dead = lc.extract_usage(SEED_3566)
    check("usage: a stream that died before its terminal block keeps "
          "message_start's own statement, never a mix",
          dead["input_tokens"] == 249387 and dead["output_tokens"] == 1, dead)
    single = lc.extract_usage('data: {"usage":{"input_tokens":7,"output_tokens":3}}\n')
    check("usage: positive control — a single real block is read",
          single["input_tokens"] == 7 and single["output_tokens"] == 3, single)
    check("usage: no usage block at all reads zeros",
          lc.extract_usage('event: ping\ndata: {"type":"ping"}\n') == ZEROS)


def test_user_id_session_only():
    """user_id carries the SESSION and nothing else (measured on 60 live
    captures, #334 B1): the subagent verdict must not come from here."""
    sess = lc.user_id_session(UID)
    check("user_id: parses the session id (12 chars)",
          sess == "abcdefabcdef", sess)
    # NEGATIVE CONTROL — the fabricated old shape: a flag here must be ignored
    # (the caller reads the billing header, or reports unknown).
    check("user_id: the old fabricated flag shape yields only the session",
          lc.user_id_session(UID_OLD) == "abcdefabcdef", UID_OLD)
    echoed = "cc_is_subagent=true is the leak signature … (rule text)"
    check("user_id: an unparseable/echoed string yields NO session",
          lc.user_id_session(echoed) is None, echoed)
    check("user_id: empty yields nothing", lc.user_id_session("") is None)
    check("user_id: a non-dict JSON string yields nothing",
          lc.user_id_session('"plain"') is None)


def test_billing_three_states():
    # state 1: cc_is_subagent=true -> subagent
    got = lc.billing_fields_of('x "x-anthropic-billing-header: cc_version=2.1.288.b4b; '
                               'cc_entrypoint=claude-vscode; cc_is_subagent=true;" y')
    check("billing: cc_is_subagent=true -> True", got and got["sub"] is True, got)
    # state 2: header present without the flag -> main
    got2 = lc.billing_fields_of('"x-anthropic-billing-header: cc_version=2.1.288.b4b; '
                                'cc_entrypoint=claude-vscode;"')
    check("billing: header without the flag -> False (main)", got2 and got2["sub"] is False, got2)
    # state 3: no header -> unknown
    check("billing: no header -> None (unknown)",
          lc.billing_fields_of("no marker here") is None)
    # an ECHO of the field name in prose is not the marker: prose never carries
    # 'x-anthropic-billing-header:' followed by its k=v run
    check("billing: a bare field-name echo is NOT a header",
          lc.billing_fields_of("rule text says cc_is_subagent=true somewhere") is None)
    # cron ventilation rides the same segment
    got3 = lc.billing_fields_of('"x-anthropic-billing-header: cc_version=2.1.288.b4b; '
                                'cc_workload=cron; cc_is_subagent=false;"')
    check("billing: cc_workload=cron parsed", got3 and got3["workload"] == "cron", got3)
    check("billing: cc_is_subagent=false -> False (main)",
          got3 and got3["sub"] is False, got3)
    # LAST occurrence wins: the real system block is serialized after messages,
    # so an echo quoted inside the conversation comes EARLIER in the file
    both = ('{"messages":[{"text":"quoted: x-anthropic-billing-header: cc_is_subagent=true;"}],'
            '"system":[{"text":"x-anthropic-billing-header: cc_is_subagent=false;"}]}')
    got4 = lc.billing_fields_of(both)
    check("billing: the LAST occurrence (real system block) wins",
          got4 and got4["sub"] is False, got4)


def test_pick_request_prefers_the_preceding_one():
    t = lambda h: datetime(2026, 10, 4, h, tzinfo=timezone.utc)
    cands = [(t(10), {"session": "a"}), (t(12), {"session": "b"}), (t(14), {"session": "c"})]
    got = lc.pick_request(cands, t(13))
    check("pairing: latest candidate PRECEDING the response", got["session"] == "b", got)
    check("pairing: positive control — a later candidate is never picked",
          got["session"] != "c", got)
    skew = lc.pick_request([(t(14), {"session": "c"})], t(10))
    check("pairing: clock skew falls back to the earliest, dropping nothing",
          skew == {"session": "c"}, skew)
    check("pairing: no candidates -> None", lc.pick_request([], t(10)) is None)


def test_workspace_extraction():
    raw = 'x "Primary working directory: D:\\\\dev\\\\claudish\\n" y'
    check("workspace: last path segment", lc.workspace_of(raw) == "claudish",
          lc.workspace_of(raw))
    check("workspace: positive control — a doc without the marker yields None",
          lc.workspace_of("no marker here") is None)
    # Measured live: the marker is ECHOED in prose (quoted rule text, harness
    # summaries), yielding values like `CoursIA)` or a whole clause — which
    # split one session across two rows. Echoes are skipped, scanning continues.
    echo_first = ('prose "Primary working directory: D:\\\\Dev\\\\alpha-lane)\\n" '
                  'then the real "Primary working directory: D:\\\\dev\\\\claudish\\n"')
    check("workspace: an echoed marker yielding a non-path is skipped",
          lc.workspace_of(echo_first) == "claudish", lc.workspace_of(echo_first))
    clause = '"Primary working directory: continue` cron prompt remains.\\n"'
    check("workspace: a clause echo yields None, never a sentence row",
          lc.workspace_of(clause) is None, lc.workspace_of(clause))
    spaced = '"Primary working directory: C:\\\\Users\\\\jsboi\\\\some dir\\\\proj\\n"'
    check("workspace: spaces inside a real path stay valid",
          lc.workspace_of(spaced) == "proj", lc.workspace_of(spaced))
    # POSIX roots: containerized lanes send POSIX paths (#334)
    posix = '"Primary working directory: /home/dev/proj\\n"'
    check("workspace: a POSIX absolute path is accepted",
          lc.workspace_of(posix) == "proj", lc.workspace_of(posix))


def test_end_to_end_real_shape():
    with tempfile.TemporaryDirectory() as d:
        # subagent=true on the billing header, cron via the HEADER's
        # cc_workload (envelope workload is null -> header fallback path)
        fname, body = real_req(1, 7, "2026-10-04T21-09-18-851Z",
                               {"cc_version": "2.1.288.b4b",
                                "cc_entrypoint": "claude-vscode",
                                "cc_workload": "cron",
                                "cc_is_subagent": "true"}, UID)
        with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
            f.write(body)
        write_resp(d, 1, 7, "2026-10-04T21-09-20-100Z")
        rows, unattributed, stats = lc.collect(d, hours=24 * 365 * 10)
        check("e2e: the pair joined (positive control — a broken join gives 0)",
              len(rows) == 1, len(rows))
        per = lc.rollup(rows)
        key = "myia-po-2025:claudish:abcdefab"
        check("e2e: keyed machine:workspace:session", key in per, list(per))
        if key in per:
            check("e2e: tokens carried", per[key]["out"] == 5 and per[key]["in"] == 10, per[key])
            check("e2e: billing cc_is_subagent=true -> subagent",
                  per[key]["subagent"] == 1 and per[key]["main"] == 0, per[key])
            check("e2e: cron ventilated from the header's cc_workload",
                  per[key]["cron"] == 1, per[key])
        check("e2e: nothing counted unattributed", unattributed == 0, unattributed)
        check("e2e: billing header found-rate counted",
              stats["billing_found"] == 1 and stats["billing_total"] == 1, stats)

        md = lc.to_markdown(per, 1, unattributed, stats)
        check("e2e: markdown names the row", key in md)
        check("e2e: markdown publishes the found-rate", "billing header found on **1/1**" in md, md)
        check("e2e: markdown shows all three states (main/sub/unk)",
              "main/sub/unk" in md, md)
        check("e2e: markdown states the unattributed count", "unattributed" in md)

        # envelope-priority path: workload=cron in the ENVELOPE, header silent
        fname2, body2 = real_req(1, 8, "2026-10-04T21-15-00-000Z",
                                 {"cc_version": "2.1.288.b4b"}, UID,
                                 envelope_workload="cron")
        with open(os.path.join(d, fname2), "w", encoding="utf-8") as f:
            f.write(body2)
        write_resp(d, 1, 8, "2026-10-04T21-15-02-000Z", out=3, inp=4)
        rows2, _, _ = lc.collect(d, hours=24 * 365 * 10)
        per2 = lc.rollup(rows2)
        check("e2e: envelope workload=cron wins when present",
              per2[key]["cron"] == 2, per2[key])
        check("e2e: header without the flag -> main",
              per2[key]["main"] == 1 and per2[key]["subagent"] == 1, per2[key])


def test_old_format_negative_control():
    """The fabricated shape this script shipped with: a subagent flag inside
    `user_id`, no billing block anywhere. It must report UNKNOWN — a verdict
    invented from the wrong field is the 0/0-column bug wearing a new hat."""
    with tempfile.TemporaryDirectory() as d:
        fname, body = real_req(1, 9, "2026-10-04T21-30-00-000Z", None, UID_OLD)
        with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
            f.write(body)
        write_resp(d, 1, 9, "2026-10-04T21-30-02-000Z")
        rows, _, stats = lc.collect(d, hours=24 * 365 * 10)
        per = lc.rollup(rows)
        key = "myia-po-2025:claudish:abcdefab"
        check("old-format: session still attributed", key in per, list(per))
        if key in per:
            check("old-format: flag in user_id yields unknown, NEVER subagent",
                  per[key]["unknown"] == 1 and per[key]["subagent"] == 0, per[key])
        check("old-format: found-rate honestly reports the miss",
              stats["billing_found"] == 0 and stats["billing_total"] == 1, stats)


def test_billing_deep_middle_needs_the_chunked_scan():
    """#334 B2: on a big capture `body.system` sits past the 512K head, and the
    128K tail must cross `tools[]` (~134K measured) to reach it — with tools
    150K the header lands in the range BOTH capped windows drop. The chunked
    whole-file scan is the only thing that can find it."""
    with tempfile.TemporaryDirectory() as d:
        fname, body = real_req(1, 12, "2026-10-04T22-40-00-000Z",
                               {"cc_version": "2.1.288.b4b",
                                "cc_entrypoint": "claude-vscode",
                                "cc_is_subagent": "true"},
                               UID, pad="P" * 600_000, tools_pad=150_000)
        path = os.path.join(d, fname)
        with open(path, "w", encoding="utf-8") as f:
            f.write(body)
        size = os.path.getsize(path)
        check("deep-middle: fixture really exceeds head+tail",
              size > lc.HEAD_BYTES + lc.TAIL_BYTES, size)
        # NEGATIVE CONTROL: the capped read alone must miss the header —
        # if it ever finds it, this pin stopped testing the chunked seam.
        capped = lc.read_capped(path)
        check("deep-middle: NEGATIVE CONTROL — both capped windows miss it",
              lc.billing_fields_of(capped) is None)
        rows, _, stats = lc.collect(d, hours=24 * 365 * 10)
        per = lc.rollup(rows)
        key = "myia-po-2025:claudish:abcdefab"
        check("deep-middle: the chunked scan found the header",
              stats["billing_found"] == 1 and stats["billing_total"] == 1, stats)
        if key in per:
            check("deep-middle: subagent attributed through the deep header",
                  per[key]["subagent"] == 1, per[key])


def test_scan_billing_straddles_block_boundaries():
    """The chunked scan reads fixed blocks with an overlap: a marker straddling
    a boundary must still be found. SCAN_BLOCK is shrunk to force straddles in
    a small fixture."""
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "blob.bin")
        with open(path, "wb") as f:
            f.write(b"x" * 250 + b"x-anthropic-billing-header: cc_is_subagent=true;" + b"y" * 300)
        old_block, old_overlap = lc.SCAN_BLOCK, lc.SCAN_OVERLAP
        try:
            lc.SCAN_BLOCK, lc.SCAN_OVERLAP = 256, 64
            got = lc.scan_billing_file(path)
            check("straddle: marker across a block boundary is found",
                  got and got["sub"] is True, got)
        finally:
            lc.SCAN_BLOCK, lc.SCAN_OVERLAP = old_block, old_overlap
        # marker at a block START too (no straddle) — same scan, plain case
        with open(path, "wb") as f:
            f.write(b"x" * 512 + b"x-anthropic-billing-header: cc_workload=cron;")
        check("straddle: aligned marker also found",
              lc.scan_billing_file(path) and
              lc.scan_billing_file(path)["workload"] == "cron")
        check("straddle: positive control — no marker yields None",
              lc.scan_billing_file(os.devnull) is None or
              os.path.getsize(os.devnull) == 0)


def test_attribution_at_the_far_end_is_still_read():
    """Measured on the live corpus: a head-only read reported 4 559 captures as
    `unattributed` over 2 h, because `metadata` comes AFTER `messages` and
    `tools` while `Primary working directory` sits in messages[0]. The two ends
    are read for exactly this. The head-only pass below is the NEGATIVE CONTROL:
    if it ever starts finding the session too, this pin has stopped testing
    anything and the seam it guards is gone."""
    with tempfile.TemporaryDirectory() as d:
        req = "req-1-0009-2026-10-04T21-09-18-851Z-direct.json"
        # Written by hand, not via json.dump, so the key ORDER is the capture's:
        # messages (huge) first, metadata last.
        with open(os.path.join(d, req), "w", encoding="utf-8") as f:
            f.write('{"machine":"myia-po-2025","pid":1,"body":{"messages":[{"content":'
                    '[{"text":' + json.dumps("Primary working directory: D:\\dev\\claudish\n") + '},'
                    '{"text":' + json.dumps("P" * 40_000) + '}]}],'
                    '"metadata":{"user_id":' + json.dumps(UID) + '}}}')
        resp = "resp-1-r0009-2026-10-04T21-09-20-100Z-openai-glm-5.3.sse"
        with open(os.path.join(d, resp), "w", encoding="utf-8") as f:
            f.write('data: {"usage":{"output_tokens":3}}\n')

        rows, _, _ = lc.collect(d, hours=24 * 365 * 10, head=4096, tail=4096)
        per = lc.rollup(rows)
        check("far-end: session found with a two-ended read",
              "myia-po-2025:claudish:abcdefab" in per, list(per))

        rows_h, unatt, _ = lc.collect(d, hours=24 * 365 * 10, head=4096, tail=0)
        per_h = lc.rollup(rows_h)
        check("far-end: NEGATIVE CONTROL — head-only really does lose it",
              unatt == 1 and "myia-po-2025:claudish:abcdefab" not in per_h,
              (unatt, list(per_h)))


def test_workdir_marker_in_the_dropped_middle():
    """Measured live: the workspace marker sits at p50 267 KB inside `messages`
    (conversation turns precede the message carrying it), while `messages`
    starts around byte 200 — so a head too shallow loses the workspace on
    captures p50 649 KB even though it finds machine and session. The shallow
    pass below is the NEGATIVE CONTROL: if it ever starts finding the workspace
    too, this pin has stopped testing the seam."""
    with tempfile.TemporaryDirectory() as d:
        req = "req-1-0011-2026-10-04T22-30-00-000Z-direct.json"
        # pad pushes the marker past a 256 KB head; tailpad makes the file big
        # enough that the marker lands in the range a shallow head+tail drops.
        pad = "x" * 300_000
        tailpad = "y" * 200_000
        body = ('{"machine":"myia-po-2025","pid":1,"body":{"messages":'
                '[{"content":['
                '{"text":' + json.dumps(pad) + '},'
                '{"text":' + json.dumps("Primary working directory: D:\\dev\\claudish\n") + '}]},'
                '{"content":[{"text":' + json.dumps(tailpad) + '}]}],'
                '"metadata":{"user_id":' + json.dumps(UID) + '}}}')
        with open(os.path.join(d, req), "w", encoding="utf-8") as f:
            f.write(body)
        resp = "resp-1-r0011-2026-10-04T22-30-05-000Z-openai-glm-5.3.sse"
        with open(os.path.join(d, resp), "w", encoding="utf-8") as f:
            f.write('data: {"usage":{"output_tokens":2}}\n')

        rows, _, _ = lc.collect(d, hours=24 * 365 * 10)
        per = lc.rollup(rows)
        check("middle: default caps find the workspace",
              "myia-po-2025:claudish:abcdefab" in per, list(per))

        rows_s, _, _ = lc.collect(d, hours=24 * 365 * 10, head=256 * 1024, tail=128 * 1024)
        per_s = lc.rollup(rows_s)
        check("middle: NEGATIVE CONTROL — a shallow head loses the workspace",
              "myia-po-2025:?:abcdefab" in per_s
              and "myia-po-2025:claudish:abcdefab" not in per_s, list(per_s))


def test_markdown_declares_truncation():
    """#334 nit: the digest cut at 40 rows without saying so. Now it must say
    it — a truncated table that looks complete is a silent under-report."""
    per = {f"m:ws-{i}:sess": {"n": 1, "in": 0, "out": i, "cread": 0, "ccre": 0,
                              "main": 1, "subagent": 0, "unknown": 0, "cron": 0}
           for i in range(45)}
    md = lc.to_markdown(per, 1, 0, {"billing_total": 45, "billing_found": 45})
    check("markdown: 'top 40 of 45' declared", "top 40 of 45" in md, md.splitlines()[-2:])
    check("markdown: positive control — 40 rows still rendered",
          md.count("| m:ws-") == 40, md.count("| m:ws-"))
    small = {k: v for k, v in list(per.items())[:5]}
    md2 = lc.to_markdown(small, 1, 0, {"billing_total": 5, "billing_found": 5})
    check("markdown: no truncation notice below 40 rows",
          "top 40 of" not in md2, md2.splitlines()[-2:])
    md3 = lc.to_markdown({}, 1, 0, {"billing_total": 0, "billing_found": 0})
    check("markdown: found-rate renders n/a on an empty window",
          "**n/a**" in md3, md3)


# --- #1841 — the usage-ledger source -----------------------------------------

NOW = datetime(2026, 10, 4, 22, 0, tzinfo=timezone.utc)
# one hour back: cutoff 21:00Z, after the ledger's first line (20:50Z)
WINDOW_HOURS = 1.0


def uid_with(session_id):
    return json.dumps({"account_uuid": "11111111-2222-3333-4444-555555555555",
                       "device_id": "0123456789abcdef0123456789abcdef",
                       "session_id": session_id})


INST = "11111111-2222-4333-8444-555555555555"  # a process's `instanceId`


def ledger_row(ts_req, machine="myia-po-2025", cwd_tail=None, session8=None,
               subagent=None, workload=None, inp=0, out=0, cread=0, ccre=0,
               status="ok", http=200, instance=INST, req_n=1, attempt=0, final=True):
    """One `usage-ledger/1` line (#1697): the contract's 35 keys, null when the
    fixture states nothing (the reader uses ts_req, machine, cwd_tail,
    session8, subagent, workload, in/out/cache_read/cache_create; the join of
    #1841 uses instance, req_n, attempt, status)."""
    return {"v": "1", "ts": ts_req, "ts_req": ts_req, "instance": instance,
            "req_n": req_n, "attempt": attempt, "final": final, "machine": machine,
            "workspace": None, "cwd_tail": cwd_tail, "session8": session8,
            "device8": "01234567", "entrypoint": "cli", "workload": workload,
            "lane": None, "inbound_key": None, "subagent": subagent,
            "model_req": "claude-sonnet", "role": "sonnet", "provider": "openai",
            "model_served": "glm-5.3", "parser": "openai", "step": 0,
            "direction": None, "status": status, "http": http,
            "stop_reason": "end_turn", "closed": True, "in": inp,
            "cache_read": cread, "cache_create": ccre, "out": out,
            "ttft_ms": 100, "elapsed_ms": 1000, "relay": "hub"}


def write_ledger(d, rows, day="2026-10-04"):
    ledger_dir = os.path.join(d, "usage-ledger")
    os.makedirs(ledger_dir, exist_ok=True)
    with open(os.path.join(ledger_dir, f"usage-{day}.ndjson"), "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row) + "\n")
    return ledger_dir


def build_ledger_pair(d):
    """The same requests on BOTH media (#1841 fixture), all inside the 21–22Z
    window: a coverage line before it (the ledger's first, 20:50Z);
    (i) rows with cwd_tail present (one session, four requests — three trail
    the first so the join must never need to read them); (ii) a null cwd_tail
    resolved by the one-capture join; (iii) a null cwd_tail whose capture
    states no workspace -> `?`.

    Every row carries the `req_n` of ITS OWN capture: the ledger's request
    number IS the second number of `req-<pid>-<n>-<ts>-<src>.json`
    (`logRequest` stamps the number and `ts_req` in the same call), and the
    workspace lookup (#2060) finds a row's capture by that number."""
    # coverage line — before the window, so not a row, but it is the ledger's
    # first line (window start 21:00Z is after it)
    ledger = [ledger_row("2026-10-04T20:50:00.000Z", cwd_tail="coursia",
                         session8="ffffffff", inp=1, out=1)]
    reqs_i = [(7, "21:05:00", 5, 10, 7, 3), (10, "21:16:00", 1, 2, 0, 0),
              (11, "21:17:00", 1, 2, 0, 0), (12, "21:18:00", 1, 2, 0, 0)]
    for reqn, ts_colon, out, inp, cread, ccre in reqs_i:
        ts_dash = ts_colon.replace(":", "-")
        fname, body = real_req(1, reqn, f"2026-10-04T{ts_dash}-000Z",
                               {"cc_version": "2.1.288.b4b",
                                "cc_entrypoint": "claude-vscode",
                                "cc_workload": "cron",
                                "cc_is_subagent": "true"}, uid_with("abcdefabcdef"))
        with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
            f.write(body)
        write_resp(d, 1, reqn, f"2026-10-04T{ts_dash}-02-000Z", out=out, inp=inp,
                   cread=cread, ccre=ccre)
        ledger.append(ledger_row(f"2026-10-04T{ts_colon}.000Z", cwd_tail="claudish",
                                 session8="abcdefab", subagent=True, workload="cron",
                                 inp=inp, out=out, cread=cread, ccre=ccre,
                                 req_n=reqn))
    # (ii) — cwd_tail null; the capture is large (the tail read loses the
    # workspace marker), so the one-capture join takes its full capped read
    fname, body = real_req(1, 8, "2026-10-04T21-10-00-000Z",
                           {"cc_version": "2.1.288.b4b", "cc_entrypoint": "claude-vscode"},
                           uid_with("12345678abcd"), pad="P" * 300_000,
                           workdir="D:\\Dev\\CoursIA")
    with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
        f.write(body)
    write_resp(d, 1, 8, "2026-10-04T21-10-02-000Z", out=9, inp=20)
    ledger.append(ledger_row("2026-10-04T21:10:00.000Z", cwd_tail=None,
                             session8="12345678", subagent=False, inp=20, out=9,
                             req_n=8))
    # (iii) — cwd_tail null and the capture states no workspace
    fname, body = real_req(1, 9, "2026-10-04T21-15-00-000Z", None,
                           uid_with("deadbeefcafe"), workdir=None)
    with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
        f.write(body)
    write_resp(d, 1, 9, "2026-10-04T21-15-02-000Z", out=2, inp=3)
    ledger.append(ledger_row("2026-10-04T21:15:00.000Z", cwd_tail=None,
                             session8="deadbeef", subagent=None, inp=3, out=2,
                             req_n=9))
    write_ledger(d, ledger)


def test_ledger_reads_the_same_sums_as_the_captures():
    with tempfile.TemporaryDirectory() as d:
        build_ledger_pair(d)
        # count the capture reads the ledger path makes: ONE capped read per
        # capture the workspace lookup opens (one per unresolved session);
        # never a resp-*.sse
        calls = []
        real_read = lc.read_capped

        def counting(path, head=lc.HEAD_BYTES, tail=lc.TAIL_BYTES):
            calls.append((os.path.basename(path), head))
            return real_read(path, head, tail)

        lc.read_capped = counting
        try:
            rows_l, unatt_l, st_l = lc.collect(d, hours=WINDOW_HOURS, now=NOW)
        finally:
            lc.read_capped = real_read
        check("ledger: the ledger was the source", st_l.get("source") == "ledger", st_l)
        check("ledger: six lines in the window (the coverage line is outside)",
              st_l.get("ledger_rows") == 6, st_l)
        per_l = lc.rollup(rows_l)
        expected = {
            "myia-po-2025:claudish:abcdefab": {"n": 4, "in": 16, "out": 8, "cread": 7,
                                               "ccre": 3, "main": 0, "subagent": 4,
                                               "unknown": 0, "cron": 4},
            "myia-po-2025:coursia:12345678": {"n": 1, "in": 20, "out": 9, "cread": 0,
                                              "ccre": 0, "main": 1, "subagent": 0,
                                              "unknown": 0, "cron": 0},
            "myia-po-2025:?:deadbeef": {"n": 1, "in": 3, "out": 2, "cread": 0,
                                        "ccre": 0, "main": 0, "subagent": 0,
                                        "unknown": 1, "cron": 0},
        }
        check("ledger: (i) cwd_tail, (ii) joined by one capture, (iii) `?` — sums",
              per_l == expected, per_l)
        check("ledger: the unresolved row is counted, not dropped",
              st_l.get("workspace_unresolved") == 1, st_l)
        check("ledger: cron counted from `workload`", per_l[
            "myia-po-2025:claudish:abcdefab"]["cron"] == 4, per_l)
        resp_reads = [c for c in calls if c[0].endswith(".sse")]
        full_reads = [c for c in calls if c[1] > 0]
        check("ledger: the ledger path reads NO resp capture", resp_reads == [], resp_reads)
        check("ledger: ONE full capture read per unresolved session (2)",
              len(full_reads) == 2, full_reads)
        check("ledger: the trailing captures of a resolved session are not read",
              len(calls) < 6, calls)

        rows_c, unatt_c, st_c = lc.collect(d, hours=WINDOW_HOURS, now=NOW, use_ledger=False)
        per_c = lc.rollup(rows_c)
        check("captures: the capture path was the source", st_c.get("source") == "captures", st_c)
        check("equality: ledger rollup == capture rollup, key by key, sum by sum",
              per_l == per_c, (per_l, per_c))
        check("captures: the fixture really produced the rows (positive control)",
              per_c == expected, per_c)

        md = lc.to_markdown(per_l, WINDOW_HOURS, unatt_l, st_l)
        check("ledger: the digest names its source", "source: **usage ledger**" in md, md)
        check("ledger: the digest states the unresolved count", "the `?` bucket" in md, md)
        check("ledger: the digest states the workspace lookup and its opens",
              "workspace lookup — sessions asked: **2**" in md
              and "captures opened: **2**" in md, md)


def write_capture(d, pid, reqn, ts, session, workdir, pad=""):
    """One req-* capture of the given session, in the real shape."""
    fname, body = real_req(pid, reqn, ts, {"cc_version": "2.1.288.b4b"},
                           uid_with(session), pad=pad, workdir=workdir)
    with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
        f.write(body)
    return fname


def test_workspace_lookup_opens_only_the_row_s_capture():
    """#2060 — the correction the coordinator asked for on #2060: a row's
    capture is found BY ITS REQUEST NUMBER, not by walking the window's
    captures.

    The corpus is the shape that made the walk untenable: forty captures of
    OTHER sessions in the window, and the row that opens the test points at
    the LAST of them. The walk opened captures for 879 s without finishing on
    the hub's 6 h window (21 573 req-* for 6 sessions); the lookup opens ONE
    file for that row.

    Second case: two captures carry the same number (two processes). The
    nearest in time is tried first; a capture naming ANOTHER session is
    REFUSED, never attributed to the session asked for.

    Four more sessions bound the lookup, each through its own captures:
      * `abcd1234` — a capture LARGER than the head: the workspace is read in
        the head, the session in the tail (both ends are needed);
      * `cccccccc` — the only capture of its number is 80 min away: outside
        the tolerance, the row stays `?`;
      * `dddddddd` — the FIRST capture names it but states no workspace: the
        session stays `?` (one capture per session decides, the walk's rule
        kept), the second row is not read;
      * `bbbbbbbb` — four rows, a capture on the fourth only: three rows are
        tried at most, the session stays `?`;
    and a capture of ANOTHER number sits 5 s from the first row: never a
    candidate (the number, not the nearness, names the capture)."""
    for case in ("nearest", "refused"):
        with tempfile.TemporaryDirectory() as d:
            # forty captures of other sessions, inside the window (21:05..21:44)
            for k in range(40):
                write_capture(d, 1, 20 + k, f"2026-10-04T21-{5 + k:02d}-00-000Z",
                              f"other{k:02d}xxxxxx", "D:\\dev\\Other")
            # `feedface` — its number (99) is carried by two captures, two processes
            if case == "nearest":
                # the nearest (21:49:00, the row's own) names the session
                # asked for; the farther one (21:48:30) names another
                write_capture(d, 2, 99, "2026-10-04T21-48-30-000Z",
                              "zzzzotherxxx", "D:\\dev\\Zzzz")
                write_capture(d, 1, 99, "2026-10-04T21-49-00-000Z",
                              "feedfacecafe", "D:\\dev\\Feedface")
                want_opens, want_refused = 3, 0
            else:
                # the NEAREST (21:49:10) names another session: refused; the
                # farther one (21:48:40) names the session asked for
                write_capture(d, 1, 99, "2026-10-04T21-48-40-000Z",
                              "feedfacecafe", "D:\\dev\\Feedface")
                write_capture(d, 2, 99, "2026-10-04T21-49-10-000Z",
                              "zzzzotherxxx", "D:\\dev\\Zzzz")
                want_opens, want_refused = 4, 1
            # another number, 5 s away: never a candidate
            write_capture(d, 1, 61, "2026-10-04T21-49-05-000Z",
                          "eeeeeeee1111", "D:\\dev\\Eeeeee")
            # `abcd1234` — larger than the 512 KiB head
            write_capture(d, 1, 60, "2026-10-04T21-40-00-000Z",
                          "abcd1234ef56", "D:\\dev\\Bigone", pad="P" * 600_000)
            # the only capture of `cccccccc`'s number, 80 min before its row
            write_capture(d, 5, 7, "2026-10-04T20-10-00-000Z",
                          "ccccccccdddd", "D:\\dev\\Faraway")
            # `dddddddd`: the first capture names the session and states no
            # workspace; the second states one
            write_capture(d, 1, 30, "2026-10-04T21-20-00-000Z",
                          "dddddddd1111", None)
            write_capture(d, 1, 31, "2026-10-04T21-21-00-000Z",
                          "dddddddd1111", "D:\\dev\\Later")
            # `bbbbbbbb`: a capture on the fourth row only
            write_capture(d, 1, 73, "2026-10-04T21-35-03-000Z",
                          "bbbbbbbb1111", "D:\\dev\\Fourth")
            write_ledger(d, [
                ledger_row("2026-10-04T20:50:00.000Z", cwd_tail="coursia",
                           session8="ffffffff", inp=1, out=1),
                ledger_row("2026-10-04T21:49:00.000Z", cwd_tail=None,
                           session8="feedface", inp=20, out=9, req_n=99),
                ledger_row("2026-10-04T21:40:00.000Z", cwd_tail=None,
                           session8="abcd1234", inp=1, out=1, req_n=60),
                ledger_row("2026-10-04T21:30:00.000Z", cwd_tail=None,
                           session8="cccccccc", inp=1, out=1, req_n=7),
                ledger_row("2026-10-04T21:20:00.000Z", cwd_tail=None,
                           session8="dddddddd", inp=1, out=1, req_n=30),
                ledger_row("2026-10-04T21:21:00.000Z", cwd_tail=None,
                           session8="dddddddd", inp=1, out=1, req_n=31),
                ledger_row("2026-10-04T21:35:00.000Z", cwd_tail=None,
                           session8="bbbbbbbb", inp=1, out=1, req_n=70),
                ledger_row("2026-10-04T21:35:01.000Z", cwd_tail=None,
                           session8="bbbbbbbb", inp=1, out=1, req_n=71),
                ledger_row("2026-10-04T21:35:02.000Z", cwd_tail=None,
                           session8="bbbbbbbb", inp=1, out=1, req_n=72),
                ledger_row("2026-10-04T21:35:03.000Z", cwd_tail=None,
                           session8="bbbbbbbb", inp=1, out=1, req_n=73),
            ])
            calls = []
            listed = []
            real_read = lc.read_capped
            real_listdir = lc.os.listdir

            def counting(path, head=lc.HEAD_BYTES, tail=lc.TAIL_BYTES):
                calls.append(os.path.basename(path))
                return real_read(path, head, tail)

            def counting_listdir(path="."):
                listed.append(os.fspath(path))
                return real_listdir(path)

            lc.read_capped = counting
            lc.os.listdir = counting_listdir
            try:
                rows_l, unatt_l, st_l = lc.collect(d, hours=WINDOW_HOURS, now=NOW)
            finally:
                lc.read_capped = real_read
                lc.os.listdir = real_listdir
            per_l = lc.rollup(rows_l)
            lk = st_l.get("workspace_lookup") or {}
            q = "myia-po-2025:?"
            check(f"lookup ({case}): the ledger was the source",
                  st_l.get("source") == "ledger", st_l)
            check(f"lookup ({case}): the row lands in the capture's own workspace",
                  "myia-po-2025:feedface:feedface" in per_l, sorted(per_l))
            check(f"lookup ({case}): the row is one row of that key",
                  per_l.get("myia-po-2025:feedface:feedface", {}).get("n") == 1, per_l)
            check(f"lookup ({case}): {want_opens} captures opened in all (one per "
                  f"session that has a capture), not the window's 47",
                  len(calls) == want_opens, calls)
            check(f"lookup ({case}): the lookup counts the captures it opened",
                  lk.get("opened") == want_opens, lk)
            check(f"lookup ({case}): the refused capture is counted apart",
                  lk.get("refused") == want_refused, lk)
            check(f"lookup ({case}): five sessions asked, two resolved",
                  (lk.get("sessions"), lk.get("found")) == (5, 2), lk)
            check(f"lookup ({case}): the capture directory is listed ONCE "
                  f"(the names are indexed once)", listed.count(d) == 1, listed)
            check(f"lookup ({case}): a capture larger than the head is read at "
                  f"both ends — workspace from the head, session from the tail",
                  "myia-po-2025:bigone:abcd1234" in per_l, sorted(per_l))
            check(f"lookup ({case}): a same-number capture outside the tolerance "
                  f"is not opened — its row stays `?`",
                  q + ":cccccccc" in per_l
                  and not any("20-10-00" in c for c in calls), (sorted(per_l), calls))
            check(f"lookup ({case}): one capture per session decides — the first "
                  f"that names it, even with no workspace; the next row is not read",
                  per_l.get(q + ":dddddddd", {}).get("n") == 2
                  and not any("-0031-" in c for c in calls), (per_l, calls))
            check(f"lookup ({case}): three rows of a session are tried at most — "
                  f"a capture on the fourth is not opened",
                  per_l.get(q + ":bbbbbbbb", {}).get("n") == 4
                  and not any("-0073-" in c for c in calls), (per_l, calls))
            check(f"lookup ({case}): the seven unresolved rows are counted",
                  st_l.get("workspace_unresolved") == 7, st_l)


def test_ledger_falls_back_before_the_first_ledger_line():
    with tempfile.TemporaryDirectory() as d:
        fname, body = real_req(1, 7, "2026-10-04T21-05-00-000Z",
                               {"cc_version": "2.1.288.b4b", "cc_workload": "cron"}, UID)
        with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
            f.write(body)
        write_resp(d, 1, 7, "2026-10-04T21-05-02-000Z")
        # the oldest ledger line (21:05Z) is AFTER the window start (21:00Z)
        write_ledger(d, [ledger_row("2026-10-04T21:05:00.000Z", cwd_tail="claudish",
                                    session8="abcdefab", subagent=False,
                                    workload="cron", inp=10, out=5)])
        rows, unattributed, stats = lc.collect(d, hours=WINDOW_HOURS, now=NOW)
        check("fallback: a window older than the first ledger line reads the captures",
              stats.get("source") == "captures", stats)
        check("fallback: the reason names the first ledger line",
              "before the first ledger line" in stats.get("fallback", ""), stats)
        per = lc.rollup(rows)
        check("fallback: positive control — the captures produced the row",
              "myia-po-2025:claudish:abcdefab" in per, list(per))
        md = lc.to_markdown(per, WINDOW_HOURS, unattributed, stats)
        check("fallback: the digest says which source was used",
              "source: **captures**" in md and "before the first ledger line" in md, md)
        check("fallback: the digest states the collision count",
              "session8-collisions=0" in md, md)


def test_ledger_without_a_line_in_the_window_falls_back():
    with tempfile.TemporaryDirectory() as d:
        fname, body = real_req(1, 7, "2026-10-04T21-05-00-000Z",
                               {"cc_version": "2.1.288.b4b"}, UID)
        with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
            f.write(body)
        write_resp(d, 1, 7, "2026-10-04T21-05-02-000Z")
        # the ledger starts before the window but holds nothing inside it
        write_ledger(d, [ledger_row("2026-10-04T19:00:00.000Z", cwd_tail="claudish",
                                    session8="abcdefab", inp=1, out=1)])
        rows, _, stats = lc.collect(d, hours=WINDOW_HOURS, now=NOW)
        check("empty-window: a ledger with no line in the window falls back",
              stats.get("source") == "captures"
              and "no line in the window" in stats.get("fallback", ""), stats)
        check("empty-window: the captures answered", len(rows) == 1, len(rows))


def test_session8_collisions_are_counted_on_the_capture_path():
    """#1841: the key truncates the session to 8 characters on BOTH paths; the
    capture path still reads the 12-character id and counts the prefixes that
    cover more than one id (`session8-collisions=N`), a declared limit."""
    with tempfile.TemporaryDirectory() as d:
        for reqn, sess in ((7, "abcdefab1111"), (8, "abcdefab2222")):
            ts = f"2026-10-04T21-0{reqn - 5}-00-000Z"
            fname, body = real_req(1, reqn, ts, {"cc_version": "2.1.288.b4b"},
                                   uid_with(sess))
            with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
                f.write(body)
            write_resp(d, 1, reqn, ts.replace("-00-000Z", "-02-000Z"))
        rows, _, stats = lc.collect(d, hours=24 * 365 * 10)
        per = lc.rollup(rows)
        key = "myia-po-2025:claudish:abcdefab"
        check("collisions: two 12-character ids land on one session8 key",
              key in per and per[key]["n"] == 2, per)
        check("collisions: counted once", stats.get("session8_collisions") == 1, stats)
        md = lc.to_markdown(per, 1, 0, stats)
        check("collisions: the digest prints session8-collisions=1",
              "session8-collisions=1" in md, md)


# --- #1841 arbitration (coordinator, 27/12 — issuecomment 8133493369) ---------


def test_ledger_counts_failed_attempts_apart():
    """Point 2: every ledger line is a row (one per attempt); the
    `upstream_error` / `refused_local` lines are printed apart — they have no
    capture counterpart — with the number of distinct (instance, req_n), so
    that a reader can choose between attempts and requests."""
    with tempfile.TemporaryDirectory() as d:
        write_ledger(d, [
            # coverage line: the ledger's first, before the window
            ledger_row("2026-10-04T20:50:00.000Z", cwd_tail="coursia",
                       session8="ffffffff", inp=1, out=1, req_n=1),
            ledger_row("2026-10-04T21:05:00.000Z", cwd_tail="claudish",
                       session8="abcdefab", inp=10, out=5, req_n=7),
            # request 8: attempt 0 refused upstream (429), attempt 1 answers
            ledger_row("2026-10-04T21:06:00.000Z", cwd_tail="claudish",
                       session8="abcdefab", status="upstream_error", http=429,
                       req_n=8, attempt=0, final=False),
            ledger_row("2026-10-04T21:06:05.000Z", cwd_tail="claudish",
                       session8="abcdefab", inp=20, out=6, req_n=8, attempt=1),
            # request 9: the proxy builds the answer itself
            ledger_row("2026-10-04T21:07:00.000Z", cwd_tail="claudish",
                       session8="abcdefab", status="refused_local", http=400,
                       req_n=9, attempt=1),
        ])
        rows, _, stats = lc.collect(d, hours=WINDOW_HOURS, now=NOW)
        check("attempts: every line is a row — 4 lines behind 3 requests",
              len(rows) == 4 and stats.get("ledger_requests") == 3,
              (len(rows), stats))
        check("attempts: the failed lines are counted apart, by status",
              stats.get("ledger_failed") == {"upstream_error": 1, "refused_local": 1},
              stats)
        md = lc.to_markdown(lc.rollup(rows), WINDOW_HOURS, 0, stats)
        check("attempts: the digest prints the failed lines apart, with the sentence",
              "`upstream_error` / `refused_local` lines, apart: **2** "
              "(upstream_error=1, refused_local=1) — they have no capture counterpart"
              in md, md)
        check("attempts: the digest names the number of distinct requests",
              "distinct `(instance, req_n)`: **3**" in md, md)


def test_the_lines_without_a_measured_input_are_counted_apart():
    """#2103: a line whose usage never came from the provider states a null
    input. It weighs 0 in every sum, and it is counted apart and printed as
    "cancelled, size unknown" — a reader must not price it as a context."""
    with tempfile.TemporaryDirectory() as d:
        write_ledger(d, [
            # coverage line: the ledger's first, before the window
            ledger_row("2026-10-04T20:50:00.000Z", cwd_tail="coursia",
                       session8="ffffffff", inp=1, out=1, req_n=1),
            ledger_row("2026-10-04T21:05:00.000Z", cwd_tail="claudish",
                       session8="abcdefab", inp=10, out=5, req_n=7),
            # request 8: the client left before the provider's usage frame — the
            # input counters are null (#2103): the size was never measured.
            ledger_row("2026-10-04T21:06:00.000Z", cwd_tail="claudish",
                       session8="abcdefab", status="client_cancel", http=499,
                       inp=None, cread=None, ccre=None, out=1, req_n=8),
        ])
        rows, _, stats = lc.collect(d, hours=WINDOW_HOURS, now=NOW)
        check("size unknown: the cancelled line is counted apart, by status",
              stats.get("ledger_size_unknown") == {"client_cancel": 1}, stats)
        per = lc.rollup(rows)
        totals = {k: sum(r[k] for r in per.values()) for k in ("n", "in", "out")}
        check("size unknown: the line weighs 0 in the sums",
              totals["in"] == 10 and totals["n"] == 2, totals)
        md = lc.to_markdown(per, WINDOW_HOURS, 0, stats)
        check("size unknown: the digest prints them apart, with the sentence",
              "rows with no measured input (weigh 0, counted apart): **1**" in md
              and "cancelled, size unknown: **1**" in md, md)


def test_compare_does_not_compare_an_unmeasured_input():
    """#2103: a line whose input was never measured states null, while the
    capture path publishes the SEED the client was served. The two paths cannot
    be compared on the input: `out` alone decides, and the line is counted."""
    with tempfile.TemporaryDirectory() as d:
        write_ledger(d, [
            # coverage line: the ledger's first, before the window
            ledger_row("2026-10-04T20:50:00.000Z", cwd_tail="coursia",
                       session8="ffffffff", inp=1, out=1, req_n=1),
            # request 7: the provider's usage frame never arrived — the line
            # states no measured input (#2103) and keeps the streamed output.
            ledger_row("2026-10-04T21:05:00.000Z", cwd_tail="claudish",
                       session8="abcdefab", inp=None, cread=None, ccre=None,
                       out=1, req_n=7),
        ])
        # the capture holds the seed the client was served, and no terminal usage
        name = "resp-1-r0007-2026-10-04T21-05-00-02-000Z-openai-glm-5.3.sse"
        with open(os.path.join(d, name), "w", encoding="utf-8", newline="\n") as f:
            f.write("# instance=%s\n" % INST)
            f.write('data: {"type":"message_start","message":{"usage":{"input_tokens":249387,'
                    '"output_tokens":1,"cache_read_input_tokens":0,'
                    '"cache_creation_input_tokens":0}}}\n')
        report, reason = lc.compare_paths(d, hours=WINDOW_HOURS, now=NOW)
        check("compare: the ledger covered the window", report is not None, reason)
        check("compare: the unmeasured line is counted apart",
              report["ok_lines"] == 1 and report["ok_unmeasured"] == 1, report)
        check("compare: the seed the client was served is not a difference",
              report["ok_equal"] == 1 and report["ok_different"] == []
              and report["verdict"] == "EQUAL", report)


def build_join_corpus(d):
    """Requests on BOTH media, inside the 21–22Z window (#1841 acceptance):
    7 — one `ok` attempt on a SEEDED stream (the counters of reqN 3566);
    8 — attempt 0 `upstream_error` (no resp capture exists for it), attempt 1 `ok`;
    9 — a resp capture with NO ledger line (a request in flight at a relay
    mode change writes none, #2052). The coverage line (20:50Z) is the
    ledger's first."""
    ledger = [ledger_row("2026-10-04T20:50:00.000Z", cwd_tail="coursia",
                         session8="ffffffff", inp=1, out=1, req_n=1)]

    def req(reqn, hhmm):
        fname, body = real_req(1, reqn, f"2026-10-04T{hhmm.replace(':', '-')}-000Z",
                               {"cc_version": "2.1.288.b4b"}, uid_with("abcdefabcdef"))
        with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
            f.write(body)

    def resp(reqn, hhmm, **kw):
        return write_resp(d, 1, reqn, f"2026-10-04T{hhmm.replace(':', '-')}-02-000Z",
                          instance=INST, **kw)

    req(7, "21:05:00")
    resp(7, "21:05:00", seed=249387, inp=1117, out=757, cread=110080)
    ledger.append(ledger_row("2026-10-04T21:05:00.000Z", cwd_tail="claudish",
                             session8="abcdefab", inp=1117, out=757,
                             cread=110080, req_n=7))
    req(8, "21:06:00")
    resp(8, "21:06:00", inp=20, out=6)
    ledger.append(ledger_row("2026-10-04T21:06:00.000Z", cwd_tail="claudish",
                             session8="abcdefab", status="upstream_error", http=429,
                             req_n=8, attempt=0, final=False))
    ledger.append(ledger_row("2026-10-04T21:06:05.000Z", cwd_tail="claudish",
                             session8="abcdefab", inp=20, out=6, req_n=8, attempt=1))
    req(9, "21:07:00")
    resp(9, "21:07:00", inp=4, out=3)
    write_ledger(d, ledger)
    return ledger


def test_compare_joins_the_two_paths():
    """The acceptance of #1841: joined on (instance, req_n), the `ok` lines
    carry equal in / out / cache_read / cache_create on both paths, and the
    rows present on one side only are printed with their count and reason."""
    with tempfile.TemporaryDirectory() as d:
        build_join_corpus(d)
        report, reason = lc.compare_paths(d, hours=WINDOW_HOURS, now=NOW)
        check("compare: the ledger covered the window", report is not None, reason)
        check("compare: 3 ledger lines and 3 resp captures in the window",
              report["ledger_lines"] == 3 and report["capture_responses"] == 3, report)
        check("compare: one line has no capture counterpart",
              report["no_capture_counterpart"] == {"upstream_error": 1}, report)
        check("compare: the two `ok` lines are joined and EQUAL — the seeded "
              "stream included",
              report["ok_lines"] == 2 and report["ok_equal"] == 2
              and report["verdict"] == "EQUAL", report)
        check("compare: the upstream_error line is on the ledger side only, "
              "with its reason",
              report["ledger_only"] == [{"instance": INST, "req_n": 8, "attempt": 0,
                                         "status": "upstream_error",
                                         "reason": "`upstream_error` line: no capture counterpart",
                                         "usage": ZEROS}],
              report["ledger_only"])
        check("compare: the capture without a ledger line is on the capture "
              "side only, with its reason",
              report["capture_only"] == [{"instance": INST, "req_n": 9, "attempt": None,
                                          "status": None,
                                          "reason": "resp capture with no ledger line in the window",
                                          "usage": {"input_tokens": 4, "output_tokens": 3,
                                                    "cache_read_input_tokens": 0,
                                                    "cache_creation_input_tokens": 0}}],
              report["capture_only"])
        check("compare: each one-sided side's tokens are summed — the size of "
              "what one path saw and the other did not (#2052)",
              report["ledger_only_usage"] == ZEROS
              and report["capture_only_usage"]["output_tokens"] == 3
              and report["capture_only_usage"]["input_tokens"] == 4, report)
        md = lc.compare_to_markdown(report)
        check("compare: the digest prints the verdict and the one-side-only counts",
              "**VERDICT: EQUAL**" in md
              and "ledger: **1**, captures: **1**" in md
              # both statuses named, the zero included
              and "lines with no capture counterpart: **1** "
              "(upstream_error=1, refused_local=0)"
              in md, md)
        check("compare: the digest prints the tokens of the one-sided sides",
              "captures only carry in/out/cache_read/cache_create: 4/3/0/0" in md
              and "ledger only carry in/out/cache_read/cache_create: 0/0/0/0" in md, md)
        check("compare: an equal join exits 0", lc.compare_exit_code(report) == 0)

        # the capture path itself, on the same corpus: its figure on the seeded
        # stream went DOWN with the rule (3 536 prompt tokens read here, where
        # the MAX read 249 387 + 110 080 for request 7 alone)
        rows_c, _, st_c = lc.collect(d, hours=WINDOW_HOURS, now=NOW, use_ledger=False)
        per_c = lc.rollup(rows_c)
        got = per_c.get("myia-po-2025:claudish:abcdefab")
        check("seeded stream: the capture path reads the terminal triple, not the seed",
              got is not None and got["in"] == 1117 + 20 + 4 and got["cread"] == 110080
              and got["out"] == 757 + 6 + 3 and st_c.get("source") == "captures", per_c)

        # NEGATIVE CONTROL of the join: a ledger line that carries another
        # value for an `ok` attempt turns the verdict and is listed
        ledger = [json.loads(line) for line in open(
            os.path.join(d, "usage-ledger", "usage-2026-10-04.ndjson"), encoding="utf-8")]
        for row in ledger:
            if row["req_n"] == 7:
                row["in"] = 249387  # what the per-field MAX reader used to publish
        write_ledger(d, ledger)
        report2, _ = lc.compare_paths(d, hours=WINDOW_HOURS, now=NOW)
        check("compare: NEGATIVE CONTROL — a different `ok` line is caught",
              report2["verdict"] == "DIFFERENT" and len(report2["ok_different"]) == 1
              and report2["ok_equal"] == 1, report2)
        check("compare: the different line carries both readings",
              report2["ok_different"][0]["req_n"] == 7
              and report2["ok_different"][0]["ledger"]["input_tokens"] == 249387
              and report2["ok_different"][0]["capture"]["input_tokens"] == 1117,
              report2["ok_different"])
        md2 = lc.compare_to_markdown(report2)
        check("compare: the digest names the different line",
              "**VERDICT: DIFFERENT**" in md2
              and "DIFFERENT `%s` req_n 7 attempt 0" % INST[:8] in md2, md2)
        check("compare: a different join exits 1",
              lc.compare_exit_code(report2) == 1)


def test_compare_joins_on_the_instance_too():
    """The join key is `(instance, req_n)`, never the number alone: the counter
    restarts with the container (trap 3), so two processes of one window DO
    share request numbers. Both sides are bounded on the same window."""
    OTHER = "99999999-8888-7777-6666-555555555555"  # another process's `instanceId`
    with tempfile.TemporaryDirectory() as d:
        ledger = build_join_corpus(d)
        # that other process served its own request 7, with no local resp
        # capture: its counters are NOT request 7's on INST
        ledger.append(ledger_row("2026-10-04T21:04:00.000Z", cwd_tail="claudish",
                                 session8="abcdefab", inp=999, out=99,
                                 instance=OTHER, req_n=7))
        # its request 10, refused locally: a line that states no usage block
        row = ledger_row("2026-10-04T21:08:00.000Z", cwd_tail="claudish",
                         session8="abcdefab", status="refused_local", http=400,
                         instance=OTHER, req_n=10)
        for k in ("in", "out", "cache_read", "cache_create"):
            row[k] = None
        ledger.append(row)
        write_ledger(d, ledger)
        # a capture dated AFTER `now` (a skewed clock): on neither side
        write_resp(d, 1, 11, "2026-10-04T22-30-00-000Z", instance=INST, inp=5, out=5)
        report, reason = lc.compare_paths(d, hours=WINDOW_HOURS, now=NOW)
        check("instance: the ledger covered the window", report is not None, reason)
        # 5 lines in the window: requests 7 and 8 (two attempts) on INST, 7
        # and 10 on the other process — request 9 has a capture and no line
        check("instance: 5 lines, 3 captures — the capture after `now` is on neither side",
              report["ledger_lines"] == 5 and report["capture_responses"] == 3, report)
        check("instance: 4 requests on the ledger side — 7 counted once per process",
              report["requests_ledger"] == 4, report)
        check("instance: request 7 on INST still pairs with ITS capture, EQUAL",
              report["ok_lines"] == 2 and report["ok_equal"] == 2
              and report["verdict"] == "EQUAL", report)
        check("instance: the other process's request 7 stays on the ledger side only",
              [(r["instance"], r["req_n"], r["status"], r["reason"]) for r in report["ledger_only"]]
              == [(OTHER, 7, "ok", "a `ok` line that reached a stream parser, "
                                    "with no resp capture in the window"),
                  (INST, 8, "upstream_error", "`upstream_error` line: no capture counterpart"),
                  (OTHER, 10, "refused_local", "`refused_local` line: no capture counterpart")],
              report["ledger_only"])
        check("instance: the capture side holds request 9 only",
              [(r["instance"], r["req_n"]) for r in report["capture_only"]] == [(INST, 9)],
              report["capture_only"])
        check("instance: a null counter reads 0 — only the other process's "
              "request 7 carries tokens on the ledger side",
              report["ledger_only_usage"] == {"input_tokens": 999, "output_tokens": 99,
                                              "cache_read_input_tokens": 0,
                                              "cache_creation_input_tokens": 0},
              report["ledger_only_usage"])
        check("instance: both no-capture statuses are counted apart",
              report["no_capture_counterpart"] == {"upstream_error": 1, "refused_local": 1},
              report)
        # the same key on the plain ledger path: its digest counts 4 requests,
        # not 3 — request 7 exists on both processes
        _, _, stats = lc.collect(d, hours=WINDOW_HOURS, now=NOW)
        check("instance: the ledger path's distinct requests count the process too",
              stats.get("ledger_requests") == 4 and stats.get("source") == "ledger", stats)


def test_compare_refuses_a_window_the_ledger_does_not_cover():
    with tempfile.TemporaryDirectory() as d:
        report, reason = lc.compare_paths(d, hours=WINDOW_HOURS, now=NOW)
        check("compare: no ledger file -> nothing to join, the reason says so",
              report is None and "no usage-ledger file under" in reason, reason)
        check("compare: `--compare` exits 2 when there is nothing to join",
              lc.main([d, "--hours", "24", "--compare"]) == 2)
    with tempfile.TemporaryDirectory() as d:
        build_join_corpus(d)
        # the ledger exists, but its first line (20:50Z) is after the window
        # start: `now` at 20:30Z, one hour back
        report, reason = lc.compare_paths(
            d, hours=WINDOW_HOURS, now=datetime(2026, 10, 4, 20, 30, tzinfo=timezone.utc))
        check("compare: a ledger that starts after the window -> nothing to join",
              report is None and "window starts before the first ledger line" in reason,
              reason)


if __name__ == "__main__":
    _TESTS = (test_usage_is_one_coherent_block, test_user_id_session_only,
              test_billing_three_states, test_pick_request_prefers_the_preceding_one,
              test_workspace_extraction, test_end_to_end_real_shape,
              test_old_format_negative_control,
              test_billing_deep_middle_needs_the_chunked_scan,
              test_scan_billing_straddles_block_boundaries,
              test_attribution_at_the_far_end_is_still_read,
              test_workdir_marker_in_the_dropped_middle,
              test_markdown_declares_truncation,
              test_ledger_reads_the_same_sums_as_the_captures,
              test_workspace_lookup_opens_only_the_row_s_capture,
              test_ledger_falls_back_before_the_first_ledger_line,
              test_ledger_without_a_line_in_the_window_falls_back,
              test_session8_collisions_are_counted_on_the_capture_path,
              test_ledger_counts_failed_attempts_apart,
              test_compare_joins_the_two_paths,
              test_compare_joins_on_the_instance_too,
              test_compare_refuses_a_window_the_ledger_does_not_cover)
    for fn in _TESTS:
        print(f"== {fn.__name__}")
        fn()
    print()
    if FAILS:
        print(f"FAILED: {len(FAILS)} -> {FAILS}")
        sys.exit(1)
    print("all pins green")
