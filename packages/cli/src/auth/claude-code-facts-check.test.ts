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
  lockFile: "uac",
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
  /** The refresh lock's file name, read from a module constant instead of written inline. */
  lockFileConstant?: string;
  /** How many times the module declares that constant; 1 when not given. */
  lockFileDeclarations?: number;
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
  const lockFile = b.lockFileConstant === undefined ? '".oauth_refresh.lock"' : n.lockFile;
  const lockFileDeclarations =
    b.lockFileConstant === undefined
      ? ""
      : `var zq=1,${n.lockFile}=${JSON.stringify(b.lockFileConstant)};`.repeat(
          b.lockFileDeclarations ?? 1
        );
  const refreshModule = [
    "// @bun\n",
    `import{${n.log},${n.logError},${n.logEvent},${n.releaseLog}}from"/$bunfs/root/${n.logChunk}.js";`,
    `import{${n.lock}}from"/$bunfs/root/${n.lockChunk}.js";`,
    lockFileDeclarations,
    `function ${n.options}(e,n){return{lockfilePath:${n.lockPath}(e,${lockFile}),stale:60000,`,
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

describe("a locks window hashes the constants it reads", () => {
  const OPTIONS = "refresh lock options";
  const withConstant = (value: string, extra: Partial<Bodies> = {}, n: Names = NAMES) =>
    binary(n, { ...BODIES, lockFileConstant: value, ...extra });

  test("a constant with another value changes the hash of the window that reads it", () => {
    const own = readClaudeCodeLocks(withConstant(".oauth_refresh.lock")).windows[OPTIONS];
    const other = readClaudeCodeLocks(withConstant(".other_refresh.lock")).windows[OPTIONS];
    expect(own).toMatch(/^[0-9a-f]{64}$/);
    expect(other).toMatch(/^[0-9a-f]{64}$/);
    expect(other).not.toBe(own);
    expect(claudeCodeLockWindowTexts(withConstant(".oauth_refresh.lock"))[OPTIONS]).toContain(
      '".oauth_refresh.lock"'
    );
  });

  test("the same constant under another minified name hashes the same", () => {
    const own = readClaudeCodeLocks(withConstant(".oauth_refresh.lock")).windows[OPTIONS];
    const moved = readClaudeCodeLocks(withConstant(".oauth_refresh.lock", {}, renamed()));
    expect(moved.windows[OPTIONS]).toBe(own);
  });

  test("a read constant declared nowhere or twice cuts no window", () => {
    const absent = withConstant(".oauth_refresh.lock", { lockFileDeclarations: 0 });
    const twice = withConstant(".oauth_refresh.lock", { lockFileDeclarations: 2 });
    expect(readClaudeCodeLocks(absent).windows[OPTIONS]).toBeNull();
    expect(readClaudeCodeLocks(twice).windows[OPTIONS]).toBeNull();
  });
});

describe("a locks window accepts every reviewed version's hash", () => {
  const text = binary();
  const own = factsOf(text);
  const hash = own.windows["refresh lock options"] as string;
  const withOptions = (accepted: string | readonly string[]): ClaudeCodeLockFacts => ({
    ...own,
    windows: { ...own.windows, "refresh lock options": accepted },
  });

  test("a list holding the binary's hash passes, wherever it sits in the list", () => {
    expect(lockMismatches(text, withOptions(["0".repeat(64), hash]))).toEqual([]);
    expect(lockMismatches(text, withOptions([hash, "1".repeat(64)]))).toEqual([]);
  });

  test("a single hash passes as before", () => {
    expect(lockMismatches(text, withOptions(hash))).toEqual([]);
  });

  test("a list without the binary's hash refuses and names every accepted hash", () => {
    const found = checkClaudeCodeFacts(text, withOptions(["0".repeat(64), "1".repeat(64)])).filter(
      (m) => m.name === "refresh lock options"
    );
    expect(found).toHaveLength(1);
    expect(found[0].expected).toBe(`${"0".repeat(64)} or ${"1".repeat(64)}`);
  });
});
