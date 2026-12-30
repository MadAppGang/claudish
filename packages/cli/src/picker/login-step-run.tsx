/** @jsxImportSource @opentui/react */
/**
 * Mounts the guided login's screens, reached only through a dynamic import from
 * `accounts-cli/run.ts`. Each runs as the selector does (`runScreen`), but
 * `fresh`: a key typed before the screen is up answers nothing.
 */

import type { LoginSteps } from "../accounts-cli/login-renewal.js";
import { LoginDoneScreen, LoginStepScreen } from "./LoginStepScreen.js";
import { runScreen } from "./account-picker-run.js";

/** No answer opens another screen at once: a login or a switch runs first. */
const opensNothing = () => false;

export function loginSteps(): LoginSteps {
  return {
    ask: (step) =>
      runScreen<"login" | "skip" | "stop">(
        (onAnswer) => <LoginStepScreen step={step} onAnswer={onAnswer} />,
        opensNothing,
        { fresh: true }
      ),
    finished: (lines) =>
      runScreen<void>(
        (onDone) => <LoginDoneScreen lines={lines} onClose={() => onDone()} />,
        opensNothing,
        { fresh: true }
      ),
  };
}
