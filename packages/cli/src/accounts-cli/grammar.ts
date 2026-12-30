/**
 * `claudish <verb> [<provider>] [<account>] [flags]`, parsed strictly and with
 * no I/O: every malformed, extra or unknown argument is refused here, exit 2,
 * before a prompt, a browser, a lock or a store is touched.
 *
 *   login|add [<provider>] [<account>] [--id <id>] [--enable | --rename <new>] [--from-claude-code]
 *   login     claude --ending   (log in to every account that needs it, one by one)
 *   remove    [<provider>] [<account>] [--id <id>] [--yes] [--disable | --delete-file]
 *   switch    [<provider>] [<account>] [--id <id>] [--yes] | --resume | --follow on|off
 *   autoswitch [claude]   (the auto-switch screen; claude when no provider is named)
 *   usage     [<provider>] [<account>] [--id <id>] [--json] [--verbose] [--refresh] [--forecast [--horizon <h|d>]]
 *   stats     [<provider>] [<account>] [--id <id>] [--json] [--since <h|d>]
 *
 * `switch claude --id <id> --if-exhausted <id> --item <key>` is the form the
 * proxy starts to follow Claude Code's login; it is accepted, not advertised.
 */

import {
  type AccountVerb,
  type ProviderAccounts,
  isAccountVerb,
  notSupportedLine,
  resolveProvider,
  unknownProviderLine,
} from "./capabilities.js";

export interface AccountCommand {
  verb: AccountVerb;
  provider?: { typed: string; entry: ProviderAccounts };
  /** A label or the account's email. */
  account?: string;
  id?: string;
  help: boolean;
  enable: boolean;
  rename?: string;
  fromClaudeCode: boolean;
  /** `login claude --ending`: log in to every account that needs it. */
  ending?: true;
  yes: boolean;
  disable: boolean;
  deleteFile: boolean;
  resume: boolean;
  follow?: "on" | "off";
  /**
   * Open the auto-switch screen first: set by the dispatcher for `autoswitch`, which it runs as
   * `switch claude` opened on that screen. Never read from argv.
   */
  auto?: boolean;
  ifExhausted?: string;
  item?: string;
  json: boolean;
  /** `usage --verbose`: each row's details and the pool's settings. */
  verbose: boolean;
  refresh: boolean;
  forecast: boolean;
  horizonMs?: number;
  sinceMs?: number;
}

export type ParsedAccountArgv =
  | { ok: true; command: AccountCommand }
  | { ok: false; stderr: string; exitCode: 2 };

const HOUR_MS = 3_600_000;

/** Flags that take a value, per verb. */
const VALUE_FLAGS: Record<AccountVerb, readonly string[]> = {
  login: ["--id", "--rename"],
  add: ["--id", "--rename"],
  remove: ["--id"],
  switch: ["--id", "--follow", "--if-exhausted", "--item"],
  autoswitch: [],
  usage: ["--id", "--horizon"],
  stats: ["--id", "--since"],
};

/** Flags that stand alone, per verb. */
const SWITCH_FLAGS: Record<AccountVerb, readonly string[]> = {
  login: ["--enable", "--from-claude-code", "--ending"],
  add: ["--enable", "--from-claude-code"],
  remove: ["--yes", "--disable", "--delete-file"],
  switch: ["--yes", "--resume"],
  autoswitch: [],
  usage: ["--json", "--verbose", "--refresh", "--forecast"],
  stats: ["--json"],
};

const ALL_VALUE_FLAGS: ReadonlySet<string> = new Set(Object.values(VALUE_FLAGS).flat());

/** `36h`, `3d` -> ms; null when malformed. */
export function parseDuration(value: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([hd])$/.exec(value.trim());
  if (!m) return null;
  const ms = Number(m[1]) * (m[2] === "d" ? 24 : 1) * HOUR_MS;
  return ms > 0 ? ms : null;
}

/**
 * Whether argv runs an account verb rather than a prompt. The first positional
 * must be a verb, and the next positional word (skipping the values of the
 * account flags) must be absent or a provider name: `claudish add tests for x`
 * stays a prompt. `isProviderName` also answers for claudish providers outside
 * the table, so `claudish usage glm` reaches the unknown-provider refusal.
 */
export function isAccountVerbInvocation(
  argv: readonly string[],
  isProviderName: (name: string) => boolean
): boolean {
  const at = argv.findIndex((a) => !a.startsWith("-"));
  if (at < 0 || !isAccountVerb(argv[at])) return false;
  for (let i = at + 1; i < argv.length; i++) {
    const word = argv[i] as string;
    if (word.startsWith("-")) {
      if (ALL_VALUE_FLAGS.has(word)) i++;
      continue;
    }
    return isProviderName(word);
  }
  return true;
}

function blank(verb: AccountVerb): AccountCommand {
  return {
    verb,
    help: false,
    enable: false,
    fromClaudeCode: false,
    yes: false,
    disable: false,
    deleteFile: false,
    resume: false,
    json: false,
    verbose: false,
    refresh: false,
    forecast: false,
  };
}

/** Parse `argv`, which starts at the verb. */
export function parseAccountArgv(argv: readonly string[]): ParsedAccountArgv {
  const [verbWord, ...rest] = argv;
  if (!isAccountVerb(verbWord)) {
    return { ok: false, stderr: `claudish: ${verbWord ?? ""} is not an account verb`, exitCode: 2 };
  }
  const verb = verbWord;
  const positional: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  let help = false;
  let flagProblem: string | null = null;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (VALUE_FLAGS[verb].includes(arg)) {
      const value = rest[++i];
      if (values.has(arg) || value === undefined || value.startsWith("-")) {
        flagProblem ??= `${arg} needs exactly one value.`;
      } else values.set(arg, value);
    } else if (SWITCH_FLAGS[verb].includes(arg)) {
      if (flags.has(arg)) flagProblem ??= `${arg} was given twice.`;
      flags.add(arg);
    } else if (arg.startsWith("-")) {
      flagProblem ??= `unknown flag ${arg}.`;
    } else {
      positional.push(arg);
    }
  }

  const [providerTyped, account, ...extra] = positional;
  const command = blank(verb);
  command.help = help;
  const refuse = (problem: string): ParsedAccountArgv => ({
    ok: false,
    stderr: `claudish ${verb}${providerTyped ? ` ${providerTyped}` : ""}: ${problem}`,
    exitCode: 2,
  });

  if (providerTyped !== undefined) {
    const entry = resolveProvider(providerTyped);
    if (!entry) {
      return { ok: false, stderr: unknownProviderLine(verb, providerTyped), exitCode: 2 };
    }
    if (!entry.verbs.has(verb)) {
      return { ok: false, stderr: notSupportedLine(verb, providerTyped), exitCode: 2 };
    }
    command.provider = { typed: providerTyped, entry };
  }
  if (help) return { ok: true, command };
  if (flagProblem) return refuse(flagProblem);
  if (extra.length > 0) return refuse("names one account.");

  const entry = command.provider?.entry;
  const id = values.get("--id");
  if (account !== undefined) command.account = account;
  if (id !== undefined) command.id = id;
  const named = account !== undefined || id !== undefined;
  if (entry?.accounts === "single" && named) {
    return refuse(`${entry.key} keeps one login and takes no account name.`);
  }
  if (entry === undefined && id !== undefined) return refuse("--id needs a provider.");

  switch (verb) {
    case "login":
    case "add": {
      command.enable = flags.has("--enable");
      const rename = values.get("--rename");
      if (rename !== undefined) command.rename = rename;
      command.fromClaudeCode = flags.has("--from-claude-code");
      if (flags.has("--ending")) {
        if (entry?.key !== "claude")
          return refuse("--ending works with claude only: claudish login claude --ending");
        if (named || command.enable || rename !== undefined || command.fromClaudeCode) {
          return refuse("Use --ending on its own: claudish login claude --ending");
        }
        command.ending = true;
      }
      if (entry?.accounts === "single" && (command.enable || rename !== undefined)) {
        return refuse(`${entry.key} keeps one login and takes no account name.`);
      }
      if (command.enable && rename !== undefined) {
        return refuse("--enable and --rename are separate changes; give one.");
      }
      if ((command.enable || rename !== undefined) && !named) {
        return refuse(`${command.enable ? "--enable" : "--rename"} needs an account.`);
      }
      if (command.fromClaudeCode && entry?.key !== "claude") {
        return refuse("--from-claude-code applies to claude only.");
      }
      if (command.fromClaudeCode && (command.enable || rename !== undefined || id !== undefined)) {
        return refuse("--from-claude-code adds a new account; it takes only a name.");
      }
      return { ok: true, command };
    }
    case "remove": {
      command.yes = flags.has("--yes");
      command.disable = flags.has("--disable");
      command.deleteFile = flags.has("--delete-file");
      if (entry?.accounts === "single" && (command.disable || command.deleteFile)) {
        return refuse(`${entry.key} keeps one login and takes no account name.`);
      }
      if (command.disable && command.deleteFile) {
        return refuse("--disable and --delete-file are separate changes; give one.");
      }
      if (command.deleteFile && entry?.key !== "codex") {
        return refuse("--delete-file applies to codex only.");
      }
      return { ok: true, command };
    }
    case "switch": {
      command.yes = flags.has("--yes");
      command.resume = flags.has("--resume");
      const follow = values.get("--follow");
      const ifExhausted = values.get("--if-exhausted");
      const item = values.get("--item");
      if (command.resume) {
        if (named || command.yes || follow !== undefined || ifExhausted || item) {
          return refuse("--resume takes nothing else.");
        }
        if (entry?.key !== "claude") return refuse("--resume applies to claude only.");
        return { ok: true, command };
      }
      if (follow !== undefined) {
        if (follow !== "on" && follow !== "off") return refuse("--follow takes on or off.");
        if (entry?.key !== "claude") return refuse("--follow applies to claude only.");
        if (named || command.yes || ifExhausted || item) {
          return refuse("--follow takes nothing else.");
        }
        command.follow = follow;
        return { ok: true, command };
      }
      if (ifExhausted !== undefined || item !== undefined) {
        if (ifExhausted === undefined || item === undefined || id === undefined) {
          return refuse("--if-exhausted needs --id and --item.");
        }
        if (entry?.key !== "claude") return refuse("--if-exhausted applies to claude only.");
        command.ifExhausted = ifExhausted;
        command.item = item;
      }
      return { ok: true, command };
    }
    case "autoswitch": {
      if (named) return refuse("takes no account.");
      return { ok: true, command };
    }
    case "usage": {
      command.json = flags.has("--json");
      command.verbose = flags.has("--verbose");
      command.refresh = flags.has("--refresh");
      command.forecast = flags.has("--forecast");
      const horizon = values.get("--horizon");
      if (command.forecast && entry?.key !== "codex") {
        return refuse("--forecast applies to codex only.");
      }
      if (horizon !== undefined) {
        if (!command.forecast) return refuse("--horizon needs --forecast.");
        const ms = parseDuration(horizon);
        if (ms === null || ms < HOUR_MS || ms > 168 * HOUR_MS) {
          return refuse("--horizon must be between 1h and 7d.");
        }
        command.horizonMs = ms;
      }
      return { ok: true, command };
    }
    case "stats": {
      command.json = flags.has("--json");
      const since = values.get("--since");
      if (since !== undefined) {
        const ms = parseDuration(since);
        if (ms === null) return refuse("--since takes a duration such as 36h or 7d.");
        command.sinceMs = ms;
      }
      return { ok: true, command };
    }
  }
}
