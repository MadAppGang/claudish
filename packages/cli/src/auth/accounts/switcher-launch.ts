/**
 * An interactive launch as the one switcher (`switcher.ts`). The launch holds
 * no grant on Claude Code's login item, so it runs a `use` request as it runs
 * an automatic follow: through a `claudish switch claude --id <T> --yes`
 * child (`spawnSwitchChild`). Automatic switching on and off is the account
 * list's `follow` setting, written here as `switch claude --follow` writes it.
 */

import { activeConfigFile } from "../../profile-config.js";
import { BACKGROUND_FORECAST_MS, serviceBackgroundForecast } from "./background-forecast.js";
import { spawnSwitchChild } from "./claude-follow-trigger.js";
import { mutateAccountsConfig } from "./config-lock.js";
import { getAccountRegistry } from "./registry.js";
import type { SwitchRequest, SwitchRequestOutcomeKind } from "./state-store.js";
import { SWITCHER_RENEW_MS, type SwitchRequestExecutor, Switcher } from "./switcher.js";

/** A pooled account id, as the account list writes them; anything else is refused. */
const ACCOUNT_ID = /^[a-z0-9]{12}$/;

/** What the launch runs for a request. `spawn` and `writeFollow` are seams for tests. */
export function launchExecutor(
  o: {
    spawn?: (label: string, args: readonly string[]) => Promise<number | null>;
    writeFollow?: (value: "on" | "off") => void;
  } = {}
): SwitchRequestExecutor {
  const spawn = o.spawn ?? ((label, args) => spawnSwitchChild(label, args));
  const writeFollow =
    o.writeFollow ??
    ((value: "on" | "off") => {
      mutateAccountsConfig(activeConfigFile(), "native-anthropic", (entry) => {
        entry.follow = value;
      });
      getAccountRegistry().invalidate();
    });
  return async (request: SwitchRequest) => {
    if (request.kind === "follow-on" || request.kind === "follow-off") {
      writeFollow(request.kind === "follow-on" ? "on" : "off");
      return { outcome: "done" };
    }
    const id = request.accountId;
    if (id === undefined || !ACCOUNT_ID.test(id)) {
      return { outcome: "refused", reason: "the request names no account" };
    }
    const code = await spawn(`use ${id} for ${request.from.session}`, ["--id", id, "--yes"]);
    const outcome: SwitchRequestOutcomeKind =
      code === 0 ? "done" : code === 1 ? "refused" : "unknown";
    return outcome === "done"
      ? { outcome }
      : {
          outcome,
          reason:
            code === 1
              ? "the switch was refused; see ~/.claudish/logs/follow-<date>.log"
              : "the switch did not finish; claudish switch claude --resume settles it",
        };
  };
}

let launchSwitcher: Switcher | null = null;
let lastClaimAt = Number.NEGATIVE_INFINITY;

/**
 * This launch's switcher, created on first use. Only a launch that
 * `followPermittedFor` allows reaches it (through {@link launchOwnsSwitching}).
 */
export function getLaunchSwitcher(): Switcher {
  launchSwitcher ??= new Switcher({
    kind: "launch",
    execute: launchExecutor(),
    background: { everyMs: BACKGROUND_FORECAST_MS, run: serviceBackgroundForecast() },
  });
  return launchSwitcher;
}

/**
 * Does this launch own the switching? When it does not, it tries to take the
 * lease at most once per SWITCHER_RENEW_MS (each try takes `state.lock`); while
 * it owns, its own timers renew it.
 */
export function launchOwnsSwitching(now: number = Date.now()): boolean {
  const sw = getLaunchSwitcher();
  if (sw.isOwner()) return true;
  if (now - lastClaimAt >= SWITCHER_RENEW_MS) {
    lastClaimAt = now;
    void sw.claim();
  }
  return false;
}

/** Test seam: forget this process's launch switcher. */
export function _resetLaunchSwitcherForTests(): void {
  launchSwitcher = null;
  lastClaimAt = Number.NEGATIVE_INFINITY;
}
