/**
 * The effort a caller chose for one session or team slot, as flags of the child claudish.
 *
 * A native Claude model gets Claude Code's `--effort`, and models mapped in the same session
 * get the level pinned. The native passthrough forwards Claude Code's request unchanged, so
 * only `--effort` sets the level there. A role mapping can still send some requests of that
 * session to a claudish handler, which `--effort-override` pins on every request. A session
 * that starts on any other model needs only the pin.
 */
import type { EffortLevel } from "./adapters/base-api-format.js";
import { classifyPassthroughTokens } from "./cli.js";
import { parseModelChain } from "./providers/model-parser.js";
import { nativeRouteFor } from "./providers/native-route.js";

/**
 * The levels Claude Code's `--effort` takes. It ignores any other level with only a warning,
 * so a level outside this list must be refused before the child starts.
 */
export const CLAUDE_CODE_EFFORT_LEVELS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly EffortLevel[];

/**
 * True when a session with `spec` as its model starts on Claude Code. A chain of several
 * models is served by claudish even when it starts with a Claude name, so the parsed element
 * is tested, not the raw string.
 */
function startsOnClaudeCode(spec: string): boolean {
  const elements = parseModelChain(spec);
  return elements.length === 1 && nativeRouteFor(elements[0]) !== null;
}

/** Throws `invalid_args: …` when `spec` starts on Claude Code and it does not take `effort`. */
export function assertEffortAccepted(spec: string, effort: EffortLevel): void {
  if (!startsOnClaudeCode(spec)) return;
  if ((CLAUDE_CODE_EFFORT_LEVELS as readonly EffortLevel[]).includes(effort)) return;
  throw new Error(
    `invalid_args: effort "${effort}" is not available for ${spec}: the session starts on Claude Code, ` +
      `whose levels are ${CLAUDE_CODE_EFFORT_LEVELS.join(", ")}. Nothing was started.`
  );
}

/**
 * `flags` without any `--effort <level>`, `--effort=<level>` or `--effort` with no value. A
 * token that only looks like one, as the value of another flag or after `--`, stays.
 */
function withoutEffortFlag(flags: readonly string[]): string[] {
  const { tokens } = classifyPassthroughTokens(flags);
  return tokens
    .filter(({ token, kind }, i) => {
      if (kind === "passthrough-flag")
        return token !== "--effort" && !token.startsWith("--effort=");
      const owner = tokens[i - 1];
      return !(
        kind === "passthrough-value" &&
        owner.kind === "passthrough-flag" &&
        owner.token === "--effort"
      );
    })
    .map(({ token }) => token);
}

/**
 * The caller's `flags` plus the chosen `effort`, in the flags the start model needs. `spec` is
 * that model, after any provider was removed. `--effort-override` comes after the caller's
 * flags because claudish keeps the last one. Never changes `flags`; throws as
 * {@link assertEffortAccepted} does.
 */
export function childFlagsWithEffort(
  flags: readonly string[],
  spec: string,
  effort?: EffortLevel
): string[] {
  if (effort === undefined) return [...flags];
  const pin = ["--effort-override", effort];
  if (!startsOnClaudeCode(spec)) return [...flags, ...pin];
  assertEffortAccepted(spec, effort);
  return [...withoutEffortFlag(flags), ...pin, "--effort", effort];
}
