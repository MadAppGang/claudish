/**
 * One contract `SlotRow` from a pane snapshot and its accounting (architecture §2.12,
 * §8 B). Pure; the polling verbs call it on memory only.
 */

import type { Accounting } from "./accounting.js";
import {
  type SlotDialog,
  type SlotRow,
  type ViewHolder,
  type VisiblePane,
  isTerminalState,
  shownReason,
} from "./contract.js";
import { reasonDetail } from "./reason-detail.js";
import type { PaneSnapshot, WaitingDialog } from "./types.js";

export function toSlotRow(
  id: {
    slot: string;
    model: string;
    spawnModel: string | null;
    /** SlotRow.agent_requested; absent = none */
    agentRequested?: string | null;
    /** SlotRow.task_type; absent = none */
    taskType?: string | null;
  },
  snap: PaneSnapshot,
  acct: Accounting,
  now: number = Date.now(),
  /** the slot's upstream-error records (`upstreamRecordsFor`); [] = none read */
  upstreamRecords: readonly string[] = [],
  /** SlotRow.view: who holds this slot's active view; null = nobody */
  view: ViewHolder | null = null,
  /** SlotRow.visible; absent when the caller asked for no terminal pane */
  visible?: VisiblePane
): SlotRow {
  const terminal = isTerminalState(snap.state);
  let idle: number | null = null;
  if (!terminal && snap.lastActivityAt) {
    const t = Date.parse(snap.lastActivityAt);
    if (Number.isFinite(t)) idle = Math.max(0, Math.floor((now - t) / 1000));
  }
  return {
    slot: id.slot,
    model: id.model,
    provider: acct.provider,
    state: snap.state,
    reason: terminal ? shownReason(snap.state, snap.reason) : null,
    reason_detail: reasonDetail(
      { state: snap.state, reason: snap.reason, detail: snap.detail },
      upstreamRecords
    ),
    tokens_in: acct.tokensIn,
    tokens_out: acct.tokensOut,
    cost_usd: acct.costUsd,
    tool_calls: acct.toolCalls,
    turns_completed: snap.turnsCompleted,
    last_activity_at: snap.lastActivityAt,
    idle_seconds: idle,
    // R3-M4: the row says so too (§8: an unknown activity value reads as busy)
    activity: terminal
      ? null
      : snap.turnEndRecordMissing && snap.activity
        ? `${snap.activity}: turn_end_record_missing`
        : snap.agentCountMismatch && snap.activity
          ? `${snap.activity}: agent_count_mismatch`
          : snap.activity,
    pane: snap.paneId || null,
    recent: snap.recent,
    agent_requested: id.agentRequested ?? null,
    agent: snap.agent ?? null,
    task_type: id.taskType ?? null,
    view,
    ...dialogFieldsOf(snap),
    ...(visible ? { visible } : {}),
    ...(snap.humanInputs !== undefined ? { human_inputs: snap.humanInputs } : {}),
  };
}

/**
 * SlotRow.dialog and SlotRow.dialogs_driven, each only when it says something: the dialog while
 * the slot waits on one, the driven list once claudish answered a safe-list dialog.
 */
export function dialogFieldsOf(
  snap: Pick<PaneSnapshot, "dialog" | "dialogsDriven">
): Pick<SlotRow, "dialog" | "dialogs_driven"> {
  const d = snap.dialog;
  const driven = snap.dialogsDriven ?? [];
  return {
    ...(d ? { dialog: slotDialogOf(d) } : {}),
    ...(driven.length > 0 ? { dialogs_driven: driven.map((x) => ({ ...x })) } : {}),
  };
}

/** A waiting boot dialog in its contract shape (`SlotDialog`). */
export function slotDialogOf(d: WaitingDialog): SlotDialog {
  return {
    id: d.id,
    header: d.header,
    text: d.text,
    options: [...d.options],
    default: d.defaultIndex,
  };
}
