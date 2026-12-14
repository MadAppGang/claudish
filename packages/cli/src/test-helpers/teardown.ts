/**
 * The steps that end a test, run so that one failing step cannot skip the ones after it: a
 * child that will not close, or a process table that cannot be read, must not leave the
 * test's temp directory and pane root behind.
 */

/**
 * Runs every step in order, awaiting each. A step that throws or rejects does not stop the
 * ones after it; the first error is thrown once the last step has ended.
 */
export async function runTeardown(...steps: Array<() => unknown>): Promise<void> {
  let failure: { error: unknown } | undefined;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}
