/**
 * One claudish process that needs an Antigravity access token, run as a script by
 * `antigravity-client-version-store.test.ts`. It prints, as JSON, the client version it
 * presents.
 *
 * The token store is in memory and its token is fresh, so neither the Keychain nor a
 * refresh is reached. Reading `agy --version` stays the real one, against the `agy` that
 * the environment's PATH names.
 */
import {
  defaultAntigravityTokenDeps,
  getValidAntigravityAccessToken,
} from "./antigravity-token.js";
import { buildAntigravityUserAgent, resolveAntigravityClientVersion } from "./antigravity-user.js";

const HOUR_MS = 3_600_000;

const record = {
  token: {
    access_token: "offline-access",
    token_type: "Bearer",
    refresh_token: "offline-refresh",
    expiry: new Date(Date.now() + HOUR_MS).toISOString(),
  },
};
const store = `go-keyring-base64:${Buffer.from(JSON.stringify(record)).toString("base64")}`;

await getValidAntigravityAccessToken({
  ...defaultAntigravityTokenDeps(),
  readStore: () => store,
  runAgyRefresh: () => {
    throw new Error("A fresh token must not be refreshed");
  },
});

console.log(
  JSON.stringify({
    ...resolveAntigravityClientVersion(),
    userAgent: buildAntigravityUserAgent(),
  })
);
