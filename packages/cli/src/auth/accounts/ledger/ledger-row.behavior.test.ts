import { expect, test } from "bun:test";
import { parseLedgerRow, toEvent } from "./ledger-row.js";

const at = Date.UTC(2026, 10, 30, 12);
const provider = "native-anthropic";
const accountId = "account00001";
type LedgerRow = NonNullable<ReturnType<typeof parseLedgerRow>>;

const login = {
  v: 1,
  kind: "item-login",
  at,
  provider,
  item: "aabbccdd",
  accountId,
  cause: "switch",
} satisfies LedgerRow;
const usage = {
  v: 1,
  kind: "harness-usage",
  at,
  provider,
  id: "h:req_OnlyNumbers1",
  item: login.item,
  accountId,
  session: null,
  model: "claude-sonnet-4-6",
  tokens: { input: 17, cacheRead: 700, cacheWrite: 80, output: 19 },
} satisfies LedgerRow;
const parse = (data: object) => parseLedgerRow(JSON.stringify(data));

test("R11 R16: harness usage becomes a response event without adding an observed allowance window", () => {
  const row = parse(usage);
  expect(row).toEqual(usage);
  if (!row) throw new Error("Expected a harness usage row");
  expect(toEvent(row)).toMatchObject({
    kind: "response",
    outcome: "ok",
    windows: null,
    finalInput: 797,
  });
});

test("R11: a login observation is not spend, and a usage snapshot remains a snapshot event", () => {
  const observation = parse(login);
  expect(observation).toEqual(login);
  if (!observation) throw new Error("Expected a login observation");
  expect(toEvent(observation)).toBeNull();

  const snapshot = {
    v: 1,
    kind: "snapshot",
    at,
    provider,
    accountId,
    windows: [{ key: "5h", usedFraction: 0.74, resetAt: at + 60_000 }],
  } satisfies LedgerRow;
  const row = parse(snapshot);
  expect(row).toEqual(snapshot);
  if (!row) throw new Error("Expected a snapshot row");
  expect(toEvent(row)).toMatchObject({ kind: "snapshot" });
});

test("R12 R16: text, malformed identifiers, invalid counts, and unknown kinds do not enter the ledger", () => {
  expect(parseLedgerRow("{")).toBeNull();
  for (const invalid of [
    { ...usage, kind: "conversation" },
    { ...usage, id: "h:req_not/a/request" },
    { ...usage, item: "/local/file" },
    { ...usage, accountId: "paragraph with spaces" },
    { ...usage, model: "some dialogue from the transcript" },
    { ...usage, body: "private conversation" },
    { ...usage, tokens: { ...usage.tokens, text: "private conversation" } },
    { ...usage, tokens: { ...usage.tokens, input: -1 } },
    { ...usage, tokens: { ...usage.tokens, cacheRead: 0.5 } },
    { ...usage, tokens: { ...usage.tokens, output: null } },
    { ...login, cause: "unclassified observation" },
  ])
    expect(parse(invalid)).toBeNull();
});
