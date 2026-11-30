/**
 * `claudish account …` — read-only status and explicit Codex management.
 *
 *   claudish account              status (default)
 *   claudish account list         configured accounts, per vendor
 *   claudish account status       usage, thresholds, blockers, diagnostics
 *     --json                      machine-readable, same facts
 *     --refresh                   re-read the account list and state, bypassing caches
 *   claudish account forecast     the allowance trajectory, alerts and sessions
 *     --json                      `claudish.allowance.v1`
 *     --horizon <h|d>             1h–7d, default 7d
 *     --provider codex            the only provider with a model today
 *
 * Codex add/login/remove/enable/disable delegate to transactional management.
 * Claude: `import claude` adopts the login Claude Code holds, `use claude`
 * hands Claude Code's login to another account, and add/login/remove/enable/
 * disable/rename manage the rows; only `import`, `use`, `add` and `login`
 * reach Claude Code's login item, each through a grant made here.
 * list/status never enroll.
 *
 * ## `--refresh` does not spend quota
 *
 * claudish never issues inference traffic to measure quota — the only free
 * reading is the one stamped on a real response's headers, so an idle account's
 * usage is genuinely `unknown` and `unknown` counts as ELIGIBLE. `--refresh`
 * therefore re-reads the account list and `state.json` past every cache and flushes
 * coalesced writes; it does not contact a vendor.
 *
 * ## A user with only the legacy file sees `codex default (legacy file)`
 *
 * With `~/.claudish/codex-oauth.json` present and no `subscriptionAccounts`, the
 * registry synthesizes that account IN MEMORY and this command shows it, with no
 * action required from the user and nothing written to their config.
 */

import { type AccountView, accountVendorOf, accountView } from "./auth/accounts/account-view.js";
import type {
  ClaudeAccountManagement as ClaudeAccountManagementType,
  ClaudeManagementCommand,
} from "./auth/accounts/claude-management.js";
import type { CodexManagementCommand } from "./auth/accounts/management.js";
import { getAccountPool } from "./auth/accounts/pool.js";
import type { AccountDescription, PoolDescription } from "./auth/accounts/pool.js";
import { getAccountRegistry } from "./auth/accounts/registry.js";
import { getStateStore } from "./auth/accounts/state-store.js";
import { ACCOUNT_PROVIDERS, type AccountProvider, isAccountsError } from "./auth/accounts/types.js";
import type { ClaudeCodeItemGrant } from "./auth/claude-code-credentials.js";
import { cliAnsi } from "./theme/ansi.js";

// ---------------------------------------------------------------------------
// Output helpers — colours resolved at RENDER time
// ---------------------------------------------------------------------------

/**
 * Every one of these reads `cliAnsi()` per call rather than capturing it.
 * Theme detection runs AFTER module load, so a module-level `const` snapshots
 * the dark palette and renders invisible text on a light terminal.
 */
function ok(text: string): string {
  const c = cliAnsi();
  return `${c.GREEN}${text}${c.RESET}`;
}
function warn(text: string): string {
  const c = cliAnsi();
  return `${c.YELLOW}${text}${c.RESET}`;
}
function bad(text: string): string {
  const c = cliAnsi();
  return `${c.RED}${text}${c.RESET}`;
}
function dim(text: string): string {
  const c = cliAnsi();
  return `${c.GRAY}${text}${c.RESET}`;
}
function strong(text: string): string {
  const c = cliAnsi();
  return `${c.BOLD}${text}${c.RESET}`;
}

function pct(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

/** One account's windows, e.g. `5h 41% · 7d 12%` — reddened once past its threshold. */
function renderWindows(view: AccountView): string {
  if (view.usage.kind === "unknown") return dim(view.usage.text);
  return view.usage.windows.map((w) => (w.overThreshold ? warn(w.text) : w.text)).join(" · ");
}

function renderRow(row: AccountDescription, pool: PoolDescription, now: number): string[] {
  const view = accountView(row, pool, now);
  const lines: string[] = [];
  const marker = view.active ? ok("●") : dim("○");
  const legacy = view.legacy ? dim(" (legacy file)") : "";
  const disabled = view.enabled ? "" : dim(" disabled");
  const plan = view.plan ? dim(` ${view.plan}`) : "";
  const identity = view.identity ? dim(` ${view.identity}`) : "";
  lines.push(
    `  ${marker} ${strong(view.label)}${legacy}${identity}${plan}${disabled}  ${renderWindows(view)}` +
      (view.active ? dim("  active") : "") +
      (view.preferred ? dim("  used first") : "")
  );
  // Each window's used, left and reset, worded as the config TUI's detail panel.
  if (view.usage.kind === "windows") {
    for (const w of view.usage.windows) lines.push(`      ${dim(w.detail)}`);
  }

  if (view.ownership) {
    lines.push(
      `      ${view.ownership.command ? warn(view.ownership.text) : dim(view.ownership.text)}` +
        (view.ownership.command ? `: run \`${view.ownership.command}\`` : "")
    );
  }
  if (view.stateUnreadable) {
    // "Could not read" is not "nothing is there", and the difference decides
    // whether this account is ranked last or treated as fresh.
    lines.push(`      ${warn("state unreadable — ranked last, never assumed fresh")}`);
  }
  if (view.resetText !== null) {
    lines.push(`      ${warn(view.resetText)}`);
  }
  if (view.status === "needs-login") {
    lines.push(`      ${bad("needs login")}: run \`${view.loginCommand}\``);
    if (view.needsLoginReason) {
      lines.push(`      ${dim(view.needsLoginReason)}`);
    }
  }
  lines.push(`      ${dim(view.lastSeen)}`);
  return lines;
}

/** Account-list source health. The command must be able to SAY "could not read". */
function renderSources(pool: PoolDescription): string[] {
  const lines: string[] = [];
  for (const [name, status] of Object.entries(pool.sources)) {
    if (status.state !== "failed") continue;
    lines.push(
      `  ${bad(`could not read the ${name} account list`)}: ${status.error ?? "unknown error"}`
    );
    lines.push(
      `      ${dim(
        status.servingLastKnownGood
          ? "serving the last known-good account list — an unreadable account list is never read as an empty one"
          : "no last known-good account list in this process; requests will fail rather than sign a metered key"
      )}`
    );
  }
  for (const drop of pool.dropped) {
    lines.push(`  ${warn(`state not persisted — ${drop.field} for ${drop.account}`)}`);
    lines.push(`      ${dim(drop.reason)}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

interface ProviderReport {
  provider: AccountProvider;
  pool: PoolDescription | null;
  /** Set when the account list could not be read at all. */
  error?: string;
}

function collect(): ProviderReport[] {
  return ACCOUNT_PROVIDERS.map((provider) => {
    try {
      return { provider, pool: getAccountPool(provider).describe() };
    } catch (err) {
      // An account list that could not be READ is reported as such. Printing "0
      // accounts" here would be the same lie the registry refuses to tell.
      return {
        provider,
        pool: null,
        error: isAccountsError(err) || err instanceof Error ? err.message : String(err),
      };
    }
  });
}

function printHuman(reports: ProviderReport[], detailed: boolean): void {
  const now = Date.now();
  let any = false;

  for (const report of reports) {
    if (report.error) {
      console.log(`\n${strong(accountVendorOf(report.provider))}`);
      console.log(`  ${bad(report.error)}`);
      any = true;
      continue;
    }
    const pool = report.pool;
    if (!pool || pool.accounts.length === 0) continue;
    any = true;

    console.log(`\n${strong(accountVendorOf(report.provider))}`);
    if (!pool.poolEnabled) {
      console.log(`  ${warn("pool disabled in config — no account is selectable")}`);
    }
    for (const row of pool.accounts) {
      for (const line of renderRow(row, pool, now)) console.log(line);
    }
    if (detailed) {
      const perWindow = Object.entries(pool.switchAtByWindow)
        .map(([slot, value]) => `${slot} ${pct(value)}`)
        .join(", ");
      console.log(
        `  ${dim(`switch at ${pct(pool.switchAt)}${perWindow ? ` (per window: ${perWindow})` : ""}`)}`
      );
      console.log(`  ${dim(`strategy: ${pool.strategy}`)}`);
      for (const line of renderSources(pool)) console.log(line);
    }
  }

  if (!any) {
    console.log("\nNo subscription accounts are configured.");
    console.log(
      dim(
        "A Codex login (`claudish login codex`) is shown here as `default (legacy file)` " +
          "once it exists; add an account with `claudish account add codex`. " +
          "`claudish account import claude` adds the login Claude Code holds."
      )
    );
  }
  console.log("");
}

function toJson(reports: ProviderReport[]): unknown {
  return {
    providers: reports.map((report) => ({
      provider: report.provider,
      ...(report.error ? { error: report.error } : {}),
      ...(report.pool
        ? {
            poolEnabled: report.pool.poolEnabled,
            switchAt: report.pool.switchAt,
            switchAtByWindow: report.pool.switchAtByWindow,
            strategy: report.pool.strategy,
            sources: report.pool.sources,
            dropped: report.pool.dropped,
            accounts: report.pool.accounts.map((row) => ({
              id: row.ref.id,
              label: row.record.label,
              legacy: row.record.legacy,
              enabled: row.record.enabled,
              store: row.store,
              active: row.isActive,
              stateUnreadable: row.stateFailed,
              pressure: row.pressure,
              windows: row.state.usage?.windows ?? [],
              observedAt: row.state.usage?.observedAt ?? null,
              exhaustedUntil: row.state.exhaustedUntil ?? null,
              needsReauth: row.state.needsReauth ?? null,
              blocker: row.blocker?.kind ?? null,
              // Claude accounts only: who may refresh it, and the item Claude Code holds it in.
              ...(row.holder ? { holder: row.holder } : {}),
              // Identity only — never token material, and no key tails either:
              // a token has no user-facing "which one is this" problem that a
              // label does not already solve.
              identity: row.record.identity,
            })),
          }
        : {}),
    })),
  };
}

export const ACCOUNT_HELP = `Usage:
  claudish account [list|status] [--json] [--refresh]
  claudish account forecast [--json] [--horizon <h|d>] [--provider codex]
  claudish account add codex [--label <label>]
  claudish account enable|disable codex <label> [--id <generated-id>]
  claudish account use codex <label> [--id <generated-id>]
  claudish account rename codex <label> <new-label> [--id <generated-id>]
  claudish account remove codex <label> [--id <generated-id>] [--yes] [--delete-file]
  claudish account import claude [--label <label>]
  claudish account add claude [--label <label>]
  claudish account enable|disable claude <label> [--id <generated-id>]
  claudish account rename claude <label> <new-label> [--id <generated-id>]
  claudish account remove claude <label> [--id <generated-id>] [--yes]
  claudish account use claude <label> [--id <generated-id>] [--yes]
  claudish account use claude --resume

--label on add is optional and overrides the default, the login's email.
A command that takes <label> also takes the account's email.
--id <generated-id> may replace or confirm the label; labels are unique per claudish provider.
\`account use\` makes claudish try that account first while it has allowance left, then the others.
Removing the legacy login (default, legacy-codex-file) requires --delete-file.
New accounts use the macOS Keychain, or protected plaintext files where there is none.
On macOS the legacy login (~/.claudish/codex-oauth.json) moves into the Keychain on first use.
Add only accounts you own; vendor terms may restrict switching between subscriptions.
Log an account in again with \`claudish login codex <label>\`; with one account the label is optional.
On macOS, \`claudish login codex\` with no label adds your first account, or asks which one on a terminal.
\`account import claude\` adds the login Claude Code holds; it never changes Claude Code's login.
\`account add claude\` needs an imported account first, and refuses the account Claude Code is logged in to.
Log a Claude account in again with \`claudish login claude <label>\`.
\`account use claude\` changes the login of every Claude Code using that config directory to a Claude
account claudish holds, and gives claudish the one it held; \`--resume\` settles a switch that did not finish.
Exit 3 means the outcome is unknown. No token input or export.`;

const MUTATION_VERBS = ["add", "enable", "disable", "use", "remove", "rename"] as const;
type MutationVerb = (typeof MUTATION_VERBS)[number];

function usage(problem: string): Error {
  return new Error(`${problem}\n\n${ACCOUNT_HELP}`);
}

/**
 * Strict: every malformed, extra or unknown argument is refused here, before a
 * prompt, a browser, a lock or a store is touched.
 */
export function parseAccountMutation(args: string[]): CodexManagementCommand {
  const [verb, provider, ...rest] = args;
  if (verb === "import") {
    parseClaudeImport(args);
    throw usage("`account import claude` is not a Codex mutation.");
  }
  if (!(MUTATION_VERBS as readonly string[]).includes(verb)) {
    throw usage(`Unknown account subcommand: ${verb}`);
  }
  if (provider !== "codex") {
    throw usage(
      provider === "claude"
        ? `\`account ${verb} claude\` is not a Codex mutation.`
        : `account ${verb} takes the claudish provider \`codex\`${provider ? `, not ${provider}` : ""}.`
    );
  }
  const v = verb as MutationVerb;
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--label" || arg === "--id") {
      if ((arg === "--label") !== (v === "add"))
        throw usage(`${arg} does not apply to account ${v}.`);
      const value = rest[++i];
      if (values.has(arg) || value === undefined || value.startsWith("-")) {
        throw usage(`${arg} needs exactly one value.`);
      }
      values.set(arg, value);
    } else if (arg === "--yes" || arg === "--delete-file") {
      if (v !== "remove") throw usage(`${arg} applies only to account remove.`);
      if (flags.has(arg)) throw usage(`${arg} was given twice.`);
      flags.add(arg);
    } else if (arg.startsWith("-")) {
      throw usage(`Unknown account flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (v === "add") {
    if (positional.length > 0)
      throw usage("account add codex takes no positional argument; use --label.");
    return { verb: v, label: values.get("--label") };
  }
  if (v === "rename") {
    const hasId = values.has("--id");
    if (positional.length === 2 || (positional.length === 1 && hasId)) {
      return {
        verb: v,
        selector: positional.length === 2 ? positional[0] : undefined,
        id: values.get("--id"),
        newLabel: positional[positional.length - 1],
      };
    }
    throw usage(
      "account rename codex needs <label> <new-label>, or --id <generated-id> <new-label>."
    );
  }
  if (positional.length > 1) throw usage(`account ${v} codex names one account.`);
  if (positional.length === 0 && !values.has("--id")) {
    throw usage(`account ${v} codex needs a label or --id <generated-id>.`);
  }
  const target = { selector: positional[0], id: values.get("--id") };
  if (v === "remove") {
    return { verb: v, ...target, yes: flags.has("--yes"), deleteFile: flags.has("--delete-file") };
  }
  return { verb: v, ...target };
}

/** `account import claude [--label <label>]`, strictly. */
export function parseClaudeImport(args: string[]): { label?: string } {
  const [, provider, ...rest] = args;
  if (provider !== "claude") {
    throw usage(
      `account import takes the claudish provider \`claude\`${provider ? `, not ${provider}` : ""}.`
    );
  }
  let label: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg !== "--label") {
      throw usage(
        arg.startsWith("-")
          ? `Unknown account flag: ${arg}`
          : "account import claude takes no positional argument; use --label."
      );
    }
    const value = rest[++i];
    if (label !== undefined || value === undefined || value.startsWith("-")) {
      throw usage("--label needs exactly one value.");
    }
    label = value;
  }
  return label === undefined ? {} : { label };
}

/**
 * `account import claude`: the one place a grant to Claude Code's login item
 * is made. A refusal exits 1, an unknown outcome 3.
 */
async function importClaude(args: string[]): Promise<void> {
  const opts = parseClaudeImport(args);
  const { grantClaudeCodeItemAccess } = await import("./auth/claude-code-credentials.js");
  const { ClaudeAccountImport, ClaudeImportError } = await import(
    "./auth/accounts/claude-import.js"
  );
  const { activeConfigFile } = await import("./profile-config.js");
  try {
    const grant = grantClaudeCodeItemAccess(process.env, "read");
    const lines = await new ClaudeAccountImport({ grant, configPath: activeConfigFile }).run(opts);
    for (const line of lines) console.log(line);
  } catch (err) {
    if (err instanceof ClaudeImportError && err.exitCode === 3) {
      console.error(`[claudish account] ${err.message}`);
      process.exit(3);
    }
    throw err;
  }
}

const CLAUDE_VERBS = ["add", "enable", "disable", "remove", "rename"] as const;

/**
 * `account add|enable|disable|rename|remove claude …`, strictly, as for Codex:
 * `--label` only on add, `--yes` only on remove, no `--delete-file`.
 */
export function parseClaudeMutation(args: string[]): ClaudeManagementCommand {
  const [verb, provider, ...rest] = args;
  if (verb === "use") throw usage("`account use claude` is parsed by parseClaudeUse.");
  if (!(CLAUDE_VERBS as readonly string[]).includes(verb) || provider !== "claude") {
    throw usage(`Unknown Claude account subcommand: ${verb} ${provider ?? ""}`.trim());
  }
  const values = new Map<string, string>();
  let yes = false;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--label" || arg === "--id") {
      if ((arg === "--label") !== (verb === "add")) {
        throw usage(`${arg} does not apply to account ${verb}.`);
      }
      const value = rest[++i];
      if (values.has(arg) || value === undefined || value.startsWith("-")) {
        throw usage(`${arg} needs exactly one value.`);
      }
      values.set(arg, value);
    } else if (arg === "--yes") {
      if (verb !== "remove" || yes) throw usage("--yes applies once, only to account remove.");
      yes = true;
    } else if (arg.startsWith("-")) {
      throw usage(`Unknown account flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const id = values.get("--id");
  if (verb === "add") {
    if (positional.length > 0) {
      throw usage("account add claude takes no positional argument; use --label.");
    }
    const label = values.get("--label");
    return label === undefined ? { verb } : { verb, label };
  }
  if (verb === "rename") {
    if (positional.length === 2 || (positional.length === 1 && id !== undefined)) {
      return {
        verb,
        selector: positional.length === 2 ? positional[0] : undefined,
        id,
        newLabel: positional[positional.length - 1],
      };
    }
    throw usage(
      "account rename claude needs <label> <new-label>, or --id <generated-id> <new-label>."
    );
  }
  if (positional.length > 1) throw usage(`account ${verb} claude names one account.`);
  if (positional.length === 0 && id === undefined) {
    throw usage(`account ${verb} claude needs a label or --id <generated-id>.`);
  }
  const target = { selector: positional[0], id };
  return verb === "remove"
    ? { verb, ...target, yes }
    : { verb: verb as "enable" | "disable", ...target };
}

/** The verbs that read Claude Code's item; the row verbs touch only claudish's files. */
const CLAUDE_VERBS_WITH_ITEM: ReadonlySet<string> = new Set(["add", "login"]);

/**
 * The Claude management for `verb`. Only a verb that reads Claude Code's item gets
 * the one grant this process makes, so a refused grant never blocks a row verb.
 */
export async function claudeManagement(
  verb: ClaudeManagementCommand["verb"],
  grantAccess?: (env: NodeJS.ProcessEnv, mode: "read") => ClaudeCodeItemGrant
): Promise<ClaudeAccountManagementType> {
  const { grantClaudeCodeItemAccess } = await import("./auth/claude-code-credentials.js");
  const { ClaudeAccountManagement } = await import("./auth/accounts/claude-management.js");
  const { activeConfigFile } = await import("./profile-config.js");
  const grant = CLAUDE_VERBS_WITH_ITEM.has(verb)
    ? (grantAccess ?? grantClaudeCodeItemAccess)(process.env, "read")
    : undefined;
  return new ClaudeAccountManagement({
    configPath: activeConfigFile,
    ...(grant === undefined ? {} : { grant }),
  });
}

export type ClaudeUseCommand =
  | { resume: true }
  | { resume: false; selector?: string; id?: string; yes: boolean };

/** `account use claude <label|email> [--id <id>] [--yes]`, or `account use claude --resume` alone. */
export function parseClaudeUse(args: string[]): ClaudeUseCommand {
  const [verb, provider, ...rest] = args;
  if (verb !== "use" || provider !== "claude") {
    throw usage(`Unknown Claude account subcommand: ${verb} ${provider ?? ""}`.trim());
  }
  if (rest.includes("--resume")) {
    if (rest.length !== 1) throw usage("account use claude --resume takes nothing else.");
    return { resume: true };
  }
  let id: string | undefined;
  let yes = false;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--id") {
      const value = rest[++i];
      if (id !== undefined || value === undefined || value.startsWith("-")) {
        throw usage("--id needs exactly one value.");
      }
      id = value;
    } else if (arg === "--yes") {
      if (yes) throw usage("--yes applies once.");
      yes = true;
    } else if (arg.startsWith("-")) {
      throw usage(`Unknown account flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 1) throw usage("account use claude names one account.");
  if (positional.length === 0 && id === undefined) {
    throw usage("account use claude needs a label or --id <generated-id>, or --resume.");
  }
  return { resume: false, selector: positional[0], id, yes };
}

/** `account use claude …`: the one write grant to Claude Code's item this process makes. */
async function useClaude(args: string[]): Promise<void> {
  const command = parseClaudeUse(args);
  const { grantClaudeCodeItemAccess } = await import("./auth/claude-code-credentials.js");
  const { ClaudeHandoffError, resumeClaudeHandoff, runClaudeHandoff } = await import(
    "./auth/accounts/claude-handoff.js"
  );
  const { activeConfigFile } = await import("./profile-config.js");
  try {
    const grant = grantClaudeCodeItemAccess(process.env, "write");
    const deps = { configPath: activeConfigFile };
    const lines = command.resume
      ? await resumeClaudeHandoff({ grant, deps })
      : await runClaudeHandoff({
          to: {
            ...(command.selector === undefined ? {} : { selector: command.selector }),
            ...(command.id === undefined ? {} : { id: command.id }),
            yes: command.yes,
          },
          grant,
          deps,
        });
    for (const line of lines) console.log(line);
  } catch (err) {
    if (err instanceof ClaudeHandoffError && err.exitCode === 3) {
      console.error(`[claudish account] ${err.message}`);
      process.exit(3);
    }
    throw err;
  }
}

/** `account add|enable|disable|rename|remove|use claude`. */
async function mutateClaude(args: string[]): Promise<void> {
  if (args[0] === "use") {
    await useClaude(args);
    return;
  }
  const command = parseClaudeMutation(args);
  for (const line of await (await claudeManagement(command.verb)).run(command)) console.log(line);
}

/** `claudish login claude <label>`: a fresh login of a row claudish may refresh. */
export async function loginClaudeAccount(label: string | undefined): Promise<string[]> {
  if (label === undefined) {
    throw new Error(
      "`claudish login claude` needs the account's label: `claudish login claude <label>`."
    );
  }
  return (await claudeManagement("login")).run({ verb: "login", selector: label });
}

const HOUR_MS = 3_600_000;

/** `36h`, `3d` → ms; null when malformed or outside 1 h–7 d (§3.1). */
export function parseForecastHorizon(value: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([hd])$/.exec(value.trim());
  if (!m) return null;
  const ms = Number(m[1]) * (m[2] === "d" ? 24 : 1) * HOUR_MS;
  return ms >= HOUR_MS && ms <= 168 * HOUR_MS ? ms : null;
}

export const FORECAST_HELP = `Usage:
  claudish account forecast [--json] [--horizon <h|d>] [--provider codex]

The allowance trajectory, alerts and sessions of a claudish provider's account pool.
  --json              print the claudish.allowance.v1 report
  --horizon <h|d>     how far ahead to project, 1h to 7d (default 7d)
  --provider codex    the claudish provider (openai-codex); the only one with a model today`;

/**
 * `--provider` → the claudish provider whose model the report reads. A known
 * provider with no allowance model and an unknown name are refused separately.
 */
function forecastProvider(value: string | undefined): AccountProvider | string {
  if (value === "codex" || value === "openai-codex") return "openai-codex";
  if (value === undefined || value.startsWith("-")) return "--provider needs a value: codex.";
  if (value === "claude" || value === "anthropic") {
    return `account forecast: ${value} has no allowance model yet; use --provider codex.`;
  }
  return `account forecast: unknown provider "${value}"; the only provider with an allowance model is codex.`;
}

/**
 * `claudish account forecast [--json] [--horizon <h|d>] [--provider codex]`
 * (allowance §3.1): the service's `report()`, printed as `claudish.allowance.v1`
 * JSON or through the pure renderer. A view, so it never touches the mutation
 * parser. `--help` prints FORECAST_HELP and exits 0; bad arguments exit 2.
 */
async function forecastCommand(args: string[]): Promise<void> {
  let horizonMs = 168 * HOUR_MS;
  let json = false;
  let provider: AccountProvider = "openai-codex";
  if (args.includes("--help") || args.includes("-h")) {
    console.log(FORECAST_HELP);
    return;
  }
  const fail = (problem: string) => {
    console.error(problem);
    process.exitCode = 2;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "forecast") continue;
    if (arg === "--json") json = true;
    else if (arg === "--horizon") {
      const parsed = parseForecastHorizon(args[++i] ?? "");
      if (parsed === null) return fail("--horizon must be between 1h and 7d");
      horizonMs = parsed;
    } else if (arg === "--provider") {
      const resolved = forecastProvider(args[++i]);
      if (resolved !== "openai-codex") return fail(resolved);
      provider = resolved;
    } else return fail(`Unknown account forecast argument: ${arg}\n\n${FORECAST_HELP}`);
  }
  const { getAllowanceService } = await import("./auth/accounts/allowance-service.js");
  const report = await getAllowanceService().report(provider, horizonMs);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const { renderForecast } = await import("./account-forecast-render.js");
  for (const line of renderForecast(report, { ok, warn, bad, dim, strong })) console.log(line);
}

/** `claudish account [list|status|forecast] [--json] [--refresh]`, or one explicit Codex mutation. */
export async function accountCommand(args: string[]): Promise<void> {
  const sub = args.find((a) => !a.startsWith("-")) ?? "status";
  if (sub === "status" && (args.includes("--help") || args.includes("-h"))) {
    console.log(ACCOUNT_HELP);
    return;
  }
  if (sub === "forecast") {
    await forecastCommand(args);
    return;
  }

  if (sub !== "list" && sub !== "status") {
    // Mutations parse strictly from their own position; views keep their old leniency.
    if (args[0] !== sub) throw usage("Put flags after `account <verb> codex`.");
    if (sub === "import") {
      await importClaude(args);
      return;
    }
    if (args[1] === "claude") {
      await mutateClaude(args);
      return;
    }
    const command = parseAccountMutation(args);
    const { CodexAccountManagement } = await import("./auth/accounts/management.js");
    for (const line of await new CodexAccountManagement().run(command)) console.log(line);
    return;
  }

  const json = args.includes("--json");
  const refresh = args.includes("--refresh");

  if (refresh) {
    // Re-read past every cache, and flush anything this process coalesced.
    // NOT a vendor call: claudish never spends quota to measure quota.
    getAccountRegistry().invalidate();
    const state = getStateStore();
    await state.flush();
    state.read(true);
  }

  const reports = collect();
  if (json) {
    console.log(JSON.stringify(toJson(reports), null, 2));
    return;
  }
  printHuman(reports, sub === "status");
}
