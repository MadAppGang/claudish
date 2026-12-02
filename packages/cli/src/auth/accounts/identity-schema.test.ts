/**
 * Every field of an account's identity survives the account list's schema.
 * `z.object` drops a key it does not list, with no error, so a field added to
 * `AccountIdentity` but not to `AccountIdentitySchema` is saved to the file and
 * then missing from every row read back: `usage claude` showed no organization
 * and no plan for rows whose file held both. The table is typed against
 * `AccountIdentity`, so a new field breaks compilation until it is listed here.
 */

import { expect, test } from "bun:test";
import { SubscriptionAccountSchema } from "../../config-schema.js";
import type { AccountIdentity } from "./types.js";

const EVERY_FIELD = {
  accountUuid: "11111111-2222-4333-8444-555555555555",
  organizationUuid: "aaaaaaaa-0000-4000-8000-000000000001",
  orgName: "Passflow",
  chatgptAccountId: "acct-1",
  email: "jack@example.invalid",
  plan: "claude_max",
  rateLimitTier: "default_claude_max_20x",
  planName: "Ultra",
} satisfies Required<AccountIdentity>;

test("a row's identity keeps every AccountIdentity field when the list is read", () => {
  const row = SubscriptionAccountSchema.parse({
    id: "aaaaaaaaaaaa",
    label: "jack",
    identity: EVERY_FIELD,
    store: "file",
    addedAt: "2026-12-01T00:00:00.000Z",
  });
  expect(row.identity).toEqual(EVERY_FIELD);
});
