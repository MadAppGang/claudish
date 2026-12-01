import type { AccountView } from "../auth/accounts/account-view.js";
import type { AccountDescription, PoolDescription } from "../auth/accounts/pool.js";
import type { AccountProvider } from "../auth/accounts/types.js";
import { setKeychainTestDeps } from "../providers/keychain.js";
import type { ProviderAccounts } from "./provider-accounts.js";
import type { ProviderDef } from "./providers.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { describe, expect, test } = await import("bun:test");
const {
  accountKeyAction,
  confirmsAccountRemoval,
  moveProviderCursor,
  providerListRows,
  readProviderAccounts,
  refreshProviderUsage,
  selectedAccountOf,
} = await import("./provider-accounts.js");
const { loginArgs, loginCommandText, providerAccountLoginAction, providerLoginAction } =
  await import("./providers.js");
const { parseAccountArgv } = await import("../accounts-cli/grammar.js");

/** The argv the TUI spawns, as the account verbs parse it. */
function parsedVerb(argv: string[] | false) {
  if (!argv) throw new Error("no argv");
  const parsed = parseAccountArgv(argv);
  if (!parsed.ok) throw new Error(parsed.stderr);
  const { verb, provider, account, yes, deleteFile } = parsed.command;
  return { verb, provider: provider?.entry.key, account, yes, deleteFile };
}

const NOW = Date.parse("2026-09-12T12:00:00.000Z");

function provider(name: string, extra: Partial<ProviderDef> = {}): ProviderDef {
  return {
    name,
    catalogName: name,
    displayName: name,
    apiKeyEnvVar: "",
    description: "",
    keyUrl: "",
    ...extra,
  };
}

const codex = provider("openai-codex", { displayName: "OpenAI Codex", oauthSlug: "codex" });
const kimi = provider("kimi", { oauthSlug: "kimi" });
const groq = provider("groq");

function account(label: string, email?: string): AccountDescription {
  const ref = { provider: "openai-codex" as const, id: `id-${label}`, label };
  return {
    ref,
    record: {
      id: ref.id,
      label,
      provider: "openai-codex",
      identity: { ...(email ? { email } : {}), chatgptAccountId: `chatgpt-${label}` },
      store: "file",
      enabled: true,
      addedAt: "2026-09-01T00:00:00.000Z",
      legacy: false,
    },
    state: {},
    stateFailed: false,
    isActive: label === "work",
    pressure: null,
    eligible: true,
    blocker: null,
    store: "plaintext file (0600)",
  };
}

function poolOf(accounts: AccountDescription[]): PoolDescription {
  return {
    provider: "openai-codex",
    accounts,
    switchAt: 0.9,
    switchAtByWindow: {},
    strategy: "sticky",
    poolEnabled: true,
    dropped: [],
    sources: {} as PoolDescription["sources"],
  };
}

function read(accounts: AccountDescription[] | Error): ProviderAccounts {
  const asked: AccountProvider[] = [];
  const result = readProviderAccounts(
    [codex, kimi, groq],
    (p) => {
      asked.push(p);
      if (accounts instanceof Error) throw accounts;
      return poolOf(accounts);
    },
    NOW
  );
  // Only claudish providers that keep an account list are asked.
  expect(asked).toEqual(["openai-codex"]);
  return result;
}

describe("readProviderAccounts", () => {
  test("no accounts: no children", () => {
    expect(read([])).toEqual({});
  });

  test("one account: no children, the provider row looks as before", () => {
    expect(read([account("default")])).toEqual({});
  });

  test("two accounts: one child per account, in account-list order", () => {
    const result = read([account("work", "me@work.example"), account("home")]);
    const views = result["openai-codex"] as AccountView[];
    expect(views.map((v) => v.label)).toEqual(["work", "home"]);
    expect(views[0]?.identity).toBe("me@work.example");
    expect(views[0]?.status).toBe("active");
    expect(views[1]?.identity).toBe("chatgpt-home");
    expect(views[1]?.status).toBe("ready");
  });

  test("an unreadable account list: no children, never an error", () => {
    expect(read(new Error("could not read the openai-codex account list"))).toEqual({});
  });
});

describe("providerListRows", () => {
  const accounts = read([account("work"), account("home")]);

  test("a provider with 0 or 1 account is one row", () => {
    expect(providerListRows([kimi, groq], {})).toEqual([
      { kind: "provider", providerIndex: 0 },
      { kind: "provider", providerIndex: 1 },
    ]);
  });

  test("a provider with 2 accounts is followed by one nested row per account", () => {
    expect(providerListRows([kimi, codex, groq], accounts)).toEqual([
      { kind: "provider", providerIndex: 0 },
      { kind: "provider", providerIndex: 1 },
      { kind: "account", providerIndex: 1, accountIndex: 0, last: false },
      { kind: "account", providerIndex: 1, accountIndex: 1, last: true },
      { kind: "provider", providerIndex: 2 },
    ]);
  });
});

describe("moveProviderCursor", () => {
  const accounts = read([account("work"), account("home")]);
  const rows = providerListRows([kimi, codex, groq], accounts);

  test("down walks provider rows and account rows as one list", () => {
    let cursor = { providerIndex: 0, accountIndex: null as number | null };
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      seen.push(`${cursor.providerIndex}:${cursor.accountIndex}`);
      cursor = moveProviderCursor(rows, cursor, 1);
    }
    expect(seen).toEqual(["0:null", "1:null", "1:0", "1:1", "2:null"]);
    // Clamped at the bottom.
    expect(cursor).toEqual({ providerIndex: 2, accountIndex: null });
  });

  test("up from the provider after the children lands on the last account", () => {
    expect(moveProviderCursor(rows, { providerIndex: 2, accountIndex: null }, -1)).toEqual({
      providerIndex: 1,
      accountIndex: 1,
    });
    expect(moveProviderCursor(rows, { providerIndex: 0, accountIndex: null }, -1)).toEqual({
      providerIndex: 0,
      accountIndex: null,
    });
  });

  test("a cursor on an account that is gone falls back to its provider row", () => {
    expect(moveProviderCursor(rows, { providerIndex: 0, accountIndex: 3 }, 1)).toEqual({
      providerIndex: 1,
      accountIndex: null,
    });
  });
});

describe("selectedAccountOf", () => {
  const accounts = read([account("work"), account("home")]);

  test("names the account under the cursor, and nothing on a provider row", () => {
    expect(selectedAccountOf(codex, 1, accounts)?.label).toBe("home");
    expect(selectedAccountOf(codex, null, accounts)).toBeNull();
    expect(selectedAccountOf(kimi, 0, accounts)).toBeNull();
    expect(selectedAccountOf(codex, 5, accounts)).toBeNull();
  });
});

describe("login actions", () => {
  test("the provider row keeps `claudish login codex`", () => {
    const action = providerLoginAction(codex);
    expect(action).toEqual({ kind: "claudish", slug: "codex" });
    expect(action?.kind === "claudish" && loginArgs(action)).toEqual(["login", "codex"]);
  });

  test("an account row logs in that account by label", () => {
    const action = providerAccountLoginAction(codex, "home");
    expect(action).toEqual({ kind: "claudish-account-login", vendor: "codex", label: "home" });
    expect(action && loginArgs(action)).toEqual(["login", "codex", "home"]);
    expect(action && loginCommandText(action)).toBe("claudish login codex home");
  });

  test("a label with shell metacharacters is passed as one argument and quoted for display", () => {
    const action = providerAccountLoginAction(codex, "my work");
    expect(action && loginArgs(action)).toEqual(["login", "codex", "my work"]);
    expect(action && loginCommandText(action)).toBe("claudish login codex 'my work'");
  });

  test("a provider with no account list has no account login", () => {
    expect(providerAccountLoginAction(kimi, "x")).toBeUndefined();
  });

  test("the display text of the other logins is unchanged", () => {
    expect(loginCommandText({ kind: "claudish", slug: "kimi" })).toBe("claudish login kimi");
    expect(loginCommandText({ kind: "gcloud-adc" })).toBe("gcloud auth application-default login");
  });
});

describe("accountKeyAction", () => {
  const accounts = read([account("work", "me@work.example"), account("home")]);
  const work = selectedAccountOf(codex, 0, accounts);

  test("a on the provider row runs `claudish add codex`", () => {
    const outcome = accountKeyAction("a", codex, null);
    expect(outcome).toEqual({
      kind: "run",
      action: { kind: "claudish-account-add", vendor: "codex" },
    });
    const argv = outcome?.kind === "run" && loginArgs(outcome.action);
    expect(argv).toEqual(["add", "codex"]);
    expect(parsedVerb(argv)).toMatchObject({ verb: "add", provider: "codex", account: undefined });
  });

  test("a on an account row also adds an account", () => {
    expect(accountKeyAction("a", codex, work)).toEqual({
      kind: "run",
      action: { kind: "claudish-account-add", vendor: "codex" },
    });
  });

  test("d on the provider row removes nothing and says to pick an account", () => {
    expect(accountKeyAction("d", codex, null)).toEqual({
      kind: "status",
      text: "Select an account row under OpenAI Codex to remove it.",
    });
  });

  test("d on an account row asks first, naming the label and the email", () => {
    const outcome = accountKeyAction("d", codex, work);
    expect(outcome).toEqual({
      kind: "confirm",
      question: "Remove Codex account work (me@work.example)? Its login is deleted. y/N",
      action: {
        kind: "claudish-account-remove",
        vendor: "codex",
        label: "work",
        deleteFile: false,
      },
    });
    const argv = outcome?.kind === "confirm" && loginArgs(outcome.action);
    expect(argv).toEqual(["remove", "codex", "work", "--yes"]);
    expect(parsedVerb(argv)).toMatchObject({
      verb: "remove",
      provider: "codex",
      account: "work",
      yes: true,
      deleteFile: false,
    });
  });

  test("removing the legacy-file login passes --delete-file", () => {
    const legacy = { ...(work as AccountView), label: "default", legacyFile: true };
    const outcome = accountKeyAction("d", codex, legacy);
    const argv = outcome?.kind === "confirm" && loginArgs(outcome.action);
    expect(argv).toEqual(["remove", "codex", "default", "--yes", "--delete-file"]);
    expect(parsedVerb(argv)).toMatchObject({
      verb: "remove",
      provider: "codex",
      account: "default",
      yes: true,
      deleteFile: true,
    });
  });

  test("only y confirms a removal; N, Enter and anything else keep the account", () => {
    expect(confirmsAccountRemoval("y")).toBe(true);
    for (const key of ["n", "return", "escape", "Y ", "d"]) {
      expect(confirmsAccountRemoval(key)).toBe(false);
    }
  });

  test("a provider with no account list ignores a and d", () => {
    expect(accountKeyAction("a", kimi, null)).toBeNull();
    expect(accountKeyAction("d", kimi, null)).toBeNull();
    expect(accountKeyAction("p", kimi, null)).toBeNull();
  });

  test("p on an account row runs `claudish switch codex <label>`", () => {
    const outcome = accountKeyAction("p", codex, work);
    expect(outcome).toEqual({
      kind: "run",
      action: { kind: "claudish-account-use", vendor: "codex", label: "work" },
    });
    const argv = outcome?.kind === "run" && loginArgs(outcome.action);
    expect(argv).toEqual(["switch", "codex", "work"]);
    expect(parsedVerb(argv)).toMatchObject({ verb: "switch", provider: "codex", account: "work" });
  });

  test("p on the provider row, the preferred account or a disabled one runs nothing", () => {
    expect(accountKeyAction("p", codex, null)).toEqual({
      kind: "status",
      text: "Select an account row under OpenAI Codex to use it first.",
    });
    expect(accountKeyAction("p", codex, { ...(work as AccountView), preferred: true })).toEqual({
      kind: "status",
      text: "work is already used first.",
    });
    expect(accountKeyAction("p", codex, { ...(work as AccountView), enabled: false })?.kind).toBe(
      "status"
    );
  });
});

describe("refreshProviderUsage", () => {
  test("reads each account of a provider with an account list, once, and no other provider", async () => {
    const asked: string[] = [];
    const read: string[] = [];
    const count = await refreshProviderUsage(
      [codex, kimi, groq],
      async (account) => {
        read.push(account.label);
      },
      (p) => {
        asked.push(p);
        return ["work", "home"].map((label) => ({ provider: p, id: `id-${label}`, label }));
      }
    );
    expect(asked).toEqual(["openai-codex"]);
    expect(read).toEqual(["work", "home"]);
    expect(count).toBe(2);
  });

  test("one failed read leaves the others, and an unreadable account list reads nothing", async () => {
    const read: string[] = [];
    const count = await refreshProviderUsage(
      [codex],
      async (account) => {
        if (account.label === "work") throw new Error("simulated read failure");
        read.push(account.label);
      },
      (p) => ["work", "home"].map((label) => ({ provider: p, id: `id-${label}`, label }))
    );
    expect(read).toEqual(["home"]);
    expect(count).toBe(1);
    expect(
      await refreshProviderUsage(
        [codex],
        async () => {},
        () => {
          throw new Error("simulated unreadable account list");
        }
      )
    ).toBe(0);
  });
});
