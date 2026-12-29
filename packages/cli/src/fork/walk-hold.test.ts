/**
 * #2075 — the walk HOLD's own module: the knobs, the key, the expiry and the
 * contention signal.
 *
 * The route behaviour (a session kept on its step while the nominal is
 * contended) is pinned in `proxy-server-walk-hold-route.test.ts`; this file
 * pins the SHAPE of the memory itself — the key is role + nominal bucket +
 * session, the expiry is fixed at the write, and the contention signal is
 * read per bucket.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  nominalBucketContended,
  noteNominalOverload,
  readWalkHold,
  readWalkHoldFreshMs,
  readWalkHoldMs,
  resetWalkHoldForTests,
  walkHoldLastRungAllowed,
  writeWalkHold,
} from "./walk-hold.js";

afterEach(() => {
  resetWalkHoldForTests();
});

const WRITE = {
  role: "sonnet",
  bucket: "bucket-a",
  session: "sess-1",
  stepIndex: 0,
  concrete: "s0-ep@fake-s0",
  triggerStatus: 529,
  ttlMs: 60_000,
  isLastRung: false,
  allowLastRung: false,
};

describe("#2075 — the walk hold module", () => {
  test("W1: the knob reads as OFF unless it is all digits and positive", () => {
    expect(readWalkHoldMs({} as NodeJS.ProcessEnv)).toBe(0);
    expect(readWalkHoldMs({ CLAUDISH_FAILOVER_WALK_HOLD_MS: "" } as NodeJS.ProcessEnv)).toBe(0);
    expect(readWalkHoldMs({ CLAUDISH_FAILOVER_WALK_HOLD_MS: "0" } as NodeJS.ProcessEnv)).toBe(0);
    expect(readWalkHoldMs({ CLAUDISH_FAILOVER_WALK_HOLD_MS: "-1" } as NodeJS.ProcessEnv)).toBe(0);
    expect(readWalkHoldMs({ CLAUDISH_FAILOVER_WALK_HOLD_MS: "60s" } as NodeJS.ProcessEnv)).toBe(0);
    expect(readWalkHoldMs({ CLAUDISH_FAILOVER_WALK_HOLD_MS: "60000" } as NodeJS.ProcessEnv)).toBe(
      60_000
    );
  });

  test("W2: the freshness window defaults to 30 s and reads 0 as 'never fresh'", () => {
    expect(readWalkHoldFreshMs({} as NodeJS.ProcessEnv)).toBe(30_000);
    expect(
      readWalkHoldFreshMs({ CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS: "" } as NodeJS.ProcessEnv)
    ).toBe(30_000);
    expect(
      readWalkHoldFreshMs({ CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS: "abc" } as NodeJS.ProcessEnv)
    ).toBe(30_000);
    expect(
      readWalkHoldFreshMs({ CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS: "0" } as NodeJS.ProcessEnv)
    ).toBe(0);
    expect(
      readWalkHoldFreshMs({ CLAUDISH_FAILOVER_WALK_HOLD_FRESH_MS: "5000" } as NodeJS.ProcessEnv)
    ).toBe(5000);
  });

  test("W3: the last-rung switch is off unless it reads exactly '1'", () => {
    expect(walkHoldLastRungAllowed({} as NodeJS.ProcessEnv)).toBe(false);
    expect(
      walkHoldLastRungAllowed({ CLAUDISH_FAILOVER_WALK_HOLD_LAST: "0" } as NodeJS.ProcessEnv)
    ).toBe(false);
    expect(
      walkHoldLastRungAllowed({ CLAUDISH_FAILOVER_WALK_HOLD_LAST: "true" } as NodeJS.ProcessEnv)
    ).toBe(false);
    expect(
      walkHoldLastRungAllowed({ CLAUDISH_FAILOVER_WALK_HOLD_LAST: "1" } as NodeJS.ProcessEnv)
    ).toBe(true);
  });

  test("W4: the key is role + nominal bucket + session", () => {
    writeWalkHold(WRITE);
    expect(readWalkHold("sonnet", "bucket-a", "sess-1")).not.toBeNull();
    // Another bucket, another role, another session: no hold.
    expect(readWalkHold("sonnet", "bucket-b", "sess-1")).toBeNull();
    expect(readWalkHold("haiku", "bucket-a", "sess-1")).toBeNull();
    expect(readWalkHold("sonnet", "bucket-a", "sess-2")).toBeNull();
  });

  test("W5: the expiry is fixed at the write — a read never extends it", () => {
    const now = 1_000_000;
    writeWalkHold({ ...WRITE, ttlMs: 1000, now });
    expect(readWalkHold("sonnet", "bucket-a", "sess-1", now + 500)).not.toBeNull();
    // The read at +500 did not renew it: the hold dies at +1000.
    expect(readWalkHold("sonnet", "bucket-a", "sess-1", now + 1500)).toBeNull();
  });

  test("W6: a hold without a session, without a TTL, or on the last rung is not written", () => {
    writeWalkHold({ ...WRITE, session: null });
    expect(readWalkHold("sonnet", "bucket-a", "sess-1")).toBeNull();
    writeWalkHold({ ...WRITE, ttlMs: 0 });
    expect(readWalkHold("sonnet", "bucket-a", "sess-1")).toBeNull();
    writeWalkHold({ ...WRITE, isLastRung: true });
    expect(readWalkHold("sonnet", "bucket-a", "sess-1")).toBeNull();
    // The switch allows it.
    writeWalkHold({ ...WRITE, isLastRung: true, allowLastRung: true });
    expect(readWalkHold("sonnet", "bucket-a", "sess-1")).not.toBeNull();
  });

  test("W7: the contention signal is fresh only inside the window, and it is per bucket", () => {
    const now = 2_000_000;
    expect(nominalBucketContended("sonnet", "bucket-a", 30_000, now)).toBe(false);
    noteNominalOverload("sonnet", "bucket-a", now);
    expect(nominalBucketContended("sonnet", "bucket-a", 30_000, now + 29_999)).toBe(true);
    expect(nominalBucketContended("sonnet", "bucket-a", 30_000, now + 30_001)).toBe(false);
    // Another bucket: no contention of its own.
    expect(nominalBucketContended("sonnet", "bucket-b", 30_000, now)).toBe(false);
    // A zero window: never fresh.
    expect(nominalBucketContended("sonnet", "bucket-a", 0, now)).toBe(false);
  });
});
