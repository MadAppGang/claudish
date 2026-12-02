/**
 * The facts check's `account` group: what claudish relies on when it writes
 * `oauthAccount` into Claude Code's config file at a switch. Which file Claude
 * Code reads, the lock its config writer takes, the fields of the block, when
 * Claude Code reads the profile again, the guard on its own profile write, and
 * where `claude auth status` takes the account from. The excerpts are Claude
 * Code 2.1.333's text, read as data.
 */

import { describe, expect, test } from "bun:test";
import { checkClaudeCodeFacts } from "./claude-code-facts-check.js";

const EXCERPTS: Record<string, string> = {
  suffix:
    'function SD(){if(process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL)return"-custom-oauth";switch(a()){case"local":return"-local-oauth";case"staging":return"-staging-oauth";case"prod":return""}}',
  file: "function Rln(){let o=`.claude${SD()}.json`;return i(process.env.CLAUDE_CONFIG_DIR||EE(),o)}",
  legacy:
    'function _e(){return{legacyPath:he(ot(),".config.json"),configPath:he(process.env.CLAUDE_CONFIG_DIR||Ke(),`.claude${SD()}.json`)}}function je({legacyPath:e,configPath:r}){let n="";try{n=pe(e,"utf8")}catch(i){let s=b(i);if(s!=="ENOENT"&&s!=="ENOTDIR"&&s!=="EISDIR"&&s!=="ELOOP")throw i}if(n==="")n=pe(r,"utf8");return n}',
  lock: 'async function ho(e,n,r,g){let h=we();let y=jS(),k=Dr(y),R=re(),O,N=!1;try{await R.mkdir(k);let L=`${y}.lock`,K=Date.now(),U=0;for(let oe=0;!r?.isSecondPass;)try{O=await nc(y,{lockfilePath:L,realpath:r?.lockOnlyCaller===void 0,inOneTurn:Hbd()&&oMn(SC),onCompromised:(Se)=>{N=!0,h.holdsConfigLock=!1,r?.onCompromised?.(),t(`Config lock compromised: ${Se}`,{level:"error"})}});break}catch{}}finally{}}',
  fields:
    "function M5o({accountUuid:e,emailAddress:n,organizationUuid:r,displayName:g,fullName:h,hasExtraUsageEnabled:y,billingType:k,accountCreatedAt:R,subscriptionCreatedAt:O,ccOnboardingFlags:N,claudeCodeTrialEndsAt:L,claudeCodeTrialDurationDays:K,seatTier:U,singleSeatTeam:z,planDisplayName:Y,profileFetchedAt:X},Q,{isSameAccountSignIn:ee=!1}={}){let de={accountUuid:e,emailAddress:n,organizationUuid:r,hasExtraUsageEnabled:y,billingType:k,accountCreatedAt:R,subscriptionCreatedAt:O,ccOnboardingFlags:N,claudeCodeTrialEndsAt:L,claudeCodeTrialDurationDays:K,seatTier:U,singleSeatTeam:z,planDisplayName:Y??void 0};if(g)de.displayName=g;if(h)de.fullName=h;if(X!==void 0)de.profileFetchedAt=X;}",
  age: "var KT=86400000,_j=2592000000;function f(){let O=ye(),N=O.oauthAccount?.profileFetchedAt,L=N!==void 0&&Date.now()-N<KT,K=hLn();if(O.oauthAccount&&!Y&&O.oauthAccount.billingType!==void 0&&O.oauthAccount.accountCreatedAt!==void 0&&O.oauthAccount.subscriptionCreatedAt!==void 0&&O.oauthAccount.ccOnboardingFlags!==void 0&&L&&!U||!Rt()||!Mp())return!1}",
  guard:
    'if(await Ke((Ie)=>{let Pe=Ie.oauthAccount,Ge=Pe&&Te&&oe&&Pe.accountUuid===Te.uuid&&Pe.organizationUuid===oe.uuid;return Se=Boolean(Pe)&&!Ge,Ge?{...Ie,oauthAccount:{...Pe,...Me}}:Ie},O),Se)l("tengu_oauth_refresh_profile_merge_skipped",{})',
  status:
    "g.email=y?.emailAddress??null,g.orgId=y?.organizationUuid??null,g.orgName=y?.organizationName??null,g.subscriptionType=u??null,g.storedClaudeAiLogin=!0,g.planTier=Yyr(u,a.rateLimitTier),a.organizationUuid!==void 0)g.storedLoginOrganizationUuid=a.organizationUuid",
};

function binary(change: Partial<Record<keyof typeof EXCERPTS, string>> = {}): string {
  const parts = Object.entries({ ...EXCERPTS, ...change }).map(([, text]) => text);
  return `// @bun\n${parts.join(";")}\0`;
}

function accountMismatches(text: string): string[] {
  return checkClaudeCodeFacts(text)
    .filter((m) => m.group === "account")
    .map((m) => m.name);
}

describe("the account facts", () => {
  test("Claude Code 2.1.333's text matches every account fact", () => {
    expect(accountMismatches(binary())).toEqual([]);
  });

  test("a binary with none of them reports every account fact", () => {
    expect(accountMismatches("// @bun\nvar x=1;\0")).toEqual([
      "config file suffix",
      "config file name",
      "legacy config file",
      "config lock",
      "oauthAccount fields",
      "profile re-read",
      "profile write guard",
      "auth status account",
    ]);
  });

  const changes: [string, keyof typeof EXCERPTS, string, string][] = [
    ["a stale time on the config lock", "lock", "realpath:r", "stale:30000,realpath:r"],
    ["a lock file beside another path", "lock", "`${y}.lock`", "`${y}.config-lock`"],
    [
      "a new oauthAccount field",
      "fields",
      "singleSeatTeam:z,planDisplayName:Y??",
      "singleSeatTeam:z,seatCount:U,planDisplayName:Y??",
    ],
    ["another profile age", "age", "KT=86400000", "KT=3600000"],
    ["another re-read trigger", "age", "O.oauthAccount.ccOnboardingFlags!==void 0&&", ""],
    ["a profile write without the account guard", "guard", "Pe.organizationUuid===oe.uuid", "!0"],
    [
      "auth status reading the item's org",
      "status",
      "g.orgId=y?.organizationUuid",
      "g.orgId=a?.organizationUuid",
    ],
    [
      "a legacy file read whatever its size",
      "legacy",
      'if(n==="")n=pe(r,"utf8")',
      'n=pe(r,"utf8")',
    ],
    [
      "a config file outside CLAUDE_CONFIG_DIR",
      "file",
      "process.env.CLAUDE_CONFIG_DIR||EE()",
      "EE()",
    ],
  ];
  for (const [what, key, from, to] of changes) {
    test(`${what} is a mismatch`, () => {
      const changed = (EXCERPTS[key] as string).replace(from, to);
      expect(changed).not.toBe(EXCERPTS[key]);
      expect(accountMismatches(binary({ [key]: changed })).length).toBe(1);
    });
  }
});
