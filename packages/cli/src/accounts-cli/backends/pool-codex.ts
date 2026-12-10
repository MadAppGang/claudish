/**
 * The Codex pool behind the account verbs: transactional management
 * (`management.ts`) for sign-in and rows, the priority order's head for `switch`, and the
 * allowance service for `usage --forecast`.
 */

import type { CodexManagementCommand } from "../../auth/accounts/management.js";
import { LEGACY_CODEX_ACCOUNT_ID, LEGACY_CODEX_LABEL } from "../../auth/accounts/registry.js";
import type { AccountBackend, AccountRef } from "../backend.js";
import { poolRows, poolStats, poolUsage, refreshPoolCaches, translated } from "./pool-common.js";

export interface CodexBackendDeps {
  /** The management's `run`; tests hand in a fake. */
  run?: (command: CodexManagementCommand) => Promise<string[]>;
  /** The quota adapter's live read, one box per account. */
  liveUsage?: () => Promise<string[]>;
  /** The single-account Codex login, which prints its own lines; tests hand in a fake. */
  firstLogin?: () => Promise<unknown>;
}

/**
 * How the management names a row: by generated id, except the synthesized
 * legacy login, which has no generated id and is named by its label.
 */
function named(ref: AccountRef): { id: string } | { selector: string } {
  return ref.id === LEGACY_CODEX_ACCOUNT_ID ? { selector: LEGACY_CODEX_LABEL } : { id: ref.id };
}

export function codexBackend(deps: CodexBackendDeps = {}): AccountBackend {
  const run =
    deps.run ??
    (async (command: CodexManagementCommand) => {
      const { CodexAccountManagement } = await import("../../auth/accounts/management.js");
      return new CodexAccountManagement().run(command);
    });
  const liveUsage =
    deps.liveUsage ??
    (async () =>
      (await import("../views/quota-view.js")).quotaLines("openai-codex", { loginName: "codex" }));

  const firstLogin =
    deps.firstLogin ??
    (async () => (await import("../../auth/codex-oauth.js")).CodexOAuth.getInstance().login());

  return {
    rows: async () => poolRows("openai-codex"),
    signIn: (target, o) =>
      translated(async () => {
        if ("ref" in target) return run({ verb: "login", ...named(target.ref) });
        // `login codex` with no account at all is the single-account login:
        // the legacy file where there is no Keychain, else the first row.
        if (o.firstLogin && target.newLabel === undefined) {
          await firstLogin();
          return [];
        }
        return run({
          verb: "add",
          ...(target.newLabel === undefined ? {} : { label: target.newLabel }),
        });
      }),
    edit: (ref, change) =>
      translated(() =>
        "enable" in change
          ? run({ verb: "enable", ...named(ref) })
          : run({ verb: "rename", ...named(ref), newLabel: change.rename })
      ),
    remove: (ref, o) => {
      if (!ref) throw new Error("names no Codex account.");
      return translated(() =>
        o.disable
          ? run({ verb: "disable", ...named(ref) })
          : run({ verb: "remove", ...named(ref), yes: o.yes, deleteFile: o.deleteFile })
      );
    },
    switchTo: (ref) => translated(() => run({ verb: "use", ...named(ref) })),
    usage: async (ref, o) => {
      if (o.refresh) await refreshPoolCaches();
      if (o.forecastMs !== undefined) return forecast(o.forecastMs, o.json);
      const local = poolUsage("openai-codex", ref, {
        json: o.json,
        verbose: o.verbose === true,
      });
      // The live quota read is a detail: only --verbose asks for it.
      if (o.overview || o.json || ref || !o.verbose) return local;
      return [...(local as string[]), ...(await liveUsage())];
    },
    stats: (ref, o) => poolStats("openai-codex", ref, o),
  };
}

/** The allowance trajectory, alerts and sessions (`claudish.allowance.v1` with --json). */
async function forecast(horizonMs: number, json: boolean): Promise<string[] | object> {
  const { getAllowanceService } = await import("../../auth/accounts/allowance-service.js");
  const report = await getAllowanceService().report("openai-codex", horizonMs);
  if (json) return report;
  const { renderForecast } = await import("../../account-forecast-render.js");
  const { bad, dim, ok, strong, warn } = await import("../views/usage-view.js");
  return renderForecast(report, { ok, warn, bad, dim, strong });
}
