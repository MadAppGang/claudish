/**
 * The selector gate over its full input grid: it opens only with a terminal on
 * both sides and no account named, and refuses exactly where it does not open.
 */

import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { expect, test } = await import("bun:test");
const { openAccountSelector, refuseWithoutAccount } = await import("./selector-gate.js");

for (const stdinTTY of [true, false]) {
  for (const stdoutTTY of [true, false]) {
    for (const accountGiven of [true, false]) {
      const input = { stdinTTY, stdoutTTY, accountGiven };
      test(`stdin ${stdinTTY} stdout ${stdoutTTY} account ${accountGiven}`, () => {
        const open = openAccountSelector(input);
        const refuse = refuseWithoutAccount(input);
        expect(open).toBe(stdinTTY && stdoutTTY && !accountGiven);
        // A named account neither opens nor refuses; otherwise exactly one holds.
        if (accountGiven) expect([open, refuse]).toEqual([false, false]);
        else expect(open).toBe(!refuse);
      });
    }
  }
}
