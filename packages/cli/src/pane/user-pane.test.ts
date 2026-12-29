/**
 * What the gate and Claude Code's session record together say is over the input box: a panel the user
 * opened, or something that is not theirs to have opened.
 */

import { expect, test } from "bun:test";
import { type GateInput, dialogKindOf } from "./input-gate.js";
import type { RegistryRecord } from "./session-registry.js";
import { boxActivity, boxHolder, onlyBoxInUse, paneHold } from "./user-pane.js";

const at = Date.now();

function seen(reason: string, waitingFor: string | null) {
  const gate = {
    ready: false,
    reason,
    detail: waitingFor && `Claude's session registry says waiting (${waitingFor})`,
    dialog: dialogKindOf(reason),
    receivedAt: at,
  } as unknown as GateInput;
  const record: RegistryRecord = {
    pid: 1,
    sessionId: "s",
    status: waitingFor ? "waiting" : "busy",
    statusUpdatedAt: at,
    waitingFor,
    version: "2.1.358",
  };
  return { gate, record, lastKeyAt: 0, keysPending: false };
}

const verdictOf = (reason: string, waitingFor: string | null) => {
  const u = seen(reason, waitingFor);
  return [
    onlyBoxInUse(u),
    boxHolder(u),
    boxActivity(u),
    paneHold({ ...u, interrupted: false, queueOpen: false }),
  ];
};

const PANEL = [true, "user", "panel open in the pane", "box"];
const NOT_HIS = [false, "unknown", null, "unsure"];

test.each([
  ["/config, /model, /help and the list of /resume", "dialog:question", "dialog open", PANEL],
  ["a picker magmux knows", "dialog:select", "dialog open", PANEL],
  ["no box and no word from the record", "no_input_box", null, PANEL],
  ["a question", "dialog:question", "input needed", NOT_HIS],
  ["a panel closed a moment ago", "dialog:question", null, NOT_HIS],
  ["a permission dialog", "dialog:permission", "permission prompt", NOT_HIS],
  ["a plan to approve", "dialog:plan", "dialog open", NOT_HIS],
  ["a boot dialog", "dialog:trust", "dialog open", NOT_HIS],
])("%s", (_what, reason, waitingFor, want) => {
  expect(verdictOf(reason, waitingFor)).toEqual(want);
});
