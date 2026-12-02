import { describe, expect, test } from "bun:test";
/** @jsxImportSource @opentui/react */
import { testRender } from "@opentui/react/test-utils";
import type { AccountView } from "../../auth/accounts/account-view.js";
import { type ProviderAccounts, providerListRows } from "../provider-accounts.js";
import type { ProviderDef } from "../providers.js";
import { ProvidersContent } from "./ProvidersContent.js";

// Catalog names no credential source knows, so readiness reads nothing real.
function provider(name: string): ProviderDef {
  return {
    name,
    catalogName: `zz-test-${name}`,
    displayName: name,
    apiKeyEnvVar: "",
    description: `${name} description`,
    keyUrl: "",
  };
}

function view(label: string, extra: Partial<AccountView> = {}): AccountView {
  return {
    label,
    legacy: false,
    legacyFile: false,
    enabled: true,
    active: false,
    preferred: false,
    status: "ready",
    identity: null,
    plan: null,
    usage: { kind: "unknown", text: "usage unknown" },
    stateUnreadable: false,
    resetText: null,
    needsLoginReason: null,
    loginCommand: `claudish login codex ${label}`,
    lastSeen: "never contacted · test store",
    ...extra,
  };
}

async function render(accounts: ProviderAccounts, accountIndex: number | null): Promise<string[]> {
  const providers = [provider("alpha"), provider("pooled"), provider("omega")];
  const { renderOnce, captureCharFrame, renderer } = await testRender(
    <ProvidersContent
      config={{} as never}
      displayProviders={providers}
      providerIndex={1}
      providerAccounts={accounts}
      providerRows={providerListRows(providers, accounts)}
      accountIndex={accountIndex}
      testResults={{}}
      localLiveness={{}}
      contentH={12}
      isInputMode={false}
      animTick={0}
    />,
    { width: 100, height: 12 }
  );
  try {
    await renderOnce();
    return captureCharFrame().split("\n");
  } finally {
    renderer.destroy();
  }
}

describe("ProvidersContent account rows", () => {
  test("a provider with two accounts shows one nested row per account", async () => {
    const lines = await render(
      {
        pooled: [
          view("work", {
            status: "active",
            active: true,
            identity: "me@work.example",
            plan: "pro",
            usage: {
              kind: "windows",
              windows: [
                {
                  name: "session",
                  usedPercent: 41,
                  text: "5h 41%",
                  overThreshold: false,
                  detail: "5h  41% used · 59% left",
                },
              ],
            },
          }),
          view("home", { status: "needs-login" }),
        ],
      },
      1
    );
    const pooled = lines.findIndex((l) => l.includes("pooled"));
    expect(pooled).toBeGreaterThan(0);
    const provider = lines[pooled] as string;
    const work = lines[pooled + 1] as string;
    const home = lines[pooled + 2] as string;
    // With no preference no bullet is filled, even for the account in use, which reads `ready`.
    expect(work).toMatch(/○ {2}├ work\s+ready\s/);
    expect(home).toMatch(/○ {2}└ home\s+re-login\s/);
    // Usage windows stay in the detail panel.
    expect(work).not.toContain("5h 41%");
    expect(home).not.toContain("usage unknown");
    // Each cell starts where the provider row's cell of that column starts.
    const statusCol = provider.indexOf("not set");
    const keyCol = provider.indexOf("────────");
    const descCol = provider.indexOf("pooled description");
    for (const [line, status] of [
      [work, "ready"],
      [home, "re-login"],
    ] as const) {
      expect(line.indexOf(status)).toBe(statusCol);
      expect(line.indexOf("oauth···")).toBe(keyCol);
      // AUTH: the oauth slot is the two cells just before the KEY column's gap.
      expect(line.indexOf("🌐")).toBe(keyCol - 4);
      expect(line.indexOf("├") >= 0 || line.indexOf("└") >= 0).toBe(true);
    }
    expect(work.indexOf("me@work.example pro")).toBe(descCol);
    // One line per account: no blank line opens up under an account row.
    expect(lines[pooled + 3]).toContain("omega");
  });

  test("the account used first has the filled bullet, whichever account is active", async () => {
    const lines = await render(
      {
        pooled: [view("work", { active: true }), view("home", { preferred: true })],
      },
      null
    );
    const pooled = lines.findIndex((l) => l.includes("pooled"));
    expect(lines[pooled + 1]).toMatch(/○ {2}├ work/);
    expect(lines[pooled + 2]).toMatch(/● {2}└ home/);
  });

  test("without an account list the rows are the providers alone", async () => {
    const lines = await render({}, null);
    const pooled = lines.findIndex((l) => l.includes("pooled"));
    expect(lines[pooled + 1]).toContain("omega");
    // The box's own bottom border is `└─`; a nested row is `│   └ label`.
    expect(lines.some((l) => /│\s+[├└] /.test(l))).toBe(false);
  });
});
