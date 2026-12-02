#!/usr/bin/env bun
/**
 * Publish the npm package in the given directory, with provenance.
 *
 * Exit 0 when the publish succeeds, or when npm answers that this version is already published
 * (a rerun of the release job). Exit 1 on every other failure, so a package that did not publish
 * (a provenance error, a staged version, an auth error) fails the release step instead of
 * leaving an install that silently lacks it.
 *
 * One provenance error is tried again: the transparency log's 409 "an equivalent entry already
 * exists", which a publish can meet when an earlier write of the same entry reached the log. Before
 * each new attempt npm is asked whether it serves the version: served ends with exit 0 and no
 * publish, not served waits and publishes again, and any other answer fails the step. After
 * PUBLISH_ATTEMPTS publishes the step fails.
 *
 * Usage: bun scripts/publish-npm-package.ts <package-dir>
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ALREADY_PUBLISHED = "cannot publish over the previously published versions";
const DUPLICATE_TLOG_ENTRY = [
  "TLOG_CREATE_ENTRY_ERROR",
  "(409)",
  "an equivalent entry already exists",
] as const;

export const PUBLISH_ATTEMPTS = 3;
const RETRY_WAIT_MS = 15_000;

export interface PublishAnswer {
  exitCode: number;
  stderr: string;
}

/** Whether npm serves the package's version: `unknown` is any answer that is not plainly one of the two. */
export type Served = "served" | "absent" | "unknown";

export interface PublishDeps {
  publish(): PublishAnswer;
  served(): Served;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

/**
 * What `npm view <name>@<version> version` says about `version`: the version on stdout with exit
 * 0 is served, npm's `code E404` is absent, and every other answer is unknown.
 */
export function servedFromView(
  exitCode: number,
  stdout: string,
  stderr: string,
  version: string
): Served {
  if (exitCode === 0 && stdout.trim() === version) return "served";
  if (/^npm error code E404$/m.test(stderr)) return "absent";
  return "unknown";
}

function isDuplicateTlogEntry(stderr: string): boolean {
  return DUPLICATE_TLOG_ENTRY.every((marker) => stderr.includes(marker));
}

/** Publishes the package in `dir` and answers the exit code of the release step. */
export async function publishPackage(dir: string, deps: PublishDeps): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const r = deps.publish();
    if (r.exitCode === 0) return 0;
    if (r.stderr.includes(ALREADY_PUBLISHED)) {
      deps.log(`${dir}: this version is already published; nothing to do`);
      return 0;
    }
    if (!isDuplicateTlogEntry(r.stderr) || attempt >= PUBLISH_ATTEMPTS) {
      deps.log(`${dir}: npm publish failed (exit ${r.exitCode})`);
      return 1;
    }
    const served = deps.served();
    if (served === "served") {
      deps.log(`${dir}: npm already serves this version; not publishing it again`);
      return 0;
    }
    if (served === "unknown") {
      deps.log(`${dir}: npm publish failed, and npm did not say whether it serves this version`);
      return 1;
    }
    deps.log(
      `${dir}: duplicate transparency-log entry and npm does not serve this version; publishing again (attempt ${attempt + 1} of ${PUBLISH_ATTEMPTS})`
    );
    await deps.sleep(RETRY_WAIT_MS);
  }
}

function npmDeps(dir: string): PublishDeps {
  return {
    publish: () => {
      const r = Bun.spawnSync(["npm", "publish", "--access", "public", "--provenance"], {
        cwd: dir,
        env: process.env,
        stdout: "inherit",
        stderr: "pipe",
      });
      const stderr = r.stderr.toString();
      process.stderr.write(stderr);
      return { exitCode: r.exitCode ?? 1, stderr };
    },
    served: () => {
      let pkg: { name: string; version: string };
      try {
        pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      } catch {
        return "unknown";
      }
      const r = Bun.spawnSync(["npm", "view", `${pkg.name}@${pkg.version}`, "version"], {
        cwd: dir,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      return servedFromView(r.exitCode ?? 1, r.stdout.toString(), r.stderr.toString(), pkg.version);
    },
    sleep: (ms) => Bun.sleep(ms),
    log: (line) => console.error(line),
  };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: publish-npm-package.ts <package-dir>");
    process.exit(2);
  }
  process.exit(await publishPackage(dir, npmDeps(dir)));
}
