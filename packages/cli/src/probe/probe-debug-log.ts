import { initWriteThroughDebugLog } from "../logger.js";
import type { ClaudishConfig } from "../types.js";

/** Open the debug log of a `--probe` run when debug is on. `args` is the whole argv. */
export function startProbeDebugLog(
  config: Pick<Partial<ClaudishConfig>, "debug" | "logLevel">,
  args: readonly string[]
): void {
  // After a `--` separator the arguments are not flags.
  const separator = args.indexOf("--");
  const flags = separator === -1 ? args : args.slice(0, separator);
  if (flags.includes("--debug")) {
    console.error(
      "[claudish] --debug is Claude Code's flag and a probe does not start Claude Code. Use --debug-claudish to write the claudish log."
    );
  }
  if (!config.debug) return;
  try {
    initWriteThroughDebugLog(config.logLevel ?? "debug");
  } catch (err) {
    // The probe itself writes nothing to the working directory, so an unwritable one
    // costs the log and not the results.
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[claudish] Warning: no debug log for this probe: ${reason}`);
  }
}
