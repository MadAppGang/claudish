/**
 * `claudish usage <provider>` for a provider with a quota adapter: the plan's
 * windows as boxes, one per account for a pooled provider.
 *
 * All provider knowledge lives in the `auth/quota` registry; this view renders
 * what the adapter returns and never assumes a window's duration: Codex reports
 * each slot's duration in `x-codex-*-window-minutes`, and on a Pro account the
 * primary slot is the weekly window.
 */

import type { AccountQuotaReading, QuotaAdapter } from "../../auth/quota/adapter.js";
import { resolveQuotaAdapter } from "../../auth/quota/registry.js";
import type { PlanUsage } from "../../auth/quota/types.js";
import { cliAnsi } from "../../theme/ansi.js";
import { AccountCommandError } from "../errors.js";

// Theme-aware ANSI escapes, shared by every render helper below. Refreshed at
// command entry via refreshAnsi() — NEVER snapshotted at module load, because
// theme detection runs at CLI startup, after this module is imported.
let R = "";
let B = "";
let D = "";
let I = "";
let RED = "";
let GRN = "";
let YEL = "";
let CYN = "";
let WHT = "";
let GRY = "";

function refreshAnsi(): void {
  const a = cliAnsi();
  R = a.RESET;
  B = a.BOLD;
  D = a.DIM;
  I = a.ITALIC;
  RED = a.RED;
  GRN = a.GREEN;
  YEL = a.YELLOW;
  CYN = a.CYAN;
  WHT = a.STRONG;
  GRY = a.GRAY;
}

const W = 58;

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
      print(`\n  ${D}No ${adapter.label} accounts are configured.${R}\n`);
      return sink;
    }
    for (const reading of read.accounts) {
      if (reading.plan && reading.plan.windows.length > 0) {
        renderPlan(adapter, {
          ...reading.plan,
          label: `${reading.plan.label} · ${reading.account}`,
        });
      } else {
        print(
          `\n  ${WHT}${reading.account}${R} ${D}${reading.error ?? "No usage data returned."}${R}\n`
        );
      }
    }
    return sink;
  }

  if (!read.readable) {
    print(`\n  ${WHT}${adapter.label}${R} — no way to read usage.\n`);
    return sink;
  }
  if (!read.plan || read.plan.windows.length === 0) {
    print(`\n  ${D}No usage data returned for ${adapter.label}.${R}\n`);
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

function renderPlan(adapter: QuotaAdapter, plan: PlanUsage): void {
  print("");
  boxTop(plan.label);
  boxRow("Provider", adapter.providerId);
  boxRow("Windows", String(plan.windows.length));
  boxBottom();

  // Peak, not average: the window nearest its limit is the one that will stop
  // the user working, and averaging hides it.
  const peak = plan.windows.reduce((m, w) => Math.max(m, w.used_pct), 0);
  const peakColor = colorFor(peak);
  print("");
  print(
    `  ${peakColor}${B}${peak}%${R} ${D}peak usage across ${plan.windows.length} window${plan.windows.length === 1 ? "" : "s"}${R}`
  );
  print("");

  // Size the name column to the CONTENT, not a fixed width. The old constant
  // 14 was chosen when Antigravity reported four short gemini ids; the same
  // account now reports 24 windows including `claude-opus-4-6-thinking` and
  // `gemini-3.6-flash-medium`, which a 14-char column truncates to
  // `claude-opus-4…` / `3.6-flash-med…` — losing exactly the tier suffix that
  // distinguishes one window from the next.
  //
  // Clamped at both ends: 14 keeps providers with only short window names from
  // collapsing into a ragged narrow column, and 28 keeps the row inside 80 columns
  // (2 indent + 2 gutter + 28 name + 24 bar + 2 + 4 pct + 2 + reset).
  //
  // The +1 is the column SEPARATOR, and it is not cosmetic padding: the bar is
  // printed immediately after the name with no space of its own, so a name that
  // exactly fills the column butts straight against it. Antigravity's
  // `tab_jump_flash_lite_preview` is 27 characters and did precisely that,
  // rendering `tab_jump_flash_lite_preview░░░░` while every shorter row had a
  // visible gap.
  const NAME_MIN = 14;
  const NAME_MAX = 28;
  const widest = plan.windows.reduce((m, w) => Math.max(m, w.id.length), 0);
  const nameWidth = Math.min(NAME_MAX, Math.max(NAME_MIN, widest + 1));

  for (const w of plan.windows) {
    const color = colorFor(w.used_pct);
    const bar = buildUsageBar(w.used_pct / 100, color, 24);
    const reset = w.resets_at ? formatRelativeReset(w.resets_at) : "";
    const name = w.id.length > nameWidth ? `${w.id.slice(0, nameWidth - 1)}…` : w.id;
    print(
      `  ${GRY}│${R} ${WHT}${name.padEnd(nameWidth)}${R}${bar}  ${color}${String(w.used_pct).padStart(3)}%${R}  ${GRY}${I}${reset}${R}`
    );
  }

  print("");
  print(
    `  ${GRN}█${R}${GRY} <50%${R}   ${YEL}█${R}${GRY} 50-80%${R}   ${RED}█${R}${GRY} >80%${R}   ${D}░ available${R}`
  );
  print("");
}

// ---------------------------------------------------------------------------
// Box + bar helpers
// ---------------------------------------------------------------------------

function boxTop(title: string): void {
  print(`  ${CYN}╭${"─".repeat(W)}╮${R}`);
  const t = title.length > W - 2 ? title.slice(0, W - 3) : title;
  print(`  ${CYN}│${R} ${B}${WHT}${t}${R}${" ".repeat(Math.max(0, W - 1 - t.length))}${CYN}│${R}`);
  print(`  ${CYN}├${"─".repeat(W)}┤${R}`);
}

function boxRow(label: string, value: string): void {
  const paddedLabel = label.padEnd(9);
  const visLen = paddedLabel.length + value.length;
  print(
    `  ${CYN}│${R} ${GRY}${paddedLabel}${R}${WHT}${value}${R}${" ".repeat(Math.max(0, W - 1 - visLen))}${CYN}│${R}`
  );
}

function boxBottom(): void {
  print(`  ${CYN}╰${"─".repeat(W)}╯${R}`);
}

function colorFor(usedPct: number): string {
  return usedPct < 50 ? GRN : usedPct < 80 ? YEL : RED;
}

export function buildUsageBar(usedFraction: number, color: string, width = 24): string {
  // Exported helper — refresh so a caller outside quotaCommand still gets the
  // current theme's escapes rather than whatever an earlier entry left behind.
  refreshAnsi();
  const clamped = Math.max(0, Math.min(1, usedFraction));
  const usedCols =
    clamped >= 1 ? width : Math.max(clamped > 0.005 ? 1 : 0, Math.round(clamped * width));
  const freeCols = width - usedCols;
  const usedPart = usedCols > 0 ? `${color}${"█".repeat(usedCols)}${R}` : "";
  const freePart = freeCols > 0 ? `${D}${"░".repeat(freeCols)}${R}` : "";
  return usedPart + freePart;
}

export function formatRelativeReset(resetTime: string): string {
  const resetAt = new Date(resetTime).getTime();
  if (Number.isNaN(resetAt)) return "";
  const diffMs = resetAt - Date.now();
  if (diffMs <= 0) return "resets now";
  const totalMinutes = Math.ceil(diffMs / (1000 * 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `resets ${hours}h ${minutes}m`;
  if (hours > 0) return `resets ${hours}h`;
  return `resets ${minutes}m`;
}
