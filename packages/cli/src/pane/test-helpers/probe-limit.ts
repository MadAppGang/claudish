/** A probe that gave no answer within its limit. */
export class ProbeTimeoutError extends Error {
  override name = "ProbeTimeoutError";
  constructor(
    readonly what: string,
    readonly limitMs: number
  ) {
    super(`${what} gave no answer within ${limitMs} ms`);
  }
}

/**
 * Runs `probe` under a wall-clock limit. A probe that settles in time keeps its own answer or
 * its own error. One that does not has `signal` aborted, so it can stop what it started, and the
 * call rejects with a `ProbeTimeoutError` naming `what`.
 */
export async function probeWithin<T>(
  what: string,
  limitMs: number,
  probe: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ProbeTimeoutError(what, limitMs));
    }, limitMs);
  });
  try {
    return await Promise.race([probe(controller.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `probe` under `limitMs` (`probeWithin`) while a test file loads, and returns its answer.
 * A probe that gives none, by running out of time or by failing, does not fail the load: an
 * error there is under none of Bun's timeouts and prints no `(fail)` line, so a red run would
 * name no test. Instead one test is registered through `register` (the file's `test`), named
 * `<what> answers while the file loads`, that fails with the probe's error, and this returns
 * `undefined`, on which the file skips the tests that depend on the answer.
 */
export async function probeAtLoad<T>(
  what: string,
  limitMs: number,
  probe: (signal: AbortSignal) => Promise<T>,
  register: (name: string, body: () => void) => void
): Promise<T | undefined> {
  try {
    return await probeWithin(what, limitMs, probe);
  } catch (error) {
    register(`${what} answers while the file loads`, () => {
      throw error;
    });
    return undefined;
  }
}
