/**
 * A failed `agy --version` inside one process: the line each cause prints, and what is read
 * from and written to the stored version file. Every path is in a temporary directory.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identifyAgyBinary, loadAgyClientVersion } from "./antigravity-client-version-store.js";
import { _resetAgyClientVersion, getAgyClientBuild } from "./antigravity-client-version.js";
import {
  type AntigravityTokenDeps,
  _resetAntigravityTokenState,
  defaultAntigravityTokenDeps,
  getValidAntigravityAccessToken,
} from "./antigravity-token.js";
import { resolveAntigravityClientVersion } from "./antigravity-user.js";

const NOW = Date.parse("2026-01-01T00:00:00Z");
/** In agy's output and in every error message; it must never reach stderr. */
const CANARY = "agy-output-canary";
const FLOOR = { version: "1.1.9", source: "fallback" } as const;
const FLOOR_TEXT = "using version 1.1.9; newer models are missing from the list.";

let root: string;
let agy: string;
let file: string;
let stderr: string[];
let stderrSpy: ReturnType<typeof spyOn<typeof process.stderr, "write">>;

function resetState(): void {
  _resetAgyClientVersion();
  _resetAntigravityTokenState();
}

beforeEach(() => {
  resetState();
  root = fs.mkdtempSync(join(tmpdir(), "claudish-agy-failure-"));
  agy = join(root, "agy");
  file = join(root, "state", "version.json");
  fs.writeFileSync(agy, "first agy");
  stderr = [];
  stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  stderrSpy.mockRestore();
  resetState();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Token deps over an in-memory store, with no agy version store. */
function depsWithoutStore(
  readAgyVersion: AntigravityTokenDeps["readAgyVersion"]
): AntigravityTokenDeps {
  const token = {
    access_token: "offline-access",
    token_type: "Bearer",
    refresh_token: "offline-refresh",
    expiry: new Date(NOW + 3_600_000).toISOString(),
  };
  const raw = `go-keyring-base64:${Buffer.from(JSON.stringify({ token })).toString("base64")}`;
  return {
    readStore: () => raw,
    writeStore: () => {},
    runAgyRefresh: () => {
      throw new Error("A fresh token must not be refreshed");
    },
    readAgyVersion,
    readAgyBuild: () => "42",
    now: () => NOW,
  };
}

function depsWithStore(
  readAgyVersion: AntigravityTokenDeps["readAgyVersion"]
): AntigravityTokenDeps {
  return {
    ...depsWithoutStore(readAgyVersion),
    agyVersionStore: { file: () => file, locateAgy: () => agy },
  };
}

/** One token call in a process that has read nothing yet. */
async function callInNewProcess(deps: AntigravityTokenDeps): Promise<void> {
  resetState();
  expect(await getValidAntigravityAccessToken(deps)).toBe("offline-access");
}

function writeStored(content: unknown): void {
  fs.mkdirSync(join(root, "state"), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

describe.skipIf(process.platform !== "darwin")("a failed agy --version", () => {
  const causes: [string, () => string, string][] = [
    ["ENOENT", fail({ code: "ENOENT" }), "agy was not found on PATH or in ~/.local/bin"],
    [
      "ETIMEDOUT",
      fail({ code: "ETIMEDOUT", signal: "SIGTERM" }),
      "agy --version timed out after 5 s",
    ],
    [
      "ETIMEDOUT with an exit code",
      fail({ code: "ETIMEDOUT", status: 1 }),
      "agy --version timed out after 5 s",
    ],
    ["an exit code", fail({ status: 3, signal: null }), "agy --version exited with code 3"],
    [
      "a signal",
      fail({ status: null, signal: "SIGKILL" }),
      "agy --version was stopped by a signal",
    ],
    ["output without a version", () => CANARY, "agy --version printed no version"],
    ["EACCES", fail({ code: "EACCES" }), "agy --version could not be started"],
  ];

  function fail(fields: Record<string, unknown>): () => string {
    return () => {
      throw Object.assign(new Error(CANARY), { stdout: CANARY, stderr: CANARY, ...fields });
    };
  }

  test.each(causes)("%s prints one fixed line", async (_name, runVersion, cause) => {
    const execSpy = spyOn(childProcess, "execFileSync").mockImplementation(((command: string) =>
      command === "which" ? `${agy}\n` : runVersion()) as typeof childProcess.execFileSync);
    try {
      await callInNewProcess(depsWithoutStore(defaultAntigravityTokenDeps().readAgyVersion));
    } finally {
      execSpy.mockRestore();
    }

    expect(stderr.join("")).toBe(`[claudish] [Antigravity] ${cause}; ${FLOOR_TEXT}\n`);
  });

  test("with no stated cause prints nothing", async () => {
    await callInNewProcess(depsWithStore(() => null));

    expect(stderr).toEqual([]);
    expect(resolveAntigravityClientVersion()).toEqual(FLOOR);
  });

  test("names the stored version when one is used", async () => {
    await callInNewProcess(depsWithStore(() => "1.6.5"));
    await callInNewProcess(depsWithStore(() => ({ kind: "timeout" })));

    expect(stderr.join("")).toBe(
      "[claudish] [Antigravity] agy --version timed out after 5 s; " +
        "using version 1.6.5 from the last good read.\n"
    );
    expect(resolveAntigravityClientVersion()).toEqual({ version: "1.6.5", source: "agy" });
    expect(getAgyClientBuild()).toBe("42");
  });

  test("with an unreadable binary presents the stored version as a fallback", async () => {
    await callInNewProcess(depsWithStore(() => "1.6.5"));
    fs.rmSync(agy);
    await callInNewProcess(depsWithStore(() => ({ kind: "not-installed" })));

    expect(resolveAntigravityClientVersion()).toEqual({ version: "1.6.5", source: "fallback" });
  });

  test("a good read after a fallback is reported as agy's again", async () => {
    await callInNewProcess(depsWithStore(() => "1.6.5"));
    fs.writeFileSync(agy, "a replaced agy");
    await callInNewProcess(depsWithStore(() => null));
    expect(resolveAntigravityClientVersion().source).toBe("fallback");
    _resetAntigravityTokenState();
    const deps = depsWithStore(() => "1.6.5");
    const nextToken = { access_token: "offline-next", expiry: new Date(NOW + 3_600_000) };
    deps.readStore = () =>
      `go-keyring-base64:${Buffer.from(JSON.stringify({ token: nextToken })).toString("base64")}`;
    await getValidAntigravityAccessToken(deps);

    expect(resolveAntigravityClientVersion()).toEqual({ version: "1.6.5", source: "agy" });
  });

  const binary = { path: "/agy", size: 1, mtimeMs: 1 };
  test.each<[string, unknown]>([
    ["missing", undefined],
    ["broken JSON", "{"],
    ["null", "null"],
    ["a version with a trailing newline", { version: "1.6.5\n", build: null, binary }],
    ["a version with a header", { version: "1.6.5\r\nX-Other: 1", build: null, binary }],
    ["a version with other text", { version: "v1.6.5", build: null, binary }],
    ["a numeric version", { version: 1.6, build: null, binary }],
    ["a very long version", { version: `1.${"6".repeat(40)}`, build: null, binary }],
    ["a build with other text", { version: "1.6.5", build: "42; x", binary }],
    ["no build", { version: "1.6.5", binary }],
    ["no binary", { version: "1.6.5", build: null }],
  ])(
    "with a stored file that is damaged or missing (%s) uses the floor",
    async (_name, content) => {
      if (content !== undefined) writeStored(content);
      await callInNewProcess(depsWithStore(() => ({ kind: "exited", code: 3 })));

      expect(resolveAntigravityClientVersion()).toEqual(FLOOR);
      expect(stderr.join("")).toContain(FLOOR_TEXT);
    }
  );
});

describe.skipIf(process.platform !== "darwin")("storing a good agy version read", () => {
  test("stores the version, the build and the binary", async () => {
    await callInNewProcess(depsWithStore(() => "1.6.5"));

    const identity = identifyAgyBinary(agy);
    expect(identity).not.toBeNull();
    expect(loadAgyClientVersion(file)).toEqual({
      version: "1.6.5",
      build: "42",
      binary: identity!,
    });
  });

  test("a version the loader would reject is not written", async () => {
    const tooLong = `1.${"6".repeat(40)}`;
    await callInNewProcess(depsWithStore(() => tooLong));

    expect(resolveAntigravityClientVersion()).toEqual({ version: tooLong, source: "agy" });
    expect(fs.existsSync(file)).toBe(false);
  });

  test("a failed write still returns the token and prints nothing", async () => {
    fs.writeFileSync(join(root, "state"), "a file where the directory should be");
    await callInNewProcess(depsWithStore(() => "1.6.5"));

    expect(resolveAntigravityClientVersion()).toEqual({ version: "1.6.5", source: "agy" });
    expect(stderr).toEqual([]);
  });

  test("writes again only when something changed", async () => {
    await callInNewProcess(depsWithStore(() => "1.6.5"));
    // Every write renames a new file into place, so the inode tells the writes apart.
    const first = fs.statSync(file).ino;
    await callInNewProcess(depsWithStore(() => "1.6.5"));
    expect(fs.statSync(file).ino).toBe(first);

    await callInNewProcess(depsWithStore(() => "1.6.6"));
    expect(fs.statSync(file).ino).not.toBe(first);
    expect(loadAgyClientVersion(file)?.version).toBe("1.6.6");
  });

  test("a binary replaced during the read stores nothing", async () => {
    await callInNewProcess(
      depsWithStore(() => {
        fs.writeFileSync(agy, "a replaced agy");
        return "1.6.5";
      })
    );

    expect(resolveAntigravityClientVersion().version).toBe("1.6.5");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("deps without the store read and write no file", async () => {
    const spies = [
      spyOn(fs, "readFileSync"),
      spyOn(fs, "writeFileSync"),
      spyOn(fs, "realpathSync"),
      spyOn(fs, "statSync"),
    ];
    const calls = () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    try {
      await callInNewProcess(depsWithoutStore(() => "1.6.5"));
      await callInNewProcess(depsWithoutStore(() => null));
      expect(calls()).toBe(0);
      // The same spies do see the store's file access.
      await callInNewProcess(depsWithStore(() => "1.6.5"));
      expect(calls()).toBeGreaterThan(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
