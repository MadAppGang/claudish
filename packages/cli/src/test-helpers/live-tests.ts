// The preload's own rule, so the two cannot disagree. Loaded by a computed URL because the
// file is outside this package's `rootDir`, where the compiler refuses a static import.
const rule = new URL("../../../../scripts/provider-credential-vars.ts", import.meta.url);
const { liveTestsRequested } = (await import(rule.href)) as {
  liveTestsRequested: (env: Record<string, string | undefined>) => boolean;
};

/**
 * May this run call real providers and a real Claude Code?
 *
 * Only with `CLAUDISH_TEST_LIVE=1`, set by a person for one run. The test preload
 * (`scripts/test-preload.ts`) otherwise deletes every provider credential and refuses
 * every request that leaves this machine, so a live test could only fail. A key alone is
 * not consent: it may be in the shell for another reason, and these tests spend money.
 *
 * `CLAUDISH_SKIP_LIVE_E2E=1` still wins. CI sets it, and so do tests that start a child.
 */
export const LIVE_TESTS = liveTestsRequested(process.env);
