/**
 * The pure candidate ↔ request mappings (architecture §1.2, R18) that
 * `pool.ts`, `simulate` and `sim/` all call, so the simulator can never drift
 * from production through a local copy of the mapping (§5 case 40).
 *
 * - `candidatesToChooseRequest`: the pool's eligible `AccountCandidate`s →
 *   `ChooseRequest` (`overThreshold` from the real `isOverThreshold`, each
 *   snapshot through `readingsFromSnapshot`).
 * - `viewsToCandidates`: account views → `AccountCandidate`s, so the `sticky`
 *   strategy runs the REAL `selectAccount` over the simulated world.
 * - `threadKeyOf`: the in-memory stickiness key of one harness thread (§2.2).
 */

import {
  type AccountCandidate,
  type SelectOptions,
  isOverThreshold,
  thresholdFor,
} from "../policy.js";
import type { AccountProvider, UsageWindow } from "../types.js";
/** A window this close to empty is empty (float residue of a window drained exactly). */
const EMPTY_EPS = 1e-9;
import { DEFAULT_ALLOWANCE_CONFIG } from "./constants.js";
import { fnvHex } from "./prng.js";
import { readingsFromSnapshot } from "./readings.js";
import type {
  AccountId,
  AccountView,
  AllowanceConfig,
  ChooseRequest,
  DecisionInput,
  EligibleAccount,
  Ms,
  SessionKey,
  SwitchThresholds,
  ThreadKey,
} from "./types.js";

/** What the shell knows about the thread a request belongs to (§2.2). */
export interface ThreadHint {
  session: SessionKey | null;
  thread: ThreadKey | null;
  threadAccount: AccountId | null;
  lastSwitchAt: Ms | null;
  contextTokens: number | null;
}

/** The text of a `system` field or a message's `content`: every text block, in order. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && typeof block === "object") {
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
  }
  return parts.join("\n");
}

/**
 * `sessionId:fnv1a32(system + "\0" + the WHOLE first user message)`, 8 hex
 * digits (§2.2). The whole text, never a prefix: Claude Code opens the first
 * user message of the main thread and of every subagent with the same
 * `<system-reminder>` block, which is far longer than any fixed prefix, so a
 * prefix hash gives every thread of a session one key. Null without a session
 * id. Two threads with a byte-identical system prompt AND first user message
 * still share a key; they then share only a stickiness preference, because the
 * switch is priced from each request's own `contextTokens`.
 */
export function threadKeyOf(
  sessionId: string | null,
  request: { system?: unknown; messages?: unknown }
): ThreadKey | null {
  if (!sessionId) return null;
  const messages = Array.isArray(request.messages) ? request.messages : [];
  const first = messages.find(
    (m): m is { role: "user"; content?: unknown } =>
      m !== null && typeof m === "object" && (m as { role?: unknown }).role === "user"
  );
  const text = `${textOf(request.system)}\u0000${textOf(first?.content)}`;
  return `${sessionId}:${fnvHex(text)}`;
}

/** The ranker's input: the candidates `selectAccount` found eligible, mapped once. */
export function candidatesToChooseRequest(
  eligible: readonly AccountCandidate[],
  opts: SelectOptions,
  hint: ThreadHint,
  quantumCodex: number = DEFAULT_ALLOWANCE_CONFIG.QUANTUM_CODEX
): ChooseRequest {
  return {
    now: opts.now,
    session: hint.session,
    thread: hint.thread,
    threadAccount: hint.threadAccount,
    lastSwitchAt: hint.lastSwitchAt,
    poolActive: eligible.find((c) => c.isActive)?.ref.id ?? null,
    eligible: eligible.map((c) => ({
      id: c.ref.id,
      order: c.order,
      usageFailed: c.usageFailed,
      overThreshold: isOverThreshold(c, opts.now, opts),
      snapshot: readingsFromSnapshot(c.ref.provider, c.usage, quantumCodex),
      snapshotAt: c.usage?.observedAt ?? null,
    })),
    contextTokens: hint.contextTokens,
  };
}

/** The claudish provider whose `AccountRef`s a simulated candidate carries. */
export function accountProviderOf(cfg: Pick<AllowanceConfig, "provider">): AccountProvider {
  return cfg.provider === "anthropic" ? "native-anthropic" : "openai-codex";
}

/**
 * Views → candidates for the real `selectAccount`. A window's used fraction is
 * `1 − remaining`; an unread window says nothing. An account with a window
 * empty or refused is marked exhausted until its latest such reset, and one
 * with a quota rejection still ahead (`exhaustedUntil`) until then, as the
 * proxy blocks it. A window under one reading quantum is not blocked: the
 * switch-at decides. `isActive` is a0: for the Claude pool the pool's active
 * account, for Codex the thread's account, else the pool's.
 * Each account's own `maxUsageByWindow` is carried, so `thresholdFor` reads it
 * first. A view marked not eligible is a disabled candidate unless it is a0:
 * selection never moves to it, and the account in use keeps serving.
 */
export function viewsToCandidates(
  views: readonly AccountView[],
  input: Pick<DecisionInput, "now" | "thread" | "poolActive" | "eligible">,
  provider: AccountProvider
): AccountCandidate[] {
  // The proxy is sticky on the pool's active account (`state.json`), never a thread's; the
  // Claude pool follows that. Codex keeps the thread's account first.
  const a0 =
    provider === "native-anthropic"
      ? (input.poolActive ?? input.thread.account)
      : (input.thread.account ?? input.poolActive);
  return views.map((view) => {
    const windows: UsageWindow[] = [];
    for (const w of view.windows) {
      if (w.remaining === null) continue;
      windows.push({
        slot: w.slot,
        displayId: w.key,
        ...(w.lengthMinutes !== null ? { lengthMinutes: w.lengthMinutes } : {}),
        // Rounded back to the reading: 1 − 0.01 is 0.98999… in floating point, under a 99 % switch-at.
        usedFraction: Math.round(Math.max(0, Math.min(1, 1 - w.remaining)) * 1e9) / 1e9,
        ...(w.resetAt !== null ? { resetAt: w.resetAt } : {}),
        ...(w.rejected ? { rejected: true } : {}),
      });
    }
    const eligible: EligibleAccount | undefined = input.eligible.find((e) => e.id === view.account);
    // Blocked as the proxy blocks it: a quota rejection's `exhaustedUntil` still ahead, or a window
    // empty or refused. A window under one reading quantum still serves; the switch-at decides when
    // to move on (`thresholdFor`), as for the proxy.
    let exhaustedUntil: number | undefined =
      view.exhaustedUntil !== undefined && view.exhaustedUntil > input.now
        ? view.exhaustedUntil
        : undefined;
    // A window whose reset has passed is refilled, whatever its last reading said.
    const empty = view.windows.filter(
      (w) =>
        (w.resetAt === null || w.resetAt > input.now) &&
        (w.rejected || (w.remaining !== null && w.remaining <= EMPTY_EPS))
    );
    if (empty.length > 0) {
      const resets = empty.map((w) => w.resetAt ?? Number.POSITIVE_INFINITY);
      exhaustedUntil = Math.max(exhaustedUntil ?? 0, input.now + 1, ...resets);
    }
    const isActive = a0 !== null && view.account === a0;
    return {
      ref: { provider, id: view.account, label: view.account },
      order: view.order,
      enabled: view.eligible !== false || isActive,
      usage: windows.length > 0 ? { windows, observedAt: view.observedAt ?? input.now } : null,
      usageFailed: eligible?.usageFailed ?? false,
      isActive,
      ...(exhaustedUntil !== undefined ? { exhaustedUntil } : {}),
      ...(view.maxUsageByWindow ? { maxUsageByWindow: view.maxUsageByWindow } : {}),
    };
  });
}

/**
 * A simulated eligible entry for a view: no fresh snapshot, `overThreshold`
 * per window at `thresholdFor` (the view's own value, then the pool's), or at
 * one fixed fraction when `thresholds` is a number.
 */
export function eligibleOfView(
  view: AccountView,
  thresholds: SwitchThresholds | number
): EligibleAccount {
  const at = (slot: string): number =>
    typeof thresholds === "number"
      ? thresholds
      : thresholdFor(slot, thresholds, view.maxUsageByWindow);
  return {
    id: view.account,
    order: view.order,
    usageFailed: false,
    overThreshold: view.windows.some((w) => w.remaining !== null && 1 - w.remaining >= at(w.slot)),
    snapshot: null,
    snapshotAt: null,
  };
}

/**
 * The switch-at in force for one window of `view`, as the real rule reads it
 * (`thresholdFor`: the account's own maximum, then the pool's per-window value,
 * then its one value, then the default). The simulator stops an account here.
 */
export function switchAtOf(view: AccountView, slot: string, thresholds: SwitchThresholds): number {
  return thresholdFor(slot, selectThresholds(thresholds), view.maxUsageByWindow);
}

/** The `SelectOptions` thresholds of a config: only the values it sets. */
export function selectThresholds(
  thresholds: SwitchThresholds
): Pick<SelectOptions, "switchAt" | "switchAtByWindow"> {
  return {
    ...(thresholds.switchAt !== undefined ? { switchAt: thresholds.switchAt } : {}),
    ...(thresholds.switchAtByWindow ? { switchAtByWindow: thresholds.switchAtByWindow } : {}),
  };
}
