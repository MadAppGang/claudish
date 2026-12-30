/**
 * Shapes shared between the pure pane core (this phase) and `PaneSession` (architecture
 * §2.9): what a settled turn hands its owner, the owner's verdict, and the in-memory
 * snapshot every polling verb reads.
 */

import type { FailureReason, SlotState, SlotStep } from "./contract.js";
import type { Delivery } from "./prompt-delivery.js";
import type { BootDialog } from "./screen-classifier.js";
import type { SettledBy } from "./settle-rule.js";
import type { Phase } from "./slot-state.js";
import type { TurnView } from "./transcript-follower.js";
import type { SubagentRow } from "./view-contract.js";

/**
 * The boot dialog a session waits on, as published: its words with secrets redacted, and an
 * `id` that changes whenever those words change while it waits.
 */
export interface WaitingDialog extends BootDialog {
  id: string;
}

export interface SettledTurn {
  index: number;
  answer: string;
  /** the last content block of the turn's last assistant API response (TurnView.lastResponseEnd);
   * absent where the turn was not read from the transcript or no response was recorded */
  lastResponseEnd?: { blockType: string; text: string | null };
  /** the turn's start: its witness record's time (TurnView.acceptedAt), ISO; absent where the
   * turn was not read from the transcript. An in-band error the proxy recorded before it
   * belongs to an earlier turn */
  acceptedAt?: string | null;
  apiError: TurnView["apiError"];
  stopReason: string | null;
  captureSource: "transcript" | "screen" | "none";
  settledBy: SettledBy | "screen";
  /** the session's shape at the moment of the settle: a send converts one-shot to interactive
   * before its own evaluation, so an owner reads this, never a copy it holds */
  shape: "one-shot" | "interactive";
  /** owners map `complete === false` → prompt_not_read */
  delivery: {
    mode: Delivery["mode"];
    linesTotal: number | null;
    linesRead: number | null;
    complete: boolean | null;
    preambleBytes: number;
  };
  /** recorded answers of the turn chain's earlier turns (§7.3); [] without session hooks */
  chainAnswers: string[];
  /** the chain head's delivery: the turn the caller's prompt started; equals `delivery` without hooks */
  chainDelivery: SettledTurn["delivery"];
  /** hook-caused turns in the chain so far */
  hookTurns: number;
  /** this turn was admitted from a hook item; false without session hooks */
  hookCaused: boolean;
  /** files the turn wrote with `Write` after the task was read (TurnView.writtenFiles); with
   * session hooks, the de-duplicated union over the chain, head first; absent = none */
  writtenFiles?: string[];
}

/** `[...t.chainAnswers, t.answer]` with empty strings dropped, joined with "\n\n". */
export function chainAnswerOf(t: Pick<SettledTurn, "chainAnswers" | "answer">): string {
  return [...t.chainAnswers, t.answer].filter((a) => a !== "").join("\n\n");
}

export interface FinalVerdict {
  state: "COMPLETED" | "EMPTY" | "SHAPE_MISMATCH" | "FAILED";
  reason?: FailureReason;
  detail?: string;
}

export interface PaneSnapshot {
  paneId: string;
  phase: Phase;
  state: SlotState;
  reason: FailureReason | null;
  detail: string | null;
  activity: string | null;
  lastActivityAt: string | null;
  idleSeconds: number | null;
  turnsCompleted: number;
  /**
   * The index of the last settled turn (`turnAnswer`), where the user can type into the session: a
   * turn their prompt ran on from another counts in `turnsCompleted` and shares that one's index.
   */
  settledIndex?: number;
  /** from the transcript (main chain + subagents, once per message.id); null = no source yet */
  tokensIn: number | null;
  tokensOut: number | null;
  toolCalls: number;
  liveAnswerBytes: number;
  exitCode: number | null;
  captureSource: SettledTurn["captureSource"] | null;
  turnSource: "transcript" | "screen";
  /** caller input only (`send_input`); hook items are `pendingHookInputs` */
  pendingInputs: number;
  /** queued hook injections (additive, §4.7 rule 11) */
  pendingHookInputs: number;
  connected: boolean;
  startedAt: string;
  endedAt: string | null;
  transcriptPath: string;
  panePid: number | null;
  screenTail: string;
  anomalies: string[];
  /** the child's Claude Code version, read from its boot banner (R3-M4); null until seen */
  claudeCodeVersion: string | null;
  /** the session's shape now: a send to a one-shot session converts it to interactive */
  shape: "one-shot" | "interactive";
  /**
   * R3-M4, LIVE: the turn is `finishing` with a static screen and no Stop-hook UI for 3
   * secondary windows. False again as soon as activity leaves `finishing`; the anomaly of
   * the same name stays in `anomalies` as history.
   */
  turnEndRecordMissing: boolean;
  /**
   * LIVE: the unsettled turn's background agents pending by claudish's counters differ from
   * Claude Code's `pendingBackgroundAgentCount` at its end record. False once they agree or
   * the turn settles; the `agent_count_mismatch` anomaly stays in `anomalies` as history.
   */
  agentCountMismatch: boolean;
  /** SlotRow.recent: the current turn's last steps; null before its first step */
  recent: SlotStep[] | null;
  /** SlotRow.agent: the transcript's `agent-setting`; absent or null = none written */
  agent?: string | null;
  /** the read-only view socket, verified on the live connection; absent or null = none to publish */
  viewSockPath?: string | null;
  /** caller prompts admitted or queued; hook-injected turns are not counted */
  promptsSent?: number;
  /** the child's subagents, newest kept; absent = none known */
  subagents?: SubagentRow[];
  /** moves whenever `subagents` changes, so a reader can compare one number */
  subagentsVersion?: number;
  /** DIALOG: the boot dialog the session waits on; null in every other phase (absent = null) */
  dialog?: WaitingDialog | null;
  /** the safe-list boot dialogs claudish answered with their default, oldest first (absent = none) */
  dialogsDriven?: Array<{ name: string; header: string; chosen: string }>;
  /** prompts the user typed in the session's own pane; absent when no pane was asked for */
  humanInputs?: number;
  /** what happens to a key typed in that pane now: `held` while claudish types a prompt,
   * `dropped` after a dialog opened over held ones; null: it goes in, or is refused */
  paneKeys?: "held" | "dropped" | null;
}
