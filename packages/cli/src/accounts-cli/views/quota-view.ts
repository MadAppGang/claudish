/**
 * `claudish usage <provider>` for a provider with a quota adapter: the plan's
 * windows as one table (WINDOW, USED, RESETS IN), one per account for a pooled
 * provider.
 *
 * All provider knowledge lives in the `auth/quota` registry; this view renders
 * what the adapter returns and never assumes a window's duration: Codex reports
 * each slot's duration in `x-codex-*-window-minutes`, and on a Pro account the
 * primary slot is the weekly window.
 */

import { formatResetsIn } from "../../auth/accounts/account-view.js";
import type { AccountQuotaReading, QuotaAdapter } from "../../auth/quota/adapter.js";
import { resolveQuotaAdapter } from "../../auth/quota/registry.js";
import type { PlanUsage } from "../../auth/quota/types.js";
import { cliAnsi } from "../../theme/ansi.js";
import { AccountCommandError } from "../errors.js";

// Theme-aware ANSI escapes, refreshed at command entry (`refreshAnsi`): NEVER
// snapshotted at module load, because theme detection runs at CLI startup,
// after this module is imported.
let R = "";
let B = "";
let YEL = "";
let GRY = "";

function refreshAnsi(): void {
  const a = cliAnsi();
  R = a.RESET;
  B = a.BOLD;
  YEL = a.YELLOW;
  GRY = a.GRAY;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** The lines this view prints; one buffer per call, read back at the end. */
let sink: string[] = [];

function print(line: string): void {
  sink.push(line);
}

/** What one quota read returned, before rendering. */
type QuotaRead =
  | { adapter: QuotaAdapter; accounts: AccountQuotaReading[] }
  | { adapter: QuotaAdapter; plan: PlanUsage | null; readable: boolean }
  | { adapter: QuotaAdapter; loggedOut: true };

/** How a usage view names and finds its provider. */
export interface QuotaViewOptions {
  /** The provider as `claudish login` takes it (`grok`); names the login command. */
  loginName?: string;
  /** The quota adapter lookup; tests pass one. */
  resolve?: (providerId: string | undefined) => QuotaAdapter | undefined;
}

/** `claudish login <name>`, or `claudish login` when no name is known. */
function loginCommand(o: QuotaViewOptions): string {
  return o.loginName ? `claudish login ${o.loginName}` : "claudish login";
}

/**
 * The quota adapter's read for `providerId`. A provider that is not logged in
 * comes back as such; a read that fails is a refusal (exit 1).
 */
async function readQuota(providerId: string, o: QuotaViewOptions): Promise<QuotaRead> {
  const adapter = (o.resolve ?? resolveQuotaAdapter)(providerId);
  if (!adapter) throw new AccountCommandError(1, `${providerId} has no usage reader.`);
  const capability = adapter.capability();
  if (capability.kind === "none" || capability.kind === "unknown") {
    throw new AccountCommandError(1, `${adapter.label} publishes no usage to read.`);
  }
  if (!adapter.isAvailable()) return { adapter, loggedOut: true };

  // A provider with an account pool reads each account.
  if (adapter.fetchAccounts) {
    try {
      return { adapter, accounts: await adapter.fetchAccounts() };
    } catch (err) {
      throw new AccountCommandError(1, `could not read usage: ${errorText(err)}`);
    }
  }

  // The explicit path may spend quota where a provider has no cheaper reading;
  // `poll` is the free one. Prefer whichever the adapter offers.
  const fetch = adapter.fetchExplicit ?? adapter.poll;
  if (!fetch) return { adapter, plan: null, readable: false };
  try {
    return { adapter, plan: (await fetch.call(adapter)) ?? null, readable: true };
  } catch (err) {
    throw new AccountCommandError(1, `could not read usage: ${errorText(err)}`);
  }
}

/**
 * The quota adapter's reading for `providerId` as data, for `--json`:
 * `{provider, plan}` (plan null when nothing was returned), or
 * `{provider, accounts}` for a provider that reads each account. Not logged
 * in is an answer, not an error: `{provider, loggedIn: false, login}`.
 */
export async function quotaReading(providerId: string, o: QuotaViewOptions = {}): Promise<object> {
  const read = await readQuota(providerId, o);
  const provider = read.adapter.providerId;
  if ("loggedOut" in read) return { provider, loggedIn: false, login: loginCommand(o) };
  if ("accounts" in read) {
    return {
      provider,
      accounts: read.accounts.map((reading) => ({
        account: reading.account,
        plan: reading.plan ? planJson(reading.plan) : null,
        ...(reading.error === undefined ? {} : { error: reading.error }),
      })),
    };
  }
  return { provider, plan: read.plan ? planJson(read.plan) : null };
}

/** A plan without `observed_at`, which is never serialized (see `PlanUsage`). */
function planJson(plan: PlanUsage): Omit<PlanUsage, "observed_at"> {
  const { observed_at: _observed, ...rest } = plan;
  return rest;
}

/**
 * The quota adapter's reading for `providerId`, as lines. A provider that is not
 * logged in, or whose read fails, is a refusal (exit 1).
 */
export async function quotaLines(providerId: string, o: QuotaViewOptions = {}): Promise<string[]> {
  refreshAnsi();
  sink = [];
  const read = await readQuota(providerId, o);
  const { adapter } = read;
  if ("loggedOut" in read) {
    throw new AccountCommandError(
      1,
      `not logged in for ${adapter.label}; run \`${loginCommand(o)}\`.`
    );
  }

  // One box per account for a provider with an account pool.
  if ("accounts" in read) {
    if (read.accounts.length === 0) {
      print("");
      print(`${GRY}No ${adapter.label} accounts yet.${R}`);
      return sink;
    }
    for (const reading of read.accounts) {
      if (reading.plan && reading.plan.windows.length > 0) {
        renderPlan(adapter, {
          ...reading.plan,
          label: `${reading.plan.label} · ${reading.account}`,
        });
      } else {
        print("");
        print(`${B}${reading.account}${R}`);
        print(`${GRY}usage not available${R}`);
      }
    }
    return sink;
  }

  if (!read.readable) {
    print("");
    print(`${B}${adapter.label}${R}`);
    print(`${GRY}usage not available${R}`);
    return sink;
  }
  if (!read.plan || read.plan.windows.length === 0) {
    print("");
    print(`${B}${adapter.label}${R}`);
    print(`${GRY}usage not available${R}`);
    return sink;
  }
  renderPlan(adapter, read.plan);
  return sink;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * One plan as a table: the plan's name, a dim header, then one row per window.
 * Window names are sized to their content, never cut: Antigravity reports ids
 * such as `claude-opus-4-6-thinking` whose suffix is what tells two windows apart.
 * A window at 80% or more used is shown in the warning colour.
 */
function renderPlan(_adapter: QuotaAdapter, plan: PlanUsage): void {
  const rows = plan.windows.map((w) => ({
    name: w.id,
    used: `${w.used_pct}%`,
    reset: w.resets_at ? formatRelativeReset(w.resets_at) : "-",
    warn: w.used_pct >= 80,
  }));
  const header = { name: "WINDOW", used: "USED", reset: "RESETS IN" };
  const nameWidth = Math.max(header.name.length, ...rows.map((r) => r.name.length));
  const usedWidth = Math.max(header.used.length, ...rows.map((r) => r.used.length));
  const withReset = rows.some((r) => r.reset !== "-");
  print("");
  print(`${B}${plan.label}${R}`);
  print(
    `${GRY}${header.name.padEnd(nameWidth)}  ${withReset ? header.used.padEnd(usedWidth) : header.used}${withReset ? `  ${header.reset}` : ""}${R}`
  );
  for (const r of rows) {
    const used = `${r.warn ? YEL : ""}${withReset ? r.used.padEnd(usedWidth) : r.used}${r.warn ? R : ""}`;
    print(`${r.name.padEnd(nameWidth)}  ${used}${withReset ? `  ${GRY}${r.reset}${R}` : ""}`);
  }
}

/** Time left until `resetTime`, in its two largest units (`2h 10m`), or `now`. */
export function formatRelativeReset(resetTime: string, now: number = Date.now()): string {
  const resetAt = new Date(resetTime).getTime();
  if (Number.isNaN(resetAt)) return "-";
  return formatResetsIn(resetAt, now);
}
