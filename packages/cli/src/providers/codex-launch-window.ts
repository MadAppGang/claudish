import { codexReadOnlyAuth } from "../auth/credentials/codex-credential.js";
import { accountKeyFromBinding } from "../code-mode/ids.js";
import { log } from "../logger.js";
import { getCodexModelInfo } from "./codex-models-discovery.js";
import { LIVE_DISCOVERY_BOUND_MS } from "./model-discovery.js";

async function readAccountList(deadline: number): Promise<string | undefined> {
  try {
    const auth = await codexReadOnlyAuth(() => Date.now() >= deadline);
    const accountKey = auth && accountKeyFromBinding({ auth });
    const waitMs = deadline - Date.now();
    if (!accountKey || waitMs <= 0) return undefined;
    await getCodexModelInfo("", { auth }, accountKey, {
      accountOnly: true,
      forLaunch: true,
      waitMs,
    });
    return accountKey;
  } catch (err) {
    log(`[CodexDiscovery] the launch could not read the account's models: ${err}`);
    return undefined;
  }
}

/**
 * Read `/models` of the account a first request would sign with, and answer the key
 * `memoisedCodexModelInfo` finds it under. The login and the list together wait at
 * most {@link LIVE_DISCOVERY_BOUND_MS}; past it, or without a usable account,
 * undefined. Past it no further account and no list is asked; a list already asked
 * still fills the memo, and a token exchange in progress ends and is saved. A failure
 * makes no request wait. Never throws.
 */
export async function readCodexLaunchAccount(): Promise<string | undefined> {
  const deadline = Date.now() + LIVE_DISCOVERY_BOUND_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), LIVE_DISCOVERY_BOUND_MS);
  });
  try {
    return await Promise.race([readAccountList(deadline), bound]);
  } finally {
    clearTimeout(timer);
  }
}
