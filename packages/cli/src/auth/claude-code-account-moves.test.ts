/**
 * Approving Claude Code's account moves: the key in Claude Code's own format, the ordered pairs not
 * approved yet, the check that the installed Claude Code still reads them, and the writer that only
 * adds keys to `approvedAccountMoves` under Claude Code's config lock, every other byte kept.
 * Every file is a scratch file; nothing reads the user's own config.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountMoveKey,
  accountMovesFact,
  moveAccountsOf,
  unapprovedMoves,
} from "./claude-code-account-moves.js";
import {
  ClaudeCodeApprovalsWithdrawnError,
  ClaudeCodeConfigChangedError,
  ClaudeCodeConfigLockHeldError,
  ClaudeCodeConfigLockInvalidError,
  ClaudeCodeConfigMissingError,
  ClaudeCodeConfigReadError,
  ClaudeCodeConfigUnreadableError,
  ClaudeCodeConfigWriteAbortedError,
  addClaudeCodeApprovedAccountMoves,
  readApprovedAccountMoves,
  spliceApprovedAccountMoves,
  writeClaudeCodeOauthAccount,
} from "./claude-code-config-file.js";

let dir = "";
let file = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudish-account-moves-"));
  file = join(dir, ".claude.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the key", () => {
  test("is Claude Code's: login:<account>:<organization>, >, the same for the login now", () => {
    expect(
      accountMoveKey(
        { accountUuid: "acc-a", organizationUuid: "org-a" },
        { accountUuid: "acc-b", organizationUuid: "org-b" }
      )
    ).toBe("login:acc-a:org-a>login:acc-b:org-b");
    // No organization: an empty part, the colon kept.
    expect(accountMoveKey({ accountUuid: "acc-a" }, { accountUuid: "acc-b" })).toBe(
      "login:acc-a:>login:acc-b:"
    );
  });
});

describe("the pairs not approved", () => {
  const a = {
    id: "1",
    accountUuid: "acc-a",
    organizationUuid: "org-a",
    email: "a@example.invalid",
  };
  const b = { id: "2", accountUuid: "acc-b", email: "b@example.invalid" };
  const c = { id: "3", accountUuid: "acc-c", organizationUuid: "org-c" };
  test("every ordered pair of distinct logins, less the ones approved as true", () => {
    const all = unapprovedMoves([a, b, c], {});
    expect(all).toHaveLength(6);
    const approved = { [accountMoveKey(a, b)]: true, [accountMoveKey(b, a)]: false };
    const left = unapprovedMoves([a, b, c], approved).map((m) => m.key);
    expect(left).toHaveLength(4);
    expect(left).not.toContain(accountMoveKey(a, b));
    // A held `false` is the user's own decision: never proposed again.
    expect(left).not.toContain(accountMoveKey(b, a));
  });

  test("a new account brings new pairs; two rows of one login are one login", () => {
    const approvedAll = Object.fromEntries(unapprovedMoves([a, b], {}).map((m) => [m.key, true]));
    expect(unapprovedMoves([a, b], approvedAll)).toEqual([]);
    expect(unapprovedMoves([a, b, c], approvedAll)).toHaveLength(4);
    expect(unapprovedMoves([a, { ...a, id: "9" }], {})).toEqual([]);
  });
});

describe("the installed Claude Code still reads them", () => {
  // As Claude Code 2.1.337 has it (minified names vary between builds).
  const READS =
    'function UAi(n,e){if(n?.via!=="login"||e?.via!=="login")return;return[n,e].map((o)=>`${o.via}:${o.accountUuid}:${o.organizationUuid??""}`).join(">")}' +
    "function Uzd(n,e){let o=UAi(n,e);return o!==void 0&&ye().approvedAccountMoves?.[o]===!0}";
  test("the lookup against true, and the key built the way claudish writes it", () => {
    expect(accountMovesFact(READS)).toEqual({ ok: true });
    // Other minified names read the same.
    const renamed = READS.replaceAll("(o)=>`${o.", "(q)=>`${q.").replaceAll("${o.", "${q.");
    expect(accountMovesFact(renamed)).toEqual({ ok: true });
  });
  test("a lookup without that key, a key without that lookup, or no binary: not offered", () => {
    expect(accountMovesFact("ye().approvedAccountMoves?.[o]===!0").ok).toBe(false);
    expect(accountMovesFact(READS.replace("approvedAccountMoves", "approvedMoves")).ok).toBe(false);
    expect(accountMovesFact(READS.replace('join(">")', 'join("|")')).ok).toBe(false);
    expect(accountMovesFact("nothing here").ok).toBe(false);
    expect(accountMovesFact(null).ok).toBe(false);
  });
  test("the lookup must use the builder's result unchanged: a prefixed or rebuilt key fails", () => {
    // The builder unchanged, but the lookup reads `"v2:" + build(...)`: claudish's keys are ignored.
    const prefixed = READS.replace("let o=UAi(n,e);", 'let o="v2:"+UAi(n,e);');
    expect(accountMovesFact(prefixed).ok).toBe(false);
    // The lookup keyed by something other than the builder's result.
    const other = READS.replace("approvedAccountMoves?.[o]", 'approvedAccountMoves?.["v2:"+o]');
    expect(accountMovesFact(other).ok).toBe(false);
    // The builder and the lookup in separate places, not linked: not one fact.
    const unlinked =
      "function Uzd(n,e){let o=Zz(n,e);return o!==void 0&&ye().approvedAccountMoves?.[o]===!0}" +
      READS.slice(0, READS.indexOf("function Uzd"));
    expect(accountMovesFact(unlinked).ok).toBe(false);
  });
});

describe("the writer adds keys only", () => {
  const RAW = `{
  "numStartups": 12,
  "oauthAccount": {
    "accountUuid": "acc-a"
  },
  "approvedAccountMoves": {
    "login:x:>login:y:": true,
    "login:p:>login:q:": false
  },
  "tipsHistory": {"a": 1}
}
`;

  test("into the existing object, in Claude Code's key format, every other byte kept", async () => {
    writeFileSync(file, RAW);
    const key = accountMoveKey(
      { accountUuid: "acc-a", organizationUuid: "org-a" },
      { accountUuid: "acc-b" }
    );
    const out = await addClaudeCodeApprovedAccountMoves(file, [key, "login:p:>login:q:"], 1_000);
    // A key already there (even false) is never changed.
    expect(out.added).toEqual([key]);
    const raw = readFileSync(file, "utf8");
    expect(raw.replace(`,\n    ${JSON.stringify(key)}: true`, "")).toBe(RAW);
    expect(readApprovedAccountMoves(file)).toEqual({
      "login:x:>login:y:": true,
      "login:p:>login:q:": false,
      "login:acc-a:org-a>login:acc-b:": true,
    });
  });

  test("an object added last when the file has none, the rest unchanged", () => {
    const raw = `{\n  "numStartups": 1\n}\n`;
    const next = spliceApprovedAccountMoves(raw, ["login:a:>login:b:"]);
    expect(next).toBe(
      `{\n  "numStartups": 1,\n  "approvedAccountMoves": {\n    "login:a:>login:b:": true\n  }\n}\n`
    );
    expect(JSON.parse(next)).toEqual({
      numStartups: 1,
      approvedAccountMoves: { "login:a:>login:b:": true },
    });
  });

  test("nothing to add writes nothing", async () => {
    writeFileSync(file, RAW);
    const out = await addClaudeCodeApprovedAccountMoves(file, ["login:x:>login:y:"], 1_000);
    expect(out.added).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(RAW);
  });

  test("under Claude Code's config lock: a held lock refuses, and two writers both land", async () => {
    writeFileSync(file, RAW);
    mkdirSync(`${file}.lock`);
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 50)
    ).rejects.toBeInstanceOf(ClaudeCodeConfigLockHeldError);
    expect(readFileSync(file, "utf8")).toBe(RAW);
    rmSync(`${file}.lock`, { recursive: true });
    await Promise.all([
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 2_000),
      addClaudeCodeApprovedAccountMoves(file, ["login:b:>login:a:"], 2_000),
    ]);
    const moves = readApprovedAccountMoves(file);
    expect(moves["login:a:>login:b:"]).toBe(true);
    expect(moves["login:b:>login:a:"]).toBe(true);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  test("a file that does not parse is copied aside and refused, never replaced", async () => {
    writeFileSync(file, "{ not json");
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 1_000)
    ).rejects.toBeInstanceOf(ClaudeCodeConfigUnreadableError);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    expect(readdirSync(dir).some((f) => f.startsWith(".claude.json.unreadable-"))).toBe(true);
  });

  test("a splice that would not land as keys only (a duplicate key) writes nothing", async () => {
    // JSON.parse keeps the last of two keys; the splice would add to the first, so the check refuses.
    const dup = `{\n  "approvedAccountMoves": {},\n  "approvedAccountMoves": {"login:x:>login:y:": true}\n}\n`;
    writeFileSync(file, dup);
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 1_000)
    ).rejects.toThrow("without changing other settings");
    expect(readFileSync(file, "utf8")).toBe(dup);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  test("an empty object keeps its own whitespace around the inserted entries", () => {
    const flat = `{"numStartups": 1, "approvedAccountMoves": {   }}`;
    expect(spliceApprovedAccountMoves(flat, ["login:a:>login:b:"])).toBe(
      `{"numStartups": 1, "approvedAccountMoves": {"login:a:>login:b:": true   }}`
    );
    const lines = `{\n  "approvedAccountMoves": {\n  },\n  "n": 1\n}\n`;
    expect(spliceApprovedAccountMoves(lines, ["login:a:>login:b:", "login:b:>login:a:"])).toBe(
      `{\n  "approvedAccountMoves": {\n    "login:a:>login:b:": true,\n    "login:b:>login:a:": true\n  },\n  "n": 1\n}\n`
    );
  });

  test("a file changed by another writer after the read under the lock: nothing is renamed over it", async () => {
    writeFileSync(file, RAW);
    const theirs = RAW.replace('"numStartups": 12', '"numStartups": 13');
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 1_000, {
        // Claude Code's unlocked fallback save lands between our read and our rename.
        beforeCompare: () => writeFileSync(file, theirs),
      })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigChangedError);
    expect(readFileSync(file, "utf8")).toBe(theirs);
    expect(existsSync(`${file}.lock`)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  test("the oauthAccount writer makes the same check before its rename", async () => {
    writeFileSync(file, RAW);
    const theirs = RAW.replace('"numStartups": 12', '"numStartups": 13');
    await expect(
      writeClaudeCodeOauthAccount(file, { accountUuid: "acc-b" }, 1_000, {
        beforeCompare: () => writeFileSync(file, theirs),
      })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigChangedError);
    expect(readFileSync(file, "utf8")).toBe(theirs);
  });

  test("a lock path that is not a directory is refused at once, not waited on", async () => {
    writeFileSync(file, RAW);
    writeFileSync(`${file}.lock`, "not a lock directory");
    const started = Date.now();
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 5_000)
    ).rejects.toBeInstanceOf(ClaudeCodeConfigLockInvalidError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(readFileSync(file, "utf8")).toBe(RAW);
  });

  test("the lock wait checks its deadline on every round, even when the lock keeps vanishing", async () => {
    writeFileSync(file, RAW);
    let clock = 0;
    let rounds = 0;
    // The lock exists at every mkdir and is gone at every stat: the loop must still end.
    const lock = `${file}.lock`;
    mkdirSync(lock);
    const out = addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 100, {
      now: () => clock,
      sleep: async () => {
        clock += 50;
      },
      statLock: () => {
        rounds += 1;
        clock += 10;
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
    });
    await expect(out).rejects.toBeInstanceOf(ClaudeCodeConfigLockHeldError);
    expect(rounds).toBeLessThan(50);
    rmSync(lock, { recursive: true });
  });

  test("an aborted run takes no lock and writes nothing; an abort during the lock wait ends it", async () => {
    writeFileSync(file, RAW);
    const done = new AbortController();
    done.abort();
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 1_000, {
        signal: done.signal,
      })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigWriteAbortedError);
    expect(existsSync(`${file}.lock`)).toBe(false);
    mkdirSync(`${file}.lock`);
    const later = new AbortController();
    setTimeout(() => later.abort(), 20);
    const started = Date.now();
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 5_000, {
        signal: later.signal,
      })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigWriteAbortedError);
    expect(Date.now() - started).toBeLessThan(1_000);
    rmSync(`${file}.lock`, { recursive: true });
    expect(readFileSync(file, "utf8")).toBe(RAW);
  });

  test("a missing file is refused, not created", async () => {
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 1_000)
    ).rejects.toBeInstanceOf(ClaudeCodeConfigMissingError);
    expect(existsSync(file)).toBe(false);
  });
});

const RAW = `{
  "numStartups": 12,
  "oauthAccount": {
    "accountUuid": "acc-a"
  },
  "approvedAccountMoves": {
    "login:x:>login:y:": true,
    "login:p:>login:q:": false
  },
  "tipsHistory": {"a": 1}
}
`;

describe("one read of the file, for the parse, the copy aside and the compare", () => {
  test("a valid config that appears after a missing file was read: nothing is written over it", async () => {
    const appeared = `${JSON.stringify({ numStartups: 3, theme: "dark" }, null, 2)}\n`;
    await expect(
      writeClaudeCodeOauthAccount(file, { accountUuid: "t" }, 100, {
        afterRead: () => writeFileSync(file, appeared),
      })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigChangedError);
    expect(readFileSync(file, "utf8")).toBe(appeared);
  });

  test("a valid config that replaces an unparseable one after the read: kept, and the copy is the bytes read", async () => {
    writeFileSync(file, "{not json");
    const appeared = `${JSON.stringify({ numStartups: 3, theme: "dark" }, null, 2)}\n`;
    await expect(
      writeClaudeCodeOauthAccount(file, { accountUuid: "t" }, 100, {
        now: () => 7,
        afterRead: () => writeFileSync(file, appeared),
      })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigChangedError);
    expect(readFileSync(file, "utf8")).toBe(appeared);
    expect(readFileSync(`${file}.unreadable-7`, "utf8")).toBe("{not json");
  });

  test("a file that exists but cannot be read is refused, never replaced by the account alone", async () => {
    writeFileSync(file, RAW);
    chmodSync(file, 0o000);
    try {
      await expect(
        writeClaudeCodeOauthAccount(file, { accountUuid: "t" }, 100)
      ).rejects.toBeInstanceOf(ClaudeCodeConfigReadError);
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readFileSync(file, "utf8")).toBe(RAW);
    expect(readdirSync(dir).filter((n) => n.includes("unreadable"))).toEqual([]);
  });
});

describe("the approvals decided under the lock and checked again before the rename", () => {
  test("follow turned off while the writer waited for the lock: nothing is added", async () => {
    writeFileSync(file, RAW);
    mkdirSync(`${file}.lock`);
    let follow = "on";
    const propose = (held: Readonly<Record<string, unknown>>) =>
      follow === "on"
        ? ["login:a:>login:b:", "login:b:>login:a:"].filter((k) => !(k in held))
        : null;
    const out = await addClaudeCodeApprovedAccountMoves(file, propose, 1_000, {
      sleep: async () => {
        // The user turns follow off, and the other writer lets go of the lock.
        follow = "off";
        rmSync(`${file}.lock`, { recursive: true });
      },
    }).catch((err: unknown) => err);
    expect(out).toBeInstanceOf(ClaudeCodeApprovalsWithdrawnError);
    expect(readFileSync(file, "utf8")).toBe(RAW);
  });

  test("the accounts changed between the decision and the rename: nothing is renamed", async () => {
    writeFileSync(file, RAW);
    let calls = 0;
    // The account list read right before the rename names another account.
    const propose = () => {
      calls += 1;
      const accounts = calls === 1 ? ["a", "b"] : ["a", "c"];
      return [`login:${accounts[0]}:>login:${accounts[1]}:`];
    };
    await expect(addClaudeCodeApprovedAccountMoves(file, propose, 100)).rejects.toBeInstanceOf(
      ClaudeCodeApprovalsWithdrawnError
    );
    expect(readFileSync(file, "utf8")).toBe(RAW);
  });
});

describe("the lock is removed or released only while it is the one judged", () => {
  test("a stale lock replaced by a live one before its removal is left alone", async () => {
    writeFileSync(file, RAW);
    const lock = `${file}.lock`;
    mkdirSync(lock);
    let calls = 0;
    const out = addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 60, {
      statLock: () => {
        calls += 1;
        // The first look finds the abandoned lock; every later look, a fresh one made since.
        return calls === 1
          ? { isDirectory: () => true, mtimeMs: 1, ino: 1, dev: 1 }
          : { isDirectory: () => true, mtimeMs: Date.now(), ino: 2, dev: 1 };
      },
    });
    await expect(out).rejects.toBeInstanceOf(ClaudeCodeConfigLockHeldError);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(RAW);
    rmSync(lock, { recursive: true });
  });

  test("a lock another writer made after this one lost its own is not released", async () => {
    writeFileSync(file, RAW);
    const lock = `${file}.lock`;
    await addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 100, {
      beforeCompare: () => {
        // Ours was removed (judged stale elsewhere) and another writer took the path.
        rmSync(lock, { recursive: true });
        mkdirSync(lock);
        const other = new Date(Date.now() + 5_000);
        utimesSync(lock, other, other);
      },
    });
    expect(existsSync(lock)).toBe(true);
    rmSync(lock, { recursive: true });
  });

  test("a stale lock that cannot be removed is waited on, one sleep a round, not spun on", async () => {
    writeFileSync(file, RAW);
    const lock = `${file}.lock`;
    mkdirSync(lock);
    writeFileSync(join(lock, "held"), "");
    const old = new Date(Date.now() - 11_000);
    utimesSync(lock, old, old);
    let sleeps = 0;
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 60, {
        sleep: async (ms) => {
          sleeps += 1;
          await Bun.sleep(ms);
        },
      })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigLockHeldError);
    expect(sleeps).toBeGreaterThan(0);
    rmSync(lock, { recursive: true });
  });

  test("a deadline passed by the time of the rename: nothing is written", async () => {
    writeFileSync(file, RAW);
    let clock = 1_000;
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 100, {
        now: () => clock,
        deadlineAt: 1_500,
        beforeCompare: () => {
          clock = 2_000;
        },
      })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigWriteAbortedError);
    expect(readFileSync(file, "utf8")).toBe(RAW);
  });
});

test("an empty top-level object keeps its own whitespace", () => {
  expect(spliceApprovedAccountMoves("{ \t }", ["login:a:>login:b:"])).toBe(
    '{"approvedAccountMoves": {"login:a:>login:b:": true} \t }'
  );
});

describe("the facts check reads the whole lookup and the builder it calls", () => {
  const READS =
    'function UAi(n,e){if(n?.via!=="login"||e?.via!=="login")return;return[n,e].map((o)=>`${o.via}:${o.accountUuid}:${o.organizationUuid??""}`).join(">")}' +
    "function Uzd(n,e){let o=UAi(n,e);return o!==void 0&&ye().approvedAccountMoves?.[o]===!0}";
  test("a condition appended to the lookup fails", () => {
    expect(accountMovesFact(READS)).toEqual({ ok: true });
    const appended = READS.replace("===!0}", "===!0&&policyAllowsMove()}");
    expect(accountMovesFact(appended).ok).toBe(false);
  });
  test("a lookup whose nearest function of that name is another one fails", () => {
    const twice = `${READS}function UAi(n,e){return"v2:"+n.accountUuid}`;
    expect(accountMovesFact(twice).ok).toBe(false);
  });
  test("a lookup that hands the builder other arguments fails", () => {
    expect(accountMovesFact(READS.replace("let o=UAi(n,e);", "let o=UAi(e,n);")).ok).toBe(false);
  });
});

describe("the accounts a pair is made of", () => {
  test("a held false is decided: never proposed again", () => {
    const a = { id: "1", accountUuid: "acc-a" };
    const b = { id: "2", accountUuid: "acc-b" };
    const left = unapprovedMoves([a, b], { [accountMoveKey(b, a)]: false }).map((m) => m.key);
    expect(left).toEqual([accountMoveKey(a, b)]);
  });
  test("a disabled row and a row with no account id make no pair", () => {
    expect(
      moveAccountsOf([
        { id: "1", identity: { accountUuid: "acc-a", organizationUuid: "o" } },
        { id: "2", enabled: false, identity: { accountUuid: "acc-b" } },
        { id: "3", identity: {} },
        { id: "4", enabled: true, identity: { accountUuid: "acc-d" } },
      ])
    ).toEqual([
      { id: "1", accountUuid: "acc-a", organizationUuid: "o" },
      { id: "4", accountUuid: "acc-d" },
    ]);
  });
});

describe("the last read before the rename is the config file's, the clock checked after it", () => {
  test("a config change made while the approvals are decided again: nothing is written", async () => {
    writeFileSync(file, RAW);
    const changed = RAW.replace('"numStartups": 12', '"numStartups": 13');
    let calls = 0;
    const propose = () => {
      calls += 1;
      // The second decision runs right before the rename; Claude Code saves meanwhile.
      if (calls === 2) writeFileSync(file, changed);
      return ["login:a:>login:b:"];
    };
    await expect(addClaudeCodeApprovedAccountMoves(file, propose, 100)).rejects.toBeInstanceOf(
      ClaudeCodeConfigChangedError
    );
    expect(readFileSync(file, "utf8")).toBe(changed);
  });

  test("the final account-list read crosses the deadline: nothing is written", async () => {
    writeFileSync(file, RAW);
    let clock = 1_000;
    let calls = 0;
    const propose = () => {
      calls += 1;
      if (calls === 2) clock = 2_000;
      return ["login:a:>login:b:"];
    };
    await expect(
      addClaudeCodeApprovedAccountMoves(file, propose, 100, { now: () => clock, deadlineAt: 1_500 })
    ).rejects.toBeInstanceOf(ClaudeCodeConfigWriteAbortedError);
    expect(readFileSync(file, "utf8")).toBe(RAW);
  });

  test("the config file's reread crosses the deadline: nothing is written, by either writer", async () => {
    writeFileSync(file, RAW);
    let clock = 1_000;
    const deps = {
      now: () => clock,
      deadlineAt: 1_500,
      afterReread: () => {
        clock = 2_000;
      },
    };
    await expect(
      addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 100, deps)
    ).rejects.toBeInstanceOf(ClaudeCodeConfigWriteAbortedError);
    expect(readFileSync(file, "utf8")).toBe(RAW);
    clock = 1_000;
    await expect(
      writeClaudeCodeOauthAccount(file, { accountUuid: "t" }, 100, deps)
    ).rejects.toBeInstanceOf(ClaudeCodeConfigWriteAbortedError);
    expect(readFileSync(file, "utf8")).toBe(RAW);
  });
});

test("a lock whose identity could not be read right after it was made is left for stale recovery", async () => {
  writeFileSync(file, RAW);
  await addClaudeCodeApprovedAccountMoves(file, ["login:a:>login:b:"], 100, {
    statLock: () => {
      throw Object.assign(new Error("lstat failed"), { code: "EIO" });
    },
  });
  // Never removed by path: the directory stays until it is stale.
  expect(existsSync(`${file}.lock`)).toBe(true);
  const stale = new Date(Date.now() - 20_000);
  utimesSync(`${file}.lock`, stale, stale);
  await addClaudeCodeApprovedAccountMoves(file, ["login:b:>login:a:"], 100);
  expect(existsSync(`${file}.lock`)).toBe(false);
  expect(readFileSync(file, "utf8")).toContain('"login:b:>login:a:": true');
});
