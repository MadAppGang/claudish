/**
 * `allowance_status` with `render`: the allowance row or the forecast panel as styled lines, drawn
 * by claudish from its own report, so the Claude Code mod decodes no report and computes no
 * layout. The answer carries the report's header, no report section, and `rendered`: the lines in
 * the compact wire form (`allowance-panel/wire.ts`).
 *
 * Claude Code replaces an MCP result over its size cap with a "saved to file" stub, so the answer
 * is kept at most RENDER_ANSWER_MAX_BYTES: a panel over it is answered without its relay strip,
 * and then at COMPACT_COLUMNS without it. Never a stub.
 */

import { ALLOWANCE_DARK, ALLOWANCE_LIGHT } from "../allowance-panel/colors.js";
import { COMPACT_COLUMNS, forecastLines } from "../allowance-panel/forecast.js";
import type { PaneLine } from "../allowance-panel/lines.js";
import { allowanceRow } from "../allowance-panel/row.js";
import type { ViewOfReportOptions } from "../allowance-panel/view-of-report.js";
import type { AllowanceView } from "../allowance-panel/view.js";
import { type RenderedLines, encodeLines } from "../allowance-panel/wire.js";
import type { AllowanceReport } from "../auth/accounts/allowance-report-schema.js";
import { readSwitchFacts } from "../auth/accounts/switch-rule.js";
import type { AccountProvider } from "../auth/accounts/types.js";
import { ContractErrorException } from "../pane/contract.js";
import { nativeRouteFor } from "../providers/native-route.js";

/** The largest `allowance_status` answer with `render`, in bytes of its serialized text. */
export const RENDER_ANSWER_MAX_BYTES = 24_000;

/** The `render` argument's column range. */
export const RENDER_COLUMNS_MIN = 20;
export const RENDER_COLUMNS_MAX = 400;

const PARTS = ["row", "panel"] as const;
const APPEARANCES = ["light", "dark"] as const;

export type RenderArg = {
  part: (typeof PARTS)[number];
  columns: number;
  appearance: (typeof APPEARANCES)[number];
  /** the session's model spec as the mod reads it (`CLAUDISH_ACTIVE_MODEL_NAME`), for the pool choice */
  session?: string;
};

export type Rendered = {
  part: RenderArg["part"];
  /** the columns the lines were drawn at: the asked columns, or COMPACT_COLUMNS after the size fallback */
  columns: number;
  renderedAt: string;
} & RenderedLines;

/** The reason when a session spends no account pool. */
export const NO_POOL_SESSION_REASON = "this session does not spend an account pool";

const invalid = (message: string) => new ContractErrorException("invalid_args", message);

/**
 * `allowance_status`'s `render`: absent → undefined; else the checked argument. An unknown `part`
 * or `appearance`, `columns` that is not an integer from 20 to 400, or a `session` that is not a
 * string is `invalid_args`.
 */
export function renderArg(value: unknown): RenderArg | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw invalid("'render' must be an object {part, columns, appearance, session?}");
  const v = value as Record<string, unknown>;
  if (!(PARTS as readonly unknown[]).includes(v.part))
    throw invalid(`'render.part' must be one of ${PARTS.join(", ")}`);
  if (
    typeof v.columns !== "number" ||
    !Number.isInteger(v.columns) ||
    v.columns < RENDER_COLUMNS_MIN ||
    v.columns > RENDER_COLUMNS_MAX
  )
    throw invalid(
      `'render.columns' must be an integer from ${RENDER_COLUMNS_MIN} to ${RENDER_COLUMNS_MAX}`
    );
  if (!(APPEARANCES as readonly unknown[]).includes(v.appearance))
    throw invalid(`'render.appearance' must be one of ${APPEARANCES.join(", ")}`);
  if (v.session !== undefined && typeof v.session !== "string")
    throw invalid("'render.session' must be a string");
  return {
    part: v.part as RenderArg["part"],
    columns: v.columns,
    appearance: v.appearance as RenderArg["appearance"],
    ...(typeof v.session === "string" ? { session: v.session } : {}),
  };
}

/** The Codex pool's provider shortcuts. */
const CODEX_SHORTCUTS = ["cx@", "codex@"];

/**
 * The account pool a session spends, from its model spec: `cx@…`/`codex@…` the Codex pool; none,
 * or a Claude model spec (a bare Claude name, `claude@…`), the Claude pool; anything else none.
 */
export function poolForSession(session: string | undefined): AccountProvider | null {
  const spec = (session ?? "").trim();
  if (spec === "") return "native-anthropic";
  const lower = spec.toLowerCase();
  if (CODEX_SHORTCUTS.some((s) => lower.startsWith(s))) return "openai-codex";
  return nativeRouteFor(spec) !== null ? "native-anthropic" : null;
}

/** The vendor the panel's sentences name. */
export function vendorOf(provider: AccountProvider): AllowanceView["vendor"] {
  return provider === "openai-codex" ? "Codex" : "Claude";
}

function linesOf(
  view: AllowanceView,
  render: RenderArg,
  now: number,
  columns: number,
  relay: boolean
): PaneLine[] {
  const c = render.appearance === "light" ? ALLOWANCE_LIGHT : ALLOWANCE_DARK;
  if (render.part === "panel") return forecastLines({ view, now, columns, c, relay });
  const row = allowanceRow(view, now, columns, c);
  return row === null ? [] : [row.segments];
}

/**
 * The answer with `rendered`, kept under RENDER_ANSWER_MAX_BYTES: `base` (the contract meta and
 * the report's header) and the lines drawn at `now`. A panel over the cap is drawn without its
 * relay strip, and then at COMPACT_COLUMNS without it; that last answer is sent whatever its size.
 */
export function renderedAnswer<T extends object>(
  base: T,
  view: AllowanceView,
  render: RenderArg,
  now: number
): T & { rendered: Rendered } {
  const renderedAt = new Date(now).toISOString();
  const attempts: { columns: number; relay: boolean }[] =
    render.part === "panel"
      ? [
          { columns: render.columns, relay: true },
          { columns: render.columns, relay: false },
          { columns: Math.min(render.columns, COMPACT_COLUMNS), relay: false },
        ]
      : [{ columns: render.columns, relay: true }];
  let answer: (T & { rendered: Rendered }) | undefined;
  for (const { columns, relay } of attempts) {
    const lines = encodeLines(linesOf(view, render, now, columns, relay));
    answer = { ...base, rendered: { part: render.part, columns, renderedAt, ...lines } };
    if (Buffer.byteLength(JSON.stringify(answer), "utf8") <= RENDER_ANSWER_MAX_BYTES) break;
  }
  return answer!;
}

/**
 * The switching rule's next account and the switch-at values for the panel, as
 * `viewOfReport` options: `readSwitchFacts`, which needs no Keychain grant. The
 * pool's values in force, and each account's own values only, so the panel
 * draws a value that follows all accounts dim. A read that fails gives none,
 * and the panel draws without them.
 */
export async function switchViewOptions(
  provider: AccountProvider,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): Promise<Pick<ViewOfReportOptions, "nextAccountId" | "switchAt">> {
  try {
    const facts = await readSwitchFacts(provider, now, env);
    const accounts: Record<string, Record<string, number>> = {};
    for (const [id, values] of Object.entries(facts.switchAt.own)) accounts[id] = { ...values };
    return {
      nextAccountId: facts.nextAccountId,
      switchAt: { pool: facts.switchAt.pool, accounts },
    };
  } catch {
    return {};
  }
}

/** The report's header: the report without any of its sections. */
export function reportHeader(
  report: AllowanceReport,
  sections: readonly string[]
): Partial<AllowanceReport> {
  const dropped = new Set(sections);
  return Object.fromEntries(
    Object.entries(report).filter(([key]) => !dropped.has(key))
  ) as Partial<AllowanceReport>;
}
