/**
 * One writer process for the usage store's concurrency test: appends `count`
 * response rows of `input` tokens each to the raw segment of `day`, syncing the
 * store after every row. Run with a scratch HOME and CLAUDISH_ACCOUNTS_DIR.
 */
import { appendFileSync } from "node:fs";
import { usageRawPath } from "../paths.js";
import { usageStore } from "./usage-store.js";

const [day, count, input, tag] = process.argv.slice(2);
const at = Date.parse(`${day}T10:00:00.000Z`);
for (let i = 0; i < Number(count); i++) {
  const row = {
    v: 1,
    kind: "response",
    at,
    id: `${tag}-${i}:1:native-anthropic`,
    provider: "native-anthropic",
    accountId: "aaaaaaaaaaaa",
    label: null,
    planClass: null,
    session: null,
    model: "test-model",
    reason: null,
    outcome: "ok",
    inTok: Number(input),
    cacheReadTok: 0,
    cacheWriteTok: 0,
    outTok: 0,
    finalInTok: 0,
    windows: null,
  };
  appendFileSync(usageRawPath(day as string), `${JSON.stringify(row)}\n`);
  if (usageStore(process.env, { now: at }) === null) process.exit(3);
}
process.exit(0);
