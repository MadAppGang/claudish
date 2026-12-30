import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CertificateManager } from "./certificate-manager.js";
import { CONNECTHandler, bridgeTempPath } from "./connect-handler.js";

/**
 * The bridge's scratch files must land in the OS temp dir.
 *
 * A hardcoded POSIX temp path is not a path on Windows: a leading `/`
 * resolves to the CURRENT DRIVE's root (`D:\tmp`), a directory that does not
 * exist — every debug write threw ENOENT, and the routing log write threw
 * inside `setRoutingConfig`, which the server calls on every routing change.
 */

const SOURCE = path.join(import.meta.dir, "connect-handler.ts");

describe("the bridge's temp paths", () => {
  test("the source holds no hardcoded temp path", () => {
    const source = fs.readFileSync(SOURCE, "utf8");
    expect(source.match(/["'`]\/tmp/g)).toBeNull();
  });

  test("a scratch path is under the OS temp dir, and absolute", () => {
    const target = bridgeTempPath("claudish-routing.log");
    expect(path.isAbsolute(target)).toBe(true);
    expect(path.dirname(target)).toBe(os.tmpdir());
    expect(path.basename(target)).toBe("claudish-routing.log");
  });

  test("setting the routing config never throws, and the log lands in the temp dir", () => {
    const handler = new CONNECTHandler({} as CertificateManager, () => {});
    const logFile = bridgeTempPath("claudish-routing.log");
    const before = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
    expect(() =>
      handler.setRoutingConfig({ enabled: true, modelMap: { "claude-opus-5-5": "glm-5.4" } })
    ).not.toThrow();
    expect(fs.existsSync(logFile)).toBe(true);
    expect(fs.statSync(logFile).size).toBeGreaterThan(before);
  });

  test("a routing log that cannot be written is said, not thrown", () => {
    const handler = new CONNECTHandler({} as CertificateManager, () => {});
    // a temp dir that does not exist: the write must fail softly.
    // The env is the seam (the `node:os` namespace is read-only).
    const KEYS = ["TMPDIR", "TMP", "TEMP"] as const;
    const saved = KEYS.map((k) => [k, process.env[k]] as const);
    const missing = path.join(os.tmpdir(), "claudish-no-such-dir");
    for (const k of KEYS) process.env[k] = missing;
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      expect(() => handler.setRoutingConfig({ enabled: false, modelMap: {} })).not.toThrow();
    } finally {
      console.warn = realWarn;
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(warnings.join("\n")).toContain("routing log unavailable");
  });
});
