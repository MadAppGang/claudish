/**
 * The `locks` windows hash the code of every helper they call, resolved to its
 * definition in the binary's JavaScript: a window that calls another helper has
 * another hash, the same code under new minified names has the same hash, and a
 * call whose definition the binary does not carry cuts no window.
 *
 * The binaries here are synthetic: Bun modules as text, `// @bun` first and NUL
 * after, importing each other by chunk path.
 */
import { setKeychainTestDeps } from "../providers/keychain.js";

const noSecurity = (): never => {
  throw new Error("test reached the real security");
};
setKeychainTestDeps({ run: noSecurity, runAsync: noSecurity, spawnAsync: noSecurity });

const { afterAll, describe, expect, test } = await import("bun:test");
const { checkClaudeCodeFacts, claudeCodeLockWindowTexts, readClaudeCodeLocks } = await import(
  "./claude-code-facts-check.js"
);
type ClaudeCodeLockFacts = import("./claude-code-facts.js").ClaudeCodeLockFacts;

afterAll(() => setKeychainTestDeps(null));

/** Every minified name the synthetic binary uses, so a test can rename all of them. */
const NAMES = {
  withWriteLock: "ALt",
  writeCaller: "k",
  configDir: "F4",
  telemetry: "a",
  readFailed: "hs",
  storage: "v",
  storageClass: "De",
  writeLockName: "ee",
  join: "Ee",
  lock: "tc",
  lockLocal: "zz",
  log: "t",
  logError: "i",
  logEvent: "l",
  errorText: "d",
  releaseLog: "rl",
  options: "rW",
  lockPath: "bp",
  taker: "F9",
  writeLine: "W",
  hex: "hx",
  lockChunk: "chunk-lockaaaa",
  logChunk: "chunk-logbbbbb",
};
type Names = typeof NAMES;

interface Bodies {
  /** The body of the lock helper in its own chunk. */
  lock: string;
  /** The body of the helper only a `.catch((j)=>…)` callback calls. */
  releaseLog?: string;
  /** The body of the config-directory helper beside the write lock. */
  configDir: string;
  /** The helper the write lock calls for its directory; another name calls another helper. */
  configCall?: (n: Names) => string;
  /** Drop the config-directory helper's definition. */
  noConfigDir?: boolean;
}

const BODIES: Bodies = {
  lock: "return e+r.stale",
  configDir: 'return process.env.HOME+"/.claude"',
};

function binary(n: Names = NAMES, b: Bodies = BODIES): string {
  const configCall = b.configCall ? b.configCall(n) : `${n.configDir}()`;
  const storageModule = [
    "// @bun\n",
    `import{join as ${n.join}}from"path";`,
    `import{${n.lock}}from"/$bunfs/root/${n.lockChunk}.js";`,
    `import{${n.log},${n.errorText}}from"/$bunfs/root/${n.logChunk}.js";`,
    `var ${n.writeLockName}=".storage-write";var ${n.storage}=new ${n.storageClass};var ${n.readFailed}=Symbol("read");`,
    `async function ${n.withWriteLock}(e){if(${n.storage}.getStore())return e();let o=${configCall};`,
    `let i=${n.join}(o,${n.writeLockName}),s=await ${n.lock}(i,{stale:15000,onCompromised:(u)=>${n.log}(\`[secureStorage] write lock compromised: \${${n.errorText}(u)}\`,{level:"warn"})});`,
    `try{return await ${n.storage}.run(!0,e)}finally{await s()}}`,
    `function ${n.writeCaller}(e,r,n){return ${n.withWriteLock}(async()=>{let o=await e.readAsync(n);`,
    `if(o===${n.readFailed})return ${n.telemetry}("secure_storage_credentials_write","read_failed_skip_write"),{success:!1};`,
    "let s=r(o);return s===o?{success:!0}:await e.update(s,n)})}",
    b.noConfigDir ? "" : `function ${n.configDir}(){${b.configDir}}`,
    `function ${n.telemetry}(e,r){return[e,r]}`,
    `function ${n.writeLine}(e,r,n){return\`add-generic-password -U -a "\${e}" -s "\${r}" -X "\${${n.hex}(n)}"\n\`}`,
    `function ${n.hex}(e){return Buffer.from(e).toString("hex")}`,
    `export{${n.writeCaller},${n.writeLine}};`,
  ].join("");
  const refreshModule = [
    "// @bun\n",
    `import{${n.log},${n.logError},${n.logEvent},${n.releaseLog}}from"/$bunfs/root/${n.logChunk}.js";`,
    `import{${n.lock}}from"/$bunfs/root/${n.lockChunk}.js";`,
    `function ${n.options}(e,n){return{lockfilePath:${n.lockPath}(e,".oauth_refresh.lock"),stale:60000,`,
    `onCompromised:(r)=>{${n.log}(\`OAuth refresh lock compromised: \${r.message}\`,{level:"error"}),n?.(r)}}}`,
    `function ${n.lockPath}(e,r){return e+"/"+r}`,
    `async function ${n.taker}(e){let n=!1,g=()=>{n=!0},h=${n.options}(e,g),y=await ${n.lock}(e,{...h});`,
    `try{await ${n.lock}(e,h)}catch(H){if(H.code==="ELOCKED")throw ${n.logEvent}("tengu_oauth_refresh_legacy_lock_contended",{}),H;${n.logError}(H)}`,
    `return{release:async()=>{await y().catch((j)=>j.code?${n.log}(j):${n.releaseLog}(j))}}}`,
    `export{${n.taker}};`,
  ].join("");
  const lockModule = `// @bun\nfunction ${n.lockLocal}(e,r){${b.lock}}export{${n.lockLocal} as ${n.lock}};`;
  const logModule = [
    "// @bun\n",
    `function ${n.log}(e,r){return e}function ${n.logError}(e){return e}`,
    `function ${n.logEvent}(e,r){return e}function ${n.errorText}(e){return String(e)}`,
    `function ${n.releaseLog}(e){${b.releaseLog ?? "return e"}}`,
    `export{${n.log},${n.logError},${n.logEvent},${n.errorText},${n.releaseLog}};`,
  ].join("");
  // Bytes before the first module, a NUL after each, as in the executable.
  return `\u0001ELF${[storageModule, refreshModule, lockModule, logModule].join("\0")}\0trailer`;
}

/** Every name of NAMES replaced by another, consistently, as a new release's minifier would. */
function renamed(): Names {
  const out = {} as Names;
  let i = 0;
  for (const key of Object.keys(NAMES) as (keyof Names)[]) {
    out[key] = key.endsWith("Chunk") ? `chunk-new${String(i++).padStart(5, "0")}` : `Q${i++}x`;
  }
  return out;
}

function factsOf(text: string): ClaudeCodeLockFacts {
  const read = readClaudeCodeLocks(text);
  const windows = {} as ClaudeCodeLockFacts["windows"];
  for (const [name, hash] of Object.entries(read.windows)) {
    expect(hash).not.toBeNull();
    windows[name as keyof ClaudeCodeLockFacts["windows"]] = hash as string;
  }
  return { liveVersion: "test", hashedVersion: "test", windows, counts: read.counts };
}

function lockMismatches(text: string, facts: ClaudeCodeLockFacts): string[] {
  return checkClaudeCodeFacts(text, facts)
    .filter((m) => m.group === "locks")
    .map((m) => m.name);
}

describe("the locks windows hash the helpers they call", () => {
  test("every window of the synthetic binary is cut", () => {
    const read = readClaudeCodeLocks(binary());
    for (const hash of Object.values(read.windows)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a helper with another body changes the hash of the window that calls it", () => {
    const facts = factsOf(binary());
    const changed = binary(NAMES, { ...BODIES, lock: "return e+r.stale+1" });
    expect(lockMismatches(changed, facts).sort()).toEqual(["refresh lock taker", "write lock"]);
  });

  test("foo(a) and bar(a) hash differently when foo and bar differ", () => {
    const facts = factsOf(binary());
    const other = binary(NAMES, {
      ...BODIES,
      configCall: () => "Gx()",
      configDir: `${BODIES.configDir}}function Gx(){return "/tmp"`,
    });
    expect(lockMismatches(other, facts)).toEqual(["write lock"]);
  });

  test("a helper called only inside a .catch((j)=>…) callback is hashed too", () => {
    const facts = factsOf(binary());
    const changed = binary(NAMES, { ...BODIES, releaseLog: "return String(e)" });
    expect(lockMismatches(changed, facts)).toEqual(["refresh lock taker"]);
  });

  test("the same lock code under new minified names and chunk paths still passes", () => {
    const facts = factsOf(binary());
    expect(lockMismatches(binary(renamed()), facts)).toEqual([]);
  });

  test("a called helper the binary does not define cuts no window", () => {
    const text = binary(NAMES, { ...BODIES, noConfigDir: true });
    expect(readClaudeCodeLocks(text).windows["write lock"]).toBeNull();
    expect(lockMismatches(text, factsOf(binary()))).toContain("write lock");
  });

  test("a helper's own code is in the window's text, a builtin import by name", () => {
    const texts = claudeCodeLockWindowTexts(binary());
    expect(texts["write lock"]).toContain('import join from "path"');
    expect(texts["write lock"]).toContain("function #0 ( #1 , #2 ) { return #1 + #2 . stale }");
    expect(texts["write lines"]).toContain('"hex"');
  });
});

describe("the helpers a helper calls are hashed too", () => {
  /** The lock helper calls `dp`, defined beside it in the lock chunk. */
  const nested = (dp: string): Bodies => ({
    ...BODIES,
    lock: `return dp(e)+r.stale}function dp(e){${dp}`,
  });

  test("a change to a helper's own helper changes every window that reaches it", () => {
    const facts = factsOf(binary(NAMES, nested("return e+15000")));
    const changed = binary(NAMES, nested("return e+99999"));
    expect(lockMismatches(changed, facts).sort()).toEqual(["refresh lock taker", "write lock"]);
  });

  test("a helper's own helper the binary does not define cuts no window", () => {
    const text = binary(NAMES, { ...BODIES, lock: "return dq(e)+r.stale" });
    const read = readClaudeCodeLocks(text);
    expect(read.windows["write lock"]).toBeNull();
    expect(read.windows["refresh lock taker"]).toBeNull();
  });

  test("an unresolved helper three levels down cuts no window", () => {
    const lock = "return d1(e)}function d1(e){return d2(e)}function d2(e){return d3(e)";
    expect(
      readClaudeCodeLocks(binary(NAMES, { ...BODIES, lock })).windows["write lock"]
    ).toBeNull();
  });

  test("helpers that call each other are hashed once each, and still compare", () => {
    const cycle = (n: string) =>
      binary(NAMES, {
        ...BODIES,
        lock: `return da(e)}function da(e){return e>0?db(e-1):${n}}function db(e){return da(e)`,
      });
    const facts = factsOf(cycle("0"));
    expect(lockMismatches(cycle("0"), facts)).toEqual([]);
    expect(lockMismatches(cycle("1"), facts).sort()).toEqual(["refresh lock taker", "write lock"]);
  });

  test("a chain of helpers deeper than the limit cuts no window", () => {
    const chain = Array.from({ length: 40 }, (_, i) => `return h${i}(e)}function h${i}(e){`);
    const lock = `${chain.join("")}return e`;
    expect(
      readClaudeCodeLocks(binary(NAMES, { ...BODIES, lock })).windows["write lock"]
    ).toBeNull();
  });

  test("a variable assigned at run time is hashed as its declaration", () => {
    const lock =
      'if(!e)throw TypeError("no path");return sb?.()??e+r.stale}var sb;function setSb(e){sb=e';
    const texts = claudeCodeLockWindowTexts(binary(NAMES, { ...BODIES, lock }));
    expect(texts["write lock"]).toContain("var #0");
    expect(texts["write lock"]).not.toContain("TypeError (");
  });

  test("a chunk path a helper names as a string does not change the hash", () => {
    const requiring = (n: Names) =>
      binary(n, {
        ...BODIES,
        configCall: () => "Rq()",
        configDir: `${BODIES.configDir}}function Rq(){return import.meta.require("/$bunfs/root/${n.lockChunk}.js")`,
      });
    const facts = factsOf(requiring(NAMES));
    expect(lockMismatches(requiring(renamed()), facts)).toEqual([]);
  });

  test("renamed nested helpers still pass", () => {
    const facts = factsOf(binary(NAMES, nested("return e+15000")));
    const renamedNested: Bodies = {
      ...BODIES,
      lock: "return Zq(e)+r.stale}function Zq(e){return e+15000",
    };
    expect(lockMismatches(binary(renamed(), renamedNested), facts)).toEqual([]);
  });
});

describe("a call a scope-flat reading would miss", () => {
  const changedConfig = 'return "/elsewhere"';

  test("a name an inner callback binds does not hide the call outside it", () => {
    const shadowed = (configDir: string) =>
      binary(NAMES, {
        ...BODIES,
        configDir,
        configCall: (n) => `([1].map((${n.configDir})=>${n.configDir}),${n.configDir}())`,
      });
    const facts = factsOf(shadowed(BODIES.configDir));
    expect(lockMismatches(shadowed(changedConfig), facts)).toEqual(["write lock"]);
  });

  test("an indirect (0,F)() call is hashed", () => {
    const indirect = (configDir: string) =>
      binary(NAMES, { ...BODIES, configDir, configCall: (n) => `(0,${n.configDir})()` });
    const facts = factsOf(indirect(BODIES.configDir));
    expect(lockMismatches(indirect(changedConfig), facts)).toEqual(["write lock"]);
  });

  test("a parameter called inside its own function is still local", () => {
    // `r(o)` in the write lock caller calls its own parameter, not a helper.
    expect(claudeCodeLockWindowTexts(binary())["write lock caller"]).not.toBeNull();
  });
});
