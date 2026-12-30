/**
 * The preload's network guard, seen from outside: each case spawns `bun test` on a check
 * file and reads which of its tests failed and why.
 *
 * No case reaches the network when the guard is missing: a refused address is under
 * `.example`, a reserved name with no host, or its request is already aborted, and the one
 * real caller is pointed at such a name by its own base-URL variable.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const cliRoot = resolve(repoRoot, "packages/cli");
const ROOTS: Array<[string, string]> = [
  ["repo root", repoRoot],
  ["packages/cli", cliRoot],
  ["packages/macos-bridge", resolve(repoRoot, "packages/macos-bridge")],
];

interface Run {
  exitCode: number | null;
  output: string;
  /** The names of the failed tests, in order. */
  failed: string[];
}

function runCheck(body: string, cwd = repoRoot, extra: Record<string, string> = {}): Run {
  const dir = mkdtempSync(resolve(tmpdir(), "preload-network-"));
  try {
    // Outside the tree and without a .test. name: only this explicit run discovers it.
    const checkPath = resolve(dir, "network-check.ts");
    writeFileSync(
      checkPath,
      `import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
      const swallow = (url, init) => fetch(url, init).then(() => "answered", () => "refused");
      ${body}`
    );
    const child = Bun.spawnSync([process.execPath, "test", checkPath], {
      cwd,
      env: { PATH: process.env.PATH ?? "", TMPDIR: tmpdir(), ...extra },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    const output = child.stdout.toString() + child.stderr.toString();
    const failed = [...output.matchAll(/^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/gm)].map((m) => m[1]);
    return { exitCode: child.exitCode, output, failed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("preload network guard", () => {
  for (const [label, cwd] of ROOTS) {
    test(`from ${label}, a request whose error the code catches still fails its test`, () => {
      const run = runCheck(
        `test("before", () => {});
         test("leaks", async () => { await swallow("https://leak.example/v1/models"); });
         test("after", () => {});`,
        cwd
      );
      expect(run).toMatchObject({ exitCode: 1, failed: ["leaks"] });
      expect(run.output).toContain("https://leak.example/v1/models");
    }, 20_000);
  }

  test("names the claudish code that made the request", () => {
    const discovery = resolve(cliRoot, "src/providers/model-discovery.ts");
    const run = runCheck(
      `import { discoverProviderModels } from ${JSON.stringify(discovery)};
       test("discovers", async () => {
         process.env.KIMI_API_KEY = "dummy";
         process.env.KIMI_BASE_URL = "https://leak.example";
         expect(await discoverProviderModels("kimi")).toEqual([]);
       });`
    );
    expect(run).toMatchObject({ exitCode: 1, failed: ["discovers"] });
    expect(run.output).toMatch(
      /https:\/\/leak\.example\/\S+\n\s+requested by packages\/cli\/src\/providers\/model-discovery\.ts:\d+/
    );
  }, 20_000);

  test("reads the address from a string, a URL and a Request, without query or user", () => {
    const run = runCheck(
      `test("string", () => swallow("https://user:hidden-user@a.example/one?key=hidden-query"));
       test("url", () => swallow(new URL("http://b.example:81/two#hidden-hash")));
       test("request", () => swallow(new Request("https://c.example/three", {
         method: "POST", body: "hidden-body", headers: { authorization: "hidden-header" },
       })));
       test("lookalike", () => swallow("https://127.0.0.1.example/four"));
       test("preconnect", () => {
         expect(() => fetch.preconnect("https://d.example/five")).toThrow("not a loopback address");
       });`
    );
    expect(run).toMatchObject({
      exitCode: 1,
      failed: ["string", "url", "request", "lookalike", "preconnect"],
    });
    for (const address of [
      "https://a.example/one",
      "http://b.example:81/two",
      "https://c.example/three",
      "https://127.0.0.1.example/four",
      "https://d.example/five",
    ]) {
      expect(run.output).toContain(`  ${address}\n`);
    }
    // Bun prints the source of a thrown error, which is the guard's own and holds none.
    expect(run.output).not.toContain("hidden-");
  }, 20_000);

  // Every request here is already aborted, so without the guard none reaches its proxy.
  test("refuses a remote proxy in front of a loopback address, without its user or password", () => {
    const run = runCheck(
      `const signal = AbortSignal.abort();
       const through = (proxy) => swallow("http://127.0.0.1:1/target", { signal, proxy });
       test("string", () => through("http://hidden-user:hidden-password@a.example:3128/one?hidden-query"));
       test("object", () => through({
         url: "https://hidden-user:hidden-password@b.example/two",
         headers: { "Proxy-Authorization": "hidden-header" },
       }));
       test("url", () => through(new URL("http://c.example/three")));
       test("object with a url object", () => through({ url: new URL("http://d.example/four") }));
       test("lookalike", () => through("http://127.0.0.1.example:3128/five"));
       test("no scheme", () => through("hidden-user:hidden-password@e.example:3128"));
       test("request", () => fetch(new Request("http://127.0.0.1:1/"), {
         signal, proxy: "http://f.example/six",
       }).catch(() => {}));`
    );
    expect(run).toMatchObject({
      exitCode: 1,
      failed: [
        "string",
        "object",
        "url",
        "object with a url object",
        "lookalike",
        "no scheme",
        "request",
      ],
    });
    for (const address of [
      "http://a.example:3128/one",
      "https://b.example/two",
      "http://c.example/three",
      "http://d.example/four",
      "http://127.0.0.1.example:3128/five",
      "(an address with no readable host)",
      "http://f.example/six",
    ]) {
      expect(run.output).toContain(`  proxy ${address}\n`);
    }
    expect(run.output).not.toContain("hidden-");
  }, 20_000);

  test("lets a loopback proxy and an absent one through", () => {
    const run = runCheck(
      `test("local", async () => {
         const serve = (body) =>
           Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body) });
         const target = serve("target");
         const proxy = serve("proxy");
         const text = async (init) =>
           (await fetch("http://127.0.0.1:" + target.port, init)).text();
         const url = "http://127.0.0.1:" + proxy.port;
         try {
           expect(await text({ proxy: url })).toBe("proxy");
           expect(await text({ proxy: { url } })).toBe("proxy");
           for (const none of [undefined, null, ""]) {
             expect(await text({ proxy: none })).toBe("target");
           }
           const signal = AbortSignal.abort();
           const error = await text({ proxy: "http://proxy.invalid", signal }).catch((e) => e);
           expect(error.name).toBe("AbortError");
         } finally {
           await target.stop(true);
           await proxy.stop(true);
         }
       });`
    );
    expect(run).toMatchObject({ exitCode: 0, failed: [] });
    expect(run.output).toContain("1 pass");
  }, 20_000);

  test("lets loopback, unix-socket and local-scheme requests through", () => {
    const run = runCheck(
      `import { mkdtempSync, writeFileSync } from "node:fs";
       import { join } from "node:path";
       const dir = mkdtempSync(join(process.env.TMPDIR, "ng-"));
       afterAll(() => require("node:fs").rmSync(dir, { recursive: true, force: true }));
       test("local", async () => {
         const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("tcp") });
         const unix = join(dir, "s");
         const socket = Bun.serve({ unix, fetch: () => new Response("unix") });
         writeFileSync(join(dir, "f"), "file");
         try {
           const text = async (input, init) => (await fetch(input, init)).text();
           expect(await text("http://127.0.0.1:" + server.port)).toBe("tcp");
           expect(await text("http://0.0.0.0:" + server.port)).toBe("tcp");
           expect(await text(new Request("http://127.0.0.1:" + server.port))).toBe("tcp");
           expect(await text("http://any.example/", { unix })).toBe("unix");
           expect(await text("data:,data")).toBe("data");
           expect(await text(new URL("file://" + join(dir, "f")))).toBe("file");
           expect(await text(URL.createObjectURL(new Blob(["blob"])))).toBe("blob");
           // Already aborted, so the real fetch answers without a connection.
           const signal = AbortSignal.abort();
           for (const host of ["localhost", "a.localhost", "127.9.9.9", "[::1]"]) {
             const error = await fetch("http://" + host + ":1/", { signal }).catch((e) => e);
             expect(error.name).toBe("AbortError");
           }
           expect(() => fetch.preconnect("http://127.0.0.1:" + server.port)).not.toThrow();
         } finally {
           await server.stop(true);
           await socket.stop(true);
         }
       });`
    );
    expect(run).toMatchObject({ exitCode: 0, failed: [] });
    expect(run.output).toContain("1 pass");
  }, 20_000);

  // Every request here is already aborted: the guard decides before the real fetch sees it,
  // and the real fetch answers AbortError without a connection.
  test("lets the two reserved unreachable ranges through, and no look-alike", () => {
    const allowed = [
      "http://no-such-host.invalid/a",
      "http://a.b.INVALID./b",
      "http://192.0.2.1/c",
      "http://192.0.2.255:81/d",
    ];
    const blocked = [
      "http://192.0.2.1.evil.com/e",
      "http://invalid.com/f",
      "http://foo.invalid.com/g",
      "http://192.0.20.1/h",
      "http://192.0.3.1/i",
      "http://notinvalid/j",
      "http://a.test/k",
      "http://a.example/l",
      "http://198.51.100.1/m",
      "http://localhost.evil.com/n",
      "http://notlocalhost/o",
      "http://127.0.0.1.evil.com/p",
      "http://10.0.0.1/q",
    ];
    const run = runCheck(
      `const signal = AbortSignal.abort();
       for (const url of ${JSON.stringify([...allowed, ...blocked])}) {
         test(url, () => swallow(url, { signal }));
       }`
    );
    expect(run).toMatchObject({ exitCode: 1, failed: blocked });
    for (const address of blocked) expect(run.output).toContain(`  ${address}\n`);
  }, 20_000);

  test("fails a test inside describe.concurrent", () => {
    const run = runCheck(
      `describe.concurrent("group", () => {
         test("slow", () => Bun.sleep(300));
         test("leaks", async () => { await swallow("https://leak.example/concurrent"); });
         test("slower", () => Bun.sleep(400));
       });`
    );
    expect(run).toMatchObject({ exitCode: 1, failed: ["group > leaks"] });
    expect(run.output).toContain("https://leak.example/concurrent");
  }, 20_000);

  test("holds after a file replaces globalThis.fetch and restores it", () => {
    const run = runCheck(
      `const original = globalThis.fetch;
       test("stubbed", async () => {
         globalThis.fetch = async () => new Response("stub");
         try {
           expect(await (await fetch("https://leak.example/stubbed")).text()).toBe("stub");
         } finally {
           globalThis.fetch = original;
         }
       });
       test("restored", async () => { await swallow("https://leak.example/restored"); });`
    );
    expect(run).toMatchObject({ exitCode: 1, failed: ["restored"] });
    expect(run.output).not.toContain("leak.example/stubbed\n");
  }, 20_000);

  test("a request made after its test ended fails the next test to end", () => {
    const run = runCheck(
      `test("leaves work behind", () => {
         setTimeout(() => swallow("https://leak.example/late"), 20);
       });
       test("next", () => Bun.sleep(200));`
    );
    expect(run).toMatchObject({ exitCode: 1, failed: ["next"] });
    expect(run.output).toContain("It can be an earlier test than the one reported");
  }, 20_000);

  test("a request made after the last test ended fails the run, under fake timers too", () => {
    const run = runCheck(
      `test("only", () => {
         Bun.sleep(1).then(() => swallow("https://leak.example/last"));
         jest.useFakeTimers();
       });`
    );
    expect(run.exitCode).toBe(1);
    expect(run.output).toContain("https://leak.example/last");
    expect(run.output).toContain("1 pass");
  }, 20_000);

  test("a request made while the file loads, or in its own afterAll, fails the run", () => {
    for (const body of [
      `await swallow("https://leak.example/hook"); test("only", () => {});`,
      `afterAll(() => swallow("https://leak.example/hook")); test("only", () => {});`,
    ]) {
      const run = runCheck(body);
      expect(run.exitCode).toBe(1);
      expect(run.output).toContain("https://leak.example/hook");
    }
  }, 40_000);

  const liveTests = resolve(cliRoot, "src/test-helpers/live-tests.ts");

  test("CLAUDISH_TEST_LIVE=1 leaves fetch alone and runs the live tests", () => {
    const run = runCheck(
      `import { LIVE_TESTS } from ${JSON.stringify(liveTests)};
       test("native", () => { expect(String(fetch)).toContain("[native code]"); });
       test("live", () => { expect(LIVE_TESTS).toBe(true); });`,
      repoRoot,
      { CLAUDISH_TEST_LIVE: "1" }
    );
    expect(run).toMatchObject({ exitCode: 0, failed: [] });
  }, 20_000);

  test("CLAUDISH_SKIP_LIVE_E2E=1 wins over it: no live tests, and fetch is guarded", () => {
    const run = runCheck(
      `import { LIVE_TESTS } from ${JSON.stringify(liveTests)};
       test("not live", () => { expect(LIVE_TESTS).toBe(false); });
       test("leaks", () => swallow("https://leak.example/skip", { signal: AbortSignal.abort() }));`,
      repoRoot,
      { CLAUDISH_TEST_LIVE: "1", CLAUDISH_SKIP_LIVE_E2E: "1" }
    );
    expect(run).toMatchObject({ exitCode: 1, failed: ["leaks"] });
    expect(run.output).toContain("https://leak.example/skip");
  }, 20_000);

  test("no source uses Bun.fetch, which the guard cannot replace", () => {
    const used: string[] = [];
    for (const root of ["packages/cli/src", "packages/macos-bridge/src"]) {
      const dir = resolve(repoRoot, root);
      for (const path of new Bun.Glob("**/*.{ts,tsx}").scanSync(dir)) {
        const source = readFileSync(resolve(dir, path), "utf8");
        if (
          /\bBun\.fetch\b/.test(source) ||
          /import\s*\{[^}]*\bfetch\b[^}]*\}\s*from\s*["']bun["']/.test(source)
        ) {
          used.push(`${root}/${path}`);
        }
      }
    }
    expect(used).toEqual([]);
  });
});
