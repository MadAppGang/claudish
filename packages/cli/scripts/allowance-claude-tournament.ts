/**
 * The allowance tournament on Claude pools (`allowance.md` § The tournament and its gate):
 * `sticky`, `ebr` and `lookahead` on paired seeds over the Claude-pool scenarios
 * (`CLAUDE_POOL_SCENARIOS`), or a replay of a recorded Claude ledger.
 *
 *   bun packages/cli/scripts/allowance-claude-tournament.ts [--seeds 5] [--days 14]
 *     [--scenario <substring>] [--jobs N] [--json <file>]
 *   bun packages/cli/scripts/allowance-claude-tournament.ts --replay <usage/raw dir> \
 *     --order <id,id,…> --sizes <tokens,…> [--five-hour-share 0.125] [--json <file>]
 *
 * Metrics per run: hours with no account (blocked hours), sessions paused at the
 * limit (sessions with an unserved request), allowance lost at refills (the
 * governing window's unused share at each reset), switches, and unserved demand.
 * The replay reads the ledger directory it is given and writes nothing beside
 * `--json`.
 */

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { DEFAULT_ALLOWANCE_CONFIG } from "../src/auth/accounts/allowance/constants.ts";
import { type RunSummary, summarize } from "../src/auth/accounts/allowance/sim/metrics.ts";
import {
  type PoolMoveCause,
  type RunLog,
  runScenario,
} from "../src/auth/accounts/allowance/sim/run.ts";
import {
  CLAUDE_POOL_SCENARIOS,
  type Scenario,
} from "../src/auth/accounts/allowance/sim/scenarios.ts";
import { CONTESTANTS, type Contestant } from "../src/auth/accounts/allowance/sim/tournament.ts";
import { type Demand, generateTrace } from "../src/auth/accounts/allowance/sim/traces.ts";
import {
  DEFAULT_HIDDEN_WEIGHTS,
  type VendorAccountSpec,
  costOf,
} from "../src/auth/accounts/allowance/sim/vendor.ts";
import type { AllowanceConfig } from "../src/auth/accounts/allowance/types.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Monday 2026-10-26 00:00 UTC, the tournament's T0. */
const START = Date.UTC(2026, 9, 26);
/**
 * `today`: the earlier rule (config order, `selectionOrder: "config"`); `expiry`: stay, then the
 * earliest period reset (`selectionOrder: "expiry"`); `priority`: the priority order alone over the
 * measured order (the accounts' weekly capacity, most first; `selectionOrder: "priority"`);
 * `refill`: the rule production runs, the switching order (the soonest weekly refill first, the
 * measured order breaking ties). `today`, `expiry` and `priority` are comparison rules only.
 */
const NAMES = ["today", "expiry", "priority", "refill"] as const;
const MOVE_CAUSES: readonly PoolMoveCause[] = ["5h", "7d", "blocked", "other"];
type Name = (typeof NAMES)[number];

interface Args {
  seeds: number;
  days: number;
  scenario: string | undefined;
  jobs: number;
  json: string | null;
  replay: string | null;
  order: string[];
  sizes: number[];
  fiveHourShare: number;
  shard: { k: number; n: number } | null;
  planLatencyMs: number;
}

function parseArgs(argv: readonly string[]): Args {
  const a: Args = {
    seeds: 5,
    days: 14,
    scenario: undefined,
    jobs: 1,
    json: null,
    replay: null,
    order: [],
    sizes: [],
    fiveHourShare: 1 / 8,
    shard: null,
    planLatencyMs: 43,
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1] ?? "";
    switch (argv[i]) {
      case "--seeds":
        a.seeds = Number(v);
        i++;
        break;
      case "--days":
        a.days = Number(v);
        i++;
        break;
      case "--scenario":
        a.scenario = v;
        i++;
        break;
      case "--jobs":
        a.jobs = Math.max(1, Number(v));
        i++;
        break;
      case "--json":
        a.json = v;
        i++;
        break;
      case "--replay":
        a.replay = v;
        i++;
        break;
      case "--order":
        a.order = v.split(",").filter(Boolean);
        i++;
        break;
      case "--sizes":
        a.sizes = v.split(",").map(Number);
        i++;
        break;
      case "--five-hour-share":
        a.fiveHourShare = Number(v);
        i++;
        break;
      case "--plan-latency":
        a.planLatencyMs = Number(v);
        i++;
        break;
      case "--shard": {
        const [k, n] = v.split("/").map(Number);
        a.shard = { k: k ?? 0, n: n ?? 1 };
        i++;
        break;
      }
      default:
        throw new Error(`unknown flag ${argv[i]}`);
    }
  }
  return a;
}

// ---------------------------------------------------------------------------
// One run's metrics

interface Metrics {
  scenario: string;
  contestant: Name;
  seed: number;
  /** Hours in which the pool had no account (every account at a limit, or a request refused). */
  gapHours: number;
  /** Sessions with at least one request no account could serve. */
  pausedSessions: number;
  sessions: number;
  /** Unserved demand, % of demand. */
  unservedPct: number;
  unservedCu: number;
  /** The governing window's unused allowance at its resets, in account-weeks. */
  refillLossAccountWeeks: number;
  /** The same, % of the allowance bought (`wastePct`). */
  refillLossPct: number;
  switches: number;
  switchesPerDay: number;
  /** Moves of the pool's account per day: one per move, however many sessions follow it. */
  poolMovesPerDay: number;
  /** Pool moves per day by why the pool left the account. */
  moveCauses: Record<PoolMoveCause, number>;
  /** Distinct accounts served per 7 days (the whole run when shorter). */
  accountsPerWeek: number;
  /** Mean cache rebuild of a move whose account could still serve (a return), in weighted tokens. */
  rebuildPerReturn: number | null;
  /** For the gate: demand-weighted blocked hours. */
  dwBlockedHours: number;
  staleShare: number | null;
}

function sessionOf(thread: string): string {
  const i = thread.indexOf(".sub");
  return i < 0 ? thread : thread.slice(0, i);
}

function metricsOf(
  log: RunLog,
  summary: RunSummary,
  trace: readonly Demand[],
  specs: VendorAccountSpec[]
): Metrics {
  const paused = new Set<string>();
  const sessions = new Set<string>();
  log.requests.forEach((r, i) => {
    const s = trace[i]?.session ?? sessionOf(r.thread);
    sessions.add(s);
    if (r.account === null) paused.add(s);
  });
  let lostWeeks = 0;
  for (const r of log.resets) {
    const spec = specs.find((s) => s.id === r.account);
    const week = spec?.windows.find((w) => w.lengthMinutes === 10_080)?.capacityCu ?? r.capacityCu;
    if (r.capacityCu === week) lostWeeks += r.leftCu / week;
  }
  return {
    scenario: log.scenario,
    contestant: log.contestant as Name,
    seed: log.seed,
    gapHours: log.hours.filter((h) => h.blocked !== null).length,
    pausedSessions: paused.size,
    sessions: sessions.size,
    unservedPct: summary.demandCu > 0 ? (100 * summary.unservedCu) / summary.demandCu : 0,
    unservedCu: summary.unservedCu,
    refillLossAccountWeeks: lostWeeks,
    refillLossPct: summary.wastePct,
    switches: log.requests.filter((r) => r.switched).length,
    switchesPerDay: summary.switchesPerDay,
    poolMovesPerDay: log.poolMoves.length / summary.days,
    moveCauses: Object.fromEntries(
      MOVE_CAUSES.map((c) => [c, log.poolMoves.filter((m) => m.cause === c).length / summary.days])
    ) as Record<PoolMoveCause, number>,
    dwBlockedHours: summary.demandWeightedBlockedHours.all,
    staleShare: summary.staleShare,
    accountsPerWeek: accountsPerWeekOf(log),
    rebuildPerReturn: rebuildPerReturnOf(log),
  };
}

/** Distinct accounts served in each 7-day block of the run, averaged; a shorter run is one block. */
function accountsPerWeekOf(log: RunLog): number {
  const blocks = new Map<number, Set<string>>();
  for (const r of log.requests) {
    if (r.account === null) continue;
    const block = Math.floor((r.at - log.start) / (7 * DAY_MS));
    let set = blocks.get(block);
    if (!set) {
      set = new Set();
      blocks.set(block, set);
    }
    set.add(r.account);
  }
  const sizes = [...blocks.values()].map((b) => b.size);
  return sizes.length > 0 ? sizes.reduce((a, b) => a + b, 0) / sizes.length : 0;
}

function rebuildPerReturnOf(log: RunLog): number | null {
  const returns = log.poolMoves.filter((m) => m.cause === "other");
  if (returns.length === 0) return null;
  return returns.reduce((a, m) => a + m.rebuildCu, 0) / returns.length;
}

/** One line per UTC day: pool moves by cause, and the per-session account changes. */
function movesByDay(name: string, log: RunLog): string {
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const days = [...new Set(log.requests.map((r) => day(r.at)))].sort();
  return days
    .map((d) => {
      const moves = log.poolMoves.filter((m) => day(m.at) === d);
      const causes = MOVE_CAUSES.map((c) => `${c} ${moves.filter((m) => m.cause === c).length}`);
      const changes = log.requests.filter((r) => r.switched && day(r.at) === d).length;
      return `[replay] ${name} ${d}: pool moves ${moves.length} (${causes.join(", ")}); session account changes ${changes}\n`;
    })
    .join("");
}

/** The measured order the priority rule fills in: weekly capacity, most first; ties in list order. */
function measuredOrderOf(specs: readonly VendorAccountSpec[]): string[] {
  const weekly = (s: VendorAccountSpec) =>
    s.windows.reduce((best, w) => (w.lengthMinutes > best.lengthMinutes ? w : best)).capacityCu;
  return specs
    .map((s, i) => ({ id: s.id, i, w: weekly(s) }))
    .sort((a, b) => b.w - a.w || a.i - b.i)
    .map((x) => x.id);
}

function runAll(
  scenario: Scenario,
  seed: number,
  days: number,
  start: number,
  trace: readonly Demand[],
  planLatencyMs: number,
  perDay = false
): Metrics[] {
  const cfg: AllowanceConfig = { ...DEFAULT_ALLOWANCE_CONFIG, ...scenario.cfg };
  const specs = scenario.accounts(start);
  const out: Metrics[] = [];
  for (const name of NAMES) {
    const contestant = CONTESTANTS.find((c) => c.name === "sticky") as Contestant;
    const run: AllowanceConfig =
      name === "today"
        ? { ...cfg, selectionOrder: "config" }
        : name === "expiry"
          ? { ...cfg, selectionOrder: "expiry" }
          : name === "priority"
            ? { ...cfg, selectionOrder: "priority", priority: measuredOrderOf(specs) }
            : { ...cfg, priority: measuredOrderOf(specs) };
    const log = runScenario({
      seed,
      scenario,
      contestant,
      days,
      start,
      trace,
      cfg: run,
      planLatencyMs,
    });
    out.push({
      ...metricsOf(log, summarize(log, run, { alerts: false }), trace, specs),
      contestant: name,
    });
    if (perDay) process.stderr.write(movesByDay(name, log));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The replay

interface LedgerEvent {
  kind: string;
  at: number;
  account?: string;
  session?: string | null;
  model?: string;
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number };
  readings?: {
    key: string;
    lengthMinutes: number | null;
    usedFraction: number | null;
    resetAt: number | null;
  }[];
  windows?:
    | {
        key: string;
        lengthMinutes: number | null;
        usedFraction: number | null;
        resetAt: number | null;
      }[]
    | null;
}

async function replayScenario(
  args: Args
): Promise<{ scenario: Scenario; trace: Demand[]; start: number; days: number }> {
  const { parseLedgerRow, modelEventOf } = await import(
    "../src/auth/accounts/ledger/ledger-row.ts"
  );
  const dir = args.replay as string;
  const events: LedgerEvent[] = [];
  for (const f of readdirSync(dir).sort()) {
    for (const line of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
      const r = line ? parseLedgerRow(line) : null;
      if (!r || r.provider !== "native-anthropic") continue;
      const e = modelEventOf(r) as LedgerEvent | null;
      if (e) events.push(e);
    }
  }
  events.sort((a, b) => a.at - b.at);
  const responses = events.filter((e) => e.kind === "response" && e.tokens);
  if (responses.length === 0) throw new Error("no Claude response in the ledger");
  const first = responses[0]?.at as number;
  const last = responses[responses.length - 1]?.at as number;
  const start = Math.floor(first / HOUR_MS) * HOUR_MS;
  const days = Math.ceil((last + HOUR_MS - start) / DAY_MS);

  // Demand: every recorded request, its input counted Codex-style (cache included) for `costOf`.
  const trace: Demand[] = responses.map((e) => {
    const t = e.tokens as NonNullable<LedgerEvent["tokens"]>;
    const session = e.session ?? `nosession-${e.account}`;
    return {
      at: e.at,
      session,
      thread: session,
      turn: 1,
      tokens: {
        input: t.input + t.cacheRead + t.cacheWrite,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite,
        output: t.output,
      },
      model: e.model ?? "claude",
    };
  });
  // The vendor meters with the hidden weights; capacity in those units is the measured
  // plain-token size times this mix's weighted share.
  let plain = 0;
  let weighted = 0;
  for (const d of trace) {
    plain += d.tokens.input + d.tokens.output;
    weighted += costOf({ id: "", windows: [], weights: DEFAULT_HIDDEN_WEIGHTS }, d);
  }
  const ratio = weighted / plain;

  // Each account's 7d state at the start: its last reading before `first`, else its first after.
  const weekReading = (id: string) => {
    const readingsOf = (e: LedgerEvent) =>
      (e.readings ?? e.windows ?? []).filter(
        (w) => w.lengthMinutes === 10_080 && w.usedFraction !== null
      );
    const mine = events.filter((e) => e.account === id && readingsOf(e).length > 0);
    const before = mine.filter((e) => e.at <= first).pop();
    const after = mine.find((e) => e.at > first);
    const e = before ?? after;
    return e ? readingsOf(e)[0] : undefined;
  };
  const specs = (s: number): VendorAccountSpec[] =>
    args.order.map((id, i) => {
      const size = (args.sizes[i] ?? args.sizes[0] ?? 5e9) * ratio;
      const r = weekReading(id);
      const resetAt = r?.resetAt ?? s + (6 + 21 * i) * HOUR_MS;
      // A reading taken after the start: its reset may already be one week on.
      const epochEnd = resetAt > s + 7 * DAY_MS ? resetAt - 7 * DAY_MS : resetAt;
      return {
        id,
        windows: [
          {
            slot: "secondary",
            lengthMinutes: 10_080,
            capacityCu: size,
            semantics: "fixed-start",
            usedCu: Math.min(1, r?.usedFraction ?? 0) * size,
            resetAt: Math.max(s + HOUR_MS, epochEnd),
          },
          {
            slot: "primary",
            lengthMinutes: 300,
            capacityCu: size * args.fiveHourShare,
            semantics: "first-use",
            usedCu: 0,
          },
        ],
        quantum: 0.01,
        rounding: "floor",
        admission: "below-cap",
        externalCuPerHour: 0,
      } satisfies VendorAccountSpec;
    });
  const scenario: Scenario = {
    name: `replay · ${new Date(first).toISOString().slice(0, 16)} → ${new Date(last).toISOString().slice(0, 16)} · 5h = week × ${args.fiveHourShare}`,
    profile: "steady",
    accounts: specs,
    alerts: false,
    cfg: { provider: "anthropic", thresholds: { switchAt: 0.99 } },
  };
  process.stderr.write(
    `[replay] ${trace.length} requests, ${(plain / 1e9).toFixed(2)}G tokens, ${days} d, weighted/plain ${ratio.toFixed(3)}\n`
  );
  for (const sp of specs(start)) {
    const w = sp.windows[0];
    process.stderr.write(
      `[replay]   ${sp.id.slice(0, 6)} used ${((100 * (w?.usedCu ?? 0)) / (w?.capacityCu ?? 1)).toFixed(0)} % reset +${(((w?.resetAt ?? start) - start) / HOUR_MS).toFixed(0)} h\n`
    );
  }
  return { scenario, trace, start, days };
}

// ---------------------------------------------------------------------------
// Aggregation and the gate

function median(xs: number[]): number {
  if (xs.length === 0) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}
function p95(xs: number[]): number {
  if (xs.length === 0) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] as number;
}

interface Row {
  scenario: string;
  contestant: Name;
  seeds: number;
  gapHours: [number, number];
  pausedSessions: [number, number];
  sessions: number;
  unservedPct: [number, number];
  unservedCu: [number, number];
  refillLossAccountWeeks: number;
  refillLossPct: number;
  switchesPerDay: number;
  poolMovesPerDay: number;
  moveCauses: Record<PoolMoveCause, number>;
  accountsPerWeek: number;
  rebuildPerReturn: number | null;
  dwBlockedHours: [number, number];
  staleShare: number | null;
}

function rows(all: Metrics[]): Row[] {
  const out: Row[] = [];
  for (const scenario of [...new Set(all.map((m) => m.scenario))]) {
    for (const contestant of NAMES) {
      const ms = all.filter((m) => m.scenario === scenario && m.contestant === contestant);
      if (ms.length === 0) continue;
      const pair = (pick: (m: Metrics) => number): [number, number] => [
        median(ms.map(pick)),
        p95(ms.map(pick)),
      ];
      const stale = ms.map((m) => m.staleShare).filter((x): x is number => x !== null);
      out.push({
        scenario,
        contestant,
        seeds: ms.length,
        gapHours: pair((m) => m.gapHours),
        pausedSessions: pair((m) => m.pausedSessions),
        sessions: median(ms.map((m) => m.sessions)),
        unservedPct: pair((m) => m.unservedPct),
        unservedCu: pair((m) => m.unservedCu),
        refillLossAccountWeeks: median(ms.map((m) => m.refillLossAccountWeeks)),
        refillLossPct: median(ms.map((m) => m.refillLossPct)),
        switchesPerDay: median(ms.map((m) => m.switchesPerDay)),
        poolMovesPerDay: median(ms.map((m) => m.poolMovesPerDay)),
        moveCauses: Object.fromEntries(
          MOVE_CAUSES.map((c) => [c, median(ms.map((m) => m.moveCauses[c]))])
        ) as Record<PoolMoveCause, number>,
        accountsPerWeek: median(ms.map((m) => m.accountsPerWeek)),
        rebuildPerReturn: (() => {
          const xs = ms.map((m) => m.rebuildPerReturn).filter((x): x is number => x !== null);
          return xs.length > 0 ? median(xs) : null;
        })(),
        dwBlockedHours: pair((m) => m.dwBlockedHours),
        staleShare: stale.length > 0 ? median(stale) : null,
      });
    }
  }
  return out;
}

const EPS = 1e-9;

/** Items 2, 3 and 5 of the gate, per scenario, against sticky on the same seeds. */
function gateOf(contestant: "expiry" | "priority" | "refill", rs: Row[]) {
  const fails: string[] = [];
  let strictly = false;
  for (const r of rs.filter((x) => x.contestant === contestant)) {
    const s = rs.find((x) => x.scenario === r.scenario && x.contestant === "today");
    if (!s) continue;
    if (r.unservedCu[0] > s.unservedCu[0] + EPS || r.unservedCu[1] > s.unservedCu[1] + EPS)
      fails.push(`2 (more unserved) on ${r.scenario}`);
    if (r.unservedCu[0] < s.unservedCu[0] - EPS) strictly = true;
    if (
      r.dwBlockedHours[0] > s.dwBlockedHours[0] + EPS ||
      r.dwBlockedHours[1] > s.dwBlockedHours[1] + EPS
    )
      fails.push(`3 (more blocked) on ${r.scenario}`);
    if (r.poolMovesPerDay > 1.2 * s.poolMovesPerDay + 1)
      fails.push(`5 (switches) on ${r.scenario}`);
  }
  if (!strictly) fails.push("2 (never strictly less unserved than sticky)");
  return { contestant, pass: fails.length === 0, fails };
}

function f(n: number, d = 1): string {
  return Number.isFinite(n) ? n.toFixed(d) : "—";
}

function render(rs: Row[], gates: ReturnType<typeof gateOf>[], adversarial: string[]): string {
  const out: string[] = [];
  out.push(
    "| scenario | strategy | hours with no account (med / p95) | sessions paused (med / p95, of N) | unserved % (med / p95) | lost at refills (account-weeks · % bought) | pool moves /day (5h · 7d · blocked · return) | cache rebuilt per return (weighted tokens) | accounts used /week | session account changes /day |"
  );
  out.push("|---|---|---|---|---|---|---|---|---|---|");
  for (const r of rs) {
    out.push(
      `| ${r.scenario} | ${r.contestant} | ${f(r.gapHours[0], 0)} / ${f(r.gapHours[1], 0)} | ${f(r.pausedSessions[0], 0)} / ${f(r.pausedSessions[1], 0)} of ${f(r.sessions, 0)} | ${f(r.unservedPct[0], 2)} / ${f(r.unservedPct[1], 2)} | ${f(r.refillLossAccountWeeks, 2)} · ${f(r.refillLossPct, 1)} % | ${f(r.poolMovesPerDay, 1)} (${MOVE_CAUSES.map((c) => f(r.moveCauses[c], 1)).join(" · ")}) | ${r.rebuildPerReturn === null ? "—" : `${f(r.rebuildPerReturn / 1e6, 2)}M`} | ${f(r.accountsPerWeek, 1)} | ${f(r.switchesPerDay, 1)} |`
    );
  }
  out.push("");
  for (const g of gates) {
    out.push(
      `- **${g.contestant}: ${g.pass ? "passes items 2, 3, 5" : "does not pass"}**${g.fails.length ? `: ${g.fails.join("; ")}` : ""}`
    );
  }
  if (adversarial.length) {
    out.push("");
    out.push("Item 1 (adversarial traces):");
    for (const line of adversarial) out.push(`- ${line}`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const t0 = performance.now();
  if (args.replay) {
    const { scenario, trace, start, days } = await replayScenario(args);
    const ms = runAll(scenario, 0, days, start, trace, args.planLatencyMs, true);
    const rs = rows(ms);
    const text = render(rs, [], []);
    process.stdout.write(`${text}\n`);
    if (args.json)
      writeFileSync(
        args.json,
        JSON.stringify({ scenario: scenario.name, rows: rs, runs: ms }, null, 2)
      );
    process.stderr.write(`[replay] ${((performance.now() - t0) / 1000).toFixed(0)} s\n`);
    return;
  }

  const scenarios = CLAUDE_POOL_SCENARIOS.filter(
    (s) => !args.scenario || s.name.toLowerCase().includes(args.scenario.toLowerCase())
  );
  const units: { scenario: Scenario; seed: number }[] = [];
  for (const scenario of scenarios)
    for (let seed = 1; seed <= args.seeds; seed++) units.push({ scenario, seed });

  const runUnit = (u: { scenario: Scenario; seed: number }): Metrics[] => {
    const trace = generateTrace(u.seed, u.scenario.profile, args.days, u.scenario.accounts(START), {
      start: START,
      ...(u.scenario.load !== undefined ? { load: u.scenario.load } : {}),
    });
    return runAll(u.scenario, u.seed, args.days, START, trace, args.planLatencyMs);
  };

  if (args.shard) {
    for (let i = args.shard.k; i < units.length; i += args.shard.n) {
      const u = units[i];
      if (!u) continue;
      const t = performance.now();
      for (const m of runUnit(u)) process.stdout.write(`${JSON.stringify(m)}\n`);
      process.stderr.write(
        `[shard ${args.shard.k}] ${u.scenario.name} seed ${u.seed}: ${((performance.now() - t) / 1000).toFixed(1)} s\n`
      );
    }
    return;
  }

  let all: Metrics[] = [];
  if (args.jobs > 1) {
    const self = new URL(import.meta.url).pathname;
    const pass = process.argv
      .slice(2)
      .filter(
        (x, i, xs) =>
          x !== "--jobs" && xs[i - 1] !== "--jobs" && x !== "--json" && xs[i - 1] !== "--json"
      );
    const children = Array.from({ length: args.jobs }, (_, k) =>
      Bun.spawn(["bun", self, ...pass, "--shard", `${k}/${args.jobs}`], {
        stdout: "pipe",
        stderr: "inherit",
      })
    );
    const outs = await Promise.all(children.map((c) => new Response(c.stdout).text()));
    const codes = await Promise.all(children.map((c) => c.exited));
    if (codes.some((c) => c !== 0)) throw new Error(`a shard failed: ${codes.join(",")}`);
    all = outs.flatMap((o) =>
      o
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Metrics)
    );
  } else {
    for (const u of units) {
      const t = performance.now();
      all.push(...runUnit(u));
      process.stderr.write(
        `[sim] ${u.scenario.name} seed ${u.seed}: ${((performance.now() - t) / 1000).toFixed(1)} s\n`
      );
    }
  }

  const rs = rows(all);
  const gates = [gateOf("expiry", rs), gateOf("priority", rs), gateOf("refill", rs)];
  process.stdout.write(
    `# Claude-pool tournament · ${args.seeds} seeds × ${args.days} d · ${((performance.now() - t0) / 1000).toFixed(0)} s\n\n${render(rs, gates, [])}\n`
  );
  if (args.json)
    writeFileSync(
      args.json,
      JSON.stringify({ seeds: args.seeds, days: args.days, rows: rs, gates, runs: all }, null, 2)
    );
}

await main();
