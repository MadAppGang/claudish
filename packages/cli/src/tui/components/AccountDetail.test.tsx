import { describe, expect, test } from "bun:test";
/** @jsxImportSource @opentui/react */
import { testRender } from "@opentui/react/test-utils";
import type { AccountView } from "../../auth/accounts/account-view.js";
import { AccountDetail } from "./ProviderDetail.js";

function view(extra: Partial<AccountView> = {}): AccountView {
  return {
    label: "second",
    legacy: false,
    legacyFile: false,
    enabled: true,
    active: false,
    preferred: false,
    status: "ready",
    identity: "me@work.example",
    plan: "pro",
    usage: { kind: "unknown", text: "usage unknown" },
    stateUnreadable: false,
    resetText: null,
    needsLoginReason: null,
    loginCommand: "claudish login codex second",
    lastSeen: "last seen 1 min ago · keychain",
    ...extra,
  };
}

async function render(account: AccountView): Promise<string> {
  const { renderOnce, captureCharFrame, renderer } = await testRender(
    <AccountDetail providerName="OpenAI Codex" account={account} width={110} />,
    { width: 110, height: 9 }
  );
  try {
    await renderOnce();
    return captureCharFrame();
  } finally {
    renderer.destroy();
  }
}

describe("AccountDetail usage lines", () => {
  test("each window shows used, left and its reset on its own line", async () => {
    const frame = await render(
      view({
        usage: {
          kind: "windows",
          windows: [
            {
              name: "session",
              usedPercent: 12,
              text: "5h 12%",
              overThreshold: false,
              detail: "5h  12% used · 88% left · resets in 3h 12m (Fri 27 Nov 23:12)",
            },
            {
              name: "week",
              usedPercent: 43,
              text: "7d 43%",
              overThreshold: false,
              detail: "7d  43% used · 57% left · resets in 6d 15h (Fri 5 Dec 11:02)",
            },
          ],
        },
      })
    );
    expect(frame).toContain(
      "Usage:   5h  12% used · 88% left · resets in 3h 12m (Fri 27 Nov 23:12)"
    );
    expect(frame).toMatch(/\s{9}7d {2}43% used · 57% left · resets in 6d 15h \(Fri 5 Dec 11:02\)/);
    expect(frame).toContain("Login:");
  });

  test("an exhausted account's window carries the reset, so the reset note is not repeated", async () => {
    const frame = await render(
      view({
        status: "exhausted",
        resetText: "exhausted until 11:02 (in 6d 15h)",
        usage: {
          kind: "windows",
          windows: [
            {
              name: "week",
              usedPercent: 100,
              text: "7d 100%",
              overThreshold: true,
              detail: "7d  100% used · resets in 6d 15h (Fri 5 Dec 11:02)",
            },
          ],
        },
      })
    );
    expect(frame).toContain("Usage:   7d  100% used · resets in 6d 15h (Fri 5 Dec 11:02)");
    expect(frame).not.toContain("exhausted until");
  });

  test("with no reading the reset note still shows", async () => {
    const frame = await render(
      view({ status: "exhausted", resetText: "exhausted until 11:02 (in 6d 15h)" })
    );
    expect(frame).toContain("Usage:   usage unknown");
    expect(frame).toContain("exhausted until 11:02 (in 6d 15h)");
  });
});
