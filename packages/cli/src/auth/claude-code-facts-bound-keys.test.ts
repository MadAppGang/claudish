/**
 * The item's account-bound keys: the keys a Claude Code sign-out removes with
 * the login. A version passes when every key it removes is one claudish strips
 * at a switch; a key claudish does not know refuses the switch.
 */
import { describe, expect, test } from "bun:test";
import { accountBoundKeyMismatches } from "./claude-code-facts-check.js";

const removal = (keys: string[]) =>
  `function g1r(e){let o={...e};return delete o.claudeAiOauth${keys
    .map((k) => `,delete o.${k}`)
    .join("")},o}`;

const V335 = [
  "organizationUuid",
  "trustedDeviceToken",
  "trustedDeviceEnrolledAfterRefusalAtMs",
  "enterpriseGateway",
  "designOauth",
  "chatHistoryOauth",
  "cloudSessionsOauth",
  "cloudSessionsSignInEnded",
  "hybridOauth",
  "hybridGatewayAuth",
  "hybridGatewayIdp",
];
// 2.1.336 adds trustedDeviceByAccount and removedHybridSignIn.
const V336 = [
  ...V335.slice(0, 3),
  "trustedDeviceByAccount",
  ...V335.slice(3, 9),
  "removedHybridSignIn",
  ...V335.slice(9),
];

describe("account-bound keys", () => {
  test("2.1.335's list passes", () => {
    expect(accountBoundKeyMismatches(removal(V335))).toEqual([]);
  });
  test("2.1.336's list passes", () => {
    expect(accountBoundKeyMismatches(removal(V336))).toEqual([]);
  });
  test("a key claudish does not strip refuses", () => {
    const found = accountBoundKeyMismatches(removal([...V336, "somethingNew"]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ group: "item", name: "account-bound keys" });
  });
  test("no removal function, or two, refuses", () => {
    expect(accountBoundKeyMismatches("nothing here")).toHaveLength(1);
    expect(accountBoundKeyMismatches(removal(V335) + removal(V336))).toHaveLength(1);
  });
});
