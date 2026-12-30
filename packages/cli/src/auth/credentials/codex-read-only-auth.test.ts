/**
 * `codexReadOnlyAuth`: the login a launch reads the account's `/models` list with. It is
 * never the API key, and it leaves no billing evidence and no selection behind.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountKeyForId, accountKeyFromBinding } from "../../code-mode/ids.js";
import {
  ACCOUNT_A,
  chatgptId,
  installCodexAccounts,
  uninstallCodexAccounts,
} from "../../test-helpers/codex-window.js";
import * as legacyMove from "../accounts/legacy-move.js";
import * as billing from "./billing-probe.js";
import { CodexOAuthHalf, codexReadOnlyAuth } from "./codex-credential.js";

const savedKey = process.env.OPENAI_CODEX_API_KEY;
afterEach(() => {
  if (savedKey === undefined) delete process.env.OPENAI_CODEX_API_KEY;
  else process.env.OPENAI_CODEX_API_KEY = savedKey;
  uninstallCodexAccounts();
});

test("no account: undefined, never the API key", async () => {
  const { reads } = installCodexAccounts([]);
  process.env.OPENAI_CODEX_API_KEY = "test-key";
  expect(await codexReadOnlyAuth()).toBeUndefined();
  expect(reads).toEqual([]);
});

test("a pooled account: its OAuth artifact, with nothing recorded", async () => {
  const { state } = installCodexAccounts([ACCOUNT_A]);
  const recorded = spyOn(billing, "recordSignedArm");
  const move = spyOn(legacyMove, "startLegacyCodexMove");
  try {
    const auth = (await codexReadOnlyAuth()) ?? null;
    expect(auth?.arm).toBe("oauth");
    expect(auth?.headers.Authorization).toBe(`Bearer access-${ACCOUNT_A}`);
    expect(accountKeyFromBinding({ auth })).toBe(accountKeyForId(chatgptId(ACCOUNT_A)));
    expect(recorded).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(state.activeId("openai-codex")).toBeUndefined();
  } finally {
    recorded.mockRestore();
    move.mockRestore();
  }
});

test("only the older login file: that login, and its move is not started", async () => {
  const { dir, reads } = installCodexAccounts([]);
  writeFileSync(join(dir, "config.json"), "{}");
  writeFileSync(
    join(dir, "codex-oauth.json"),
    JSON.stringify({
      access_token: "legacy-access",
      refresh_token: "legacy-refresh",
      expires_at: Date.now() + 3_600_000,
    })
  );
  const contexts: unknown[] = [];
  const legacy = spyOn(CodexOAuthHalf.prototype, "getRequestAuth").mockImplementation(
    async (context) => {
      contexts.push(context);
      return { arm: "oauth", headers: { Authorization: "Bearer legacy-access" } };
    }
  );
  const move = spyOn(legacyMove, "startLegacyCodexMove");
  try {
    expect((await codexReadOnlyAuth())?.headers.Authorization).toBe("Bearer legacy-access");
    expect(contexts).toEqual([{ model: "", requireOAuth: true }]);
    expect(move).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
  } finally {
    legacy.mockRestore();
    move.mockRestore();
  }
});
