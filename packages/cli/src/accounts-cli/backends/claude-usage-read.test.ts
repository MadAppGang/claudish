/**
 * Which token reads a Claude account's usage, by who holds it: claudish's own
 * login for a row claudish holds; Claude Code's item, under a read grant, only
 * for the row that item's login is; otherwise none, and the row's usage is
 * unavailable. No refresh and no retry on a 401.
 */

import { setKeychainTestDeps } from "../../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({
  platform: () => "darwin",
  run: noSecurity,
  runAsync: noSecurity,
  spawnAsync: noSecurity,
});

const { afterAll, describe, expect, test } = await import("bun:test");
const { readClaudeUsages, USAGE_REASON } = await import("./claude-usage-read.js");
type Sources = Parameters<typeof readClaudeUsages>[0];
type ClaudeUsageRead = import("../../auth/claude-oauth.js").ClaudeUsageRead;

afterAll(() => setKeychainTestDeps(null));

const BINDING = {
  backend: "keychain-file" as const,
  service: "Claude Code-credentials",
  keychainAccount: "tester",
  configDir: "/cfg",
  keychainFile: "/cfg/k",
};
const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const OWN = "sk-ant-oat-own-secret";
const ITEM = "sk-ant-oat-item-secret";
const USAGE = {
  windows: [{ slot: "5h", displayId: "5h", lengthMinutes: 300, usedFraction: 0.23 }],
  observedAt: 1,
};

function row(id: string, holder: Sources["rows"][number]["holder"]) {
  return {
    ref: { provider: "native-anthropic" as const, id, label: id },
    record: { id, identity: { accountUuid: `${id}-uuid`, organizationUuid: ORG } },
    holder,
  };
}

function sources(over: Partial<Sources> & Pick<Sources, "rows">): {
  src: Sources;
  fetched: string[];
  recorded: string[];
  ownAsked: string[];
  itemReads: () => number;
} {
  const fetched: string[] = [];
  const recorded: string[] = [];
  const ownAsked: string[] = [];
  let itemReads = 0;
  const src: Sources = {
    ownToken: async (ref) => {
      ownAsked.push(ref.id);
      return OWN;
    },
    itemLogin: async () => {
      itemReads++;
      return {
        key: { accountUuid: "held-uuid", organizationUuid: ORG },
        accessToken: ITEM,
        binding: BINDING,
      };
    },
    fetchUsage: async (token): Promise<ClaudeUsageRead> => {
      fetched.push(token);
      return { ok: true, usage: USAGE };
    },
    record: async (ref) => {
      recorded.push(ref.id);
    },
    ...over,
  };
  return { src, fetched, recorded, ownAsked, itemReads: () => itemReads };
}

test("a row claudish holds reads with its own login and is recorded", async () => {
  const s = sources({ rows: [row("mine", { kind: "claudish" })] });
  const read = await readClaudeUsages(s.src);
  expect(read.get("mine")).toEqual({ kind: "read", usage: USAGE });
  expect(s.fetched).toEqual([OWN]);
  expect(s.recorded).toEqual(["mine"]);
  expect(s.itemReads()).toBe(0);
});

test("a row Claude Code holds reads with the item's token, never claudish's login", async () => {
  const s = sources({
    rows: [row("held", { kind: "claude-code", item: BINDING })],
    ownToken: async () => {
      throw new Error("claudish's store was read for a row Claude Code holds");
    },
  });
  const read = await readClaudeUsages(s.src);
  expect(read.get("held")).toEqual({ kind: "read", usage: USAGE });
  expect(s.fetched).toEqual([ITEM]);
});

test("a row whose holder is unknown reads only through the item, never claudish's login", async () => {
  const s = sources({
    rows: [row("held", { kind: "unknown", reason: "owner-absent" })],
    ownToken: async () => {
      throw new Error("claudish's store was read for a row of unknown holder");
    },
  });
  expect((await readClaudeUsages(s.src)).get("held")?.kind).toBe("read");
});

test("the item holding another account leaves the row unavailable and sends nothing", async () => {
  const s = sources({ rows: [row("other", { kind: "claude-code", item: BINDING })] });
  const read = await readClaudeUsages(s.src);
  expect(read.get("other")?.kind).toBe("unavailable");
  expect(s.fetched).toEqual([]);
});

test("each cause of a missing reading has its own plain reason", async () => {
  const held = row("held", { kind: "claude-code", item: BINDING });
  const reasons = async (over: Partial<Sources>) => {
    const s = sources({ rows: [held], ...over });
    return (await readClaudeUsages(s.src)).get("held");
  };
  expect(await reasons({ itemLogin: async () => null })).toEqual({
    kind: "unavailable",
    reason: USAGE_REASON.itemEmpty,
  });
  expect(
    await reasons({
      itemLogin: async () => {
        throw new Error(`security failed for ${ITEM}`);
      },
    })
  ).toEqual({ kind: "unavailable", reason: USAGE_REASON.itemUnreadable });
  // The item's login is another configured row: named by its email.
  expect(
    await reasons({
      identities: [
        { id: "held", identity: { accountUuid: "held-uuid-2", organizationUuid: ORG } },
        {
          id: "mine",
          identity: { accountUuid: "held-uuid", organizationUuid: ORG, email: "i@example.invalid" },
        },
      ],
    })
  ).toEqual({
    kind: "unavailable",
    reason:
      "Claude Code is logged in to i@example.invalid, and claudish has no login for this one.",
  });
  // The item's login is no configured row.
  expect(
    await reasons({
      itemLogin: async () => ({
        key: { accountUuid: "stranger-uuid" },
        accessToken: ITEM,
        binding: BINDING,
      }),
    })
  ).toEqual({ kind: "unavailable", reason: USAGE_REASON.unknownAccount });
});

test("the item of another configuration directory is not read for a row held there", async () => {
  const s = sources({
    rows: [row("held", { kind: "claude-code", item: { ...BINDING, configDir: "/elsewhere" } })],
  });
  expect((await readClaudeUsages(s.src)).get("held")?.kind).toBe("unavailable");
  expect(s.fetched).toEqual([]);
});

test("the item is read once for several rows", async () => {
  const s = sources({
    rows: [
      row("held", { kind: "claude-code", item: BINDING }),
      row("other", { kind: "unknown", reason: "owner-absent" }),
    ],
  });
  await readClaudeUsages(s.src);
  expect(s.itemReads()).toBe(1);
});

test("401 leaves the row unavailable, with one request and nothing recorded", async () => {
  const s = sources({
    rows: [row("mine", { kind: "claudish" })],
    fetchUsage: async (token) => {
      s.fetched.push(token);
      return { ok: false, status: 401, reason: "HTTP 401" };
    },
  });
  const read = await readClaudeUsages(s.src);
  expect(read.get("mine")).toEqual({ kind: "unavailable", reason: "HTTP 401" });
  expect(s.fetched).toHaveLength(1);
  expect(s.recorded).toEqual([]);
});

test("a token that cannot be had (a failed refresh) leaves the row unavailable", async () => {
  const s = sources({
    rows: [row("mine", { kind: "claudish" })],
    ownToken: async () => {
      throw new Error(`refresh refused for ${OWN}`);
    },
  });
  const read = await readClaudeUsages(s.src);
  expect(read.get("mine")?.kind).toBe("unavailable");
  expect(JSON.stringify([...read])).not.toContain(OWN);
});

test("a read past the deadline leaves the row unavailable without waiting for it", async () => {
  const s = sources({
    rows: [row("mine", { kind: "claudish" })],
    fetchUsage: () => new Promise(() => {}),
    deadlineMs: 30,
  });
  const started = Date.now();
  const read = await readClaudeUsages(s.src);
  expect(read.get("mine")?.kind).toBe("unavailable");
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("no output carries a token", async () => {
  const s = sources({
    rows: [
      row("mine", { kind: "claudish" }),
      row("held", { kind: "claude-code", item: BINDING }),
      row("other", { kind: "claude-code", item: BINDING }),
    ],
  });
  const text = JSON.stringify([...(await readClaudeUsages(s.src))]);
  expect(text).not.toContain(OWN);
  expect(text).not.toContain(ITEM);
});

const PROFILE = {
  accountUuid: "mine-uuid",
  organizationUuid: ORG,
  email: "mine@example.invalid",
  orgName: "Passflow",
  planName: "Ultra",
};

test("a row without its plan name or organization name reads the profile with the same token once", async () => {
  const profileTokens: string[] = [];
  const saved: { id: string; email?: string }[] = [];
  const s = sources({
    rows: [row("mine", { kind: "claudish" })],
    fetchProfile: async (token) => {
      profileTokens.push(token);
      return PROFILE;
    },
    saveIdentity: async (id, profile) => {
      saved.push({ id, ...(profile.email ? { email: profile.email } : {}) });
      return true;
    },
  });
  const read = await readClaudeUsages(s.src);
  expect(read.get("mine")).toEqual({ kind: "read", usage: USAGE });
  expect(profileTokens).toEqual([OWN]);
  expect(saved).toEqual([{ id: "mine", email: "mine@example.invalid" }]);
});

test("a row with its plan name and organization name reads no profile", async () => {
  const full = row("mine", { kind: "claudish" });
  const s = sources({
    rows: [
      {
        ...full,
        record: {
          ...full.record,
          identity: { ...full.record.identity, planName: "Ultra", orgName: "Passflow" },
        },
      },
    ],
    fetchProfile: async () => {
      throw new Error("a profile was read for a complete row");
    },
  });
  const read = await readClaudeUsages(s.src);
  expect(read.get("mine")).toEqual({ kind: "read", usage: USAGE });
});

test("a failed profile read leaves the usage reading as it is", async () => {
  const s = sources({
    rows: [row("mine", { kind: "claudish" })],
    fetchProfile: async () => {
      throw new Error("profile down");
    },
    saveIdentity: async () => {
      throw new Error("nothing to save");
    },
  });
  const read = await readClaudeUsages(s.src);
  expect(read.get("mine")).toEqual({ kind: "read", usage: USAGE });
});

test("a row with no token reads no profile", async () => {
  const s = sources({
    rows: [row("mine", { kind: "claudish" })],
    ownToken: async () => null,
    fetchProfile: async () => {
      throw new Error("a profile was read without a token");
    },
  });
  const read = await readClaudeUsages(s.src);
  expect(read.get("mine")?.kind).toBe("unavailable");
});

describe("every skipped or empty profile repair is logged, with the row and the cause", () => {
  async function debugOf(over: Partial<Sources>): Promise<string[]> {
    const lines: string[] = [];
    const s = sources({
      rows: [row("mine", { kind: "claudish" })],
      debug: (line) => lines.push(line),
      ...over,
    });
    await readClaudeUsages(s.src);
    return lines;
  }

  test("no token", async () => {
    expect(
      await debugOf({ ownToken: async () => null, fetchProfile: async () => PROFILE })
    ).toEqual([`[usage] mine: no profile read: ${USAGE_REASON.noLongerClaudish}`]);
  });

  test("a failed profile read", async () => {
    const lines = await debugOf({
      fetchProfile: async () => {
        throw new Error("HTTP 403");
      },
    });
    expect(lines).toEqual(["[usage] mine: profile read failed: HTTP 403"]);
  });

  test("a profile without the missing fields", async () => {
    const lines = await debugOf({
      fetchProfile: async () => ({ accountUuid: "mine-uuid", organizationUuid: ORG }),
      saveIdentity: async () => true,
    });
    expect(lines).toEqual(["[usage] mine: the profile has no plan name, no organization name"]);
  });

  test("a save that matched no row", async () => {
    const lines = await debugOf({
      fetchProfile: async () => PROFILE,
      saveIdentity: async () => false,
    });
    expect(lines).toEqual([
      "[usage] mine: profile fields not saved: the profile is another login, or nothing changed",
    ]);
  });

  test("a save that failed", async () => {
    const lines = await debugOf({
      fetchProfile: async () => PROFILE,
      saveIdentity: async () => {
        throw new Error("config locked");
      },
    });
    expect(lines).toEqual(["[usage] mine: profile fields not saved: config locked"]);
  });

  test("a saved profile logs nothing", async () => {
    expect(
      await debugOf({ fetchProfile: async () => PROFILE, saveIdentity: async () => true })
    ).toEqual([]);
  });
});
