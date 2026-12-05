/**
 * Removal of a script's own temp directory, on exit and on the signals that end it. Bun runs no
 * `exit` handler when SIGTERM, SIGINT or SIGHUP ends the process by default, and the guard
 * forwards those to its child, so an `exit` handler alone leaves the directory behind.
 */
import { rmSync } from "node:fs";
import { constants as osConstants } from "node:os";

const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/** Removes `dir` when the process exits, and on SIGTERM, SIGINT or SIGHUP exits 128 + n after. */
export function removeWhenDone(dir: string): void {
  const remove = () => rmSync(dir, { recursive: true, force: true });
  process.on("exit", remove);
  for (const sig of SIGNALS) {
    process.on(sig, () => {
      remove();
      process.exit(128 + (osConstants.signals[sig] ?? 0));
    });
  }
}
