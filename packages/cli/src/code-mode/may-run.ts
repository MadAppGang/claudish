/**
 * Whether a request may end up in code mode, asked before the request is signed.
 *
 * `decideCodeMode` needs the signing account, which is known only after sign-in.
 * This check runs that same decision for every account that could sign, with what
 * the process already knows: the setting, the request, the session's pins and
 * the accounts' memoised dynamic models catalogs. It fetches nothing and waits for
 * nothing, and "not known yet" answers true.
 */

import { getAccountRegistry } from "../auth/accounts/registry.js";
import { extractSessionId } from "../hooks/harness.js";
import {
  type CodexModelInfo,
  memoisedCodexModelInfo,
} from "../providers/codex-models-discovery.js";
import { accountKeyForId, sessionKeyFor } from "./ids.js";
import { type CodeModeSetting, DEFAULT_CODE_MODE_SETTING, decideCodeMode } from "./policy.js";
import { peekCodeModeStores } from "./stores.js";

export interface CodeModeMayRunInput {
  providerName: string;
  setting: CodeModeSetting | undefined;
  /** Claude Code's request (`tools`, `tool_choice`, `metadata`). */
  claudeRequest: any;
  /** The model id sent upstream. */
  model: string;
}

/** False only when code mode is known to be off for this request. Never throws. */
export function codeModeMayRun(input: CodeModeMayRunInput): boolean {
  const { claudeRequest } = input;
  const sessionId = extractSessionId(claudeRequest);
  const decide = (
    account: { arm: "oauth" | "api-key"; key?: string },
    /** `modelInfo`: `memoisedCodexModelInfo`'s answer, null and undefined apart. */
    known: { modelInfo?: CodexModelInfo | null; pinned: boolean } = { pinned: false }
  ): boolean => {
    const decision = decideCodeMode({
      providerName: input.providerName,
      arm: account.arm,
      accountKey: account.key,
      // The Codex backend speaks Responses only, and whether the sandbox loads is
      // not known without loading it: both count for code mode here.
      api: "responses",
      sandboxAvailable: true,
      hasTools: Array.isArray(claudeRequest?.tools) && claudeRequest.tools.length > 0,
      toolChoice: claudeRequest?.tool_choice,
      hasSessionId: sessionId !== undefined,
      setting: input.setting ?? DEFAULT_CODE_MODE_SETTING,
      liteFallbackActive: false,
      modelInfo: known.modelInfo ?? undefined,
      pinned: known.pinned,
    });
    // `discovery-unknown` is final once the account answered without this model.
    return (
      decision.on || (decision.reason === "discovery-unknown" && known.modelInfo === undefined)
    );
  };

  // The gates no account can change, before the account list is read.
  if (!decide({ arm: "oauth", key: "any" })) return false;
  try {
    const registry = getAccountRegistry();
    // No account configured: the request is signed with the metered key.
    if (!registry.mayHaveConfiguredAccounts("openai-codex")) return decide({ arm: "api-key" });
    const accounts = registry.listAccounts("openai-codex").filter((account) => account.enabled);
    if (accounts.length === 0) return true;
    return accounts.some(({ identity }) => {
      if (!identity.chatgptAccountId) return true;
      const key = accountKeyForId(identity.chatgptAccountId);
      const sessionKey = sessionKeyFor(sessionId, key);
      return decide(
        { arm: "oauth", key },
        {
          modelInfo: memoisedCodexModelInfo(input.model, key),
          pinned:
            sessionKey !== undefined && peekCodeModeStores()?.scripts.isPinned(sessionKey) === true,
        }
      );
    });
  } catch {
    // An account list that cannot be read says nothing about who signs.
    return true;
  }
}
