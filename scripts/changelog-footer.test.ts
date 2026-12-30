/**
 * The BREAKING CHANGES section prints the whole first paragraph of a commit's
 * `BREAKING CHANGE: ` footer.
 *
 * The conventional-commit parser starts a new footer at any line of the form `Word: ` or
 * `word #`, so an ordinary wrapped sentence can end the description early. The commit trailers
 * written directly under the footer must still stay out of the text.
 *
 * The commits live in a scratch repository and go through the real git-cliff, once, with this
 * repository's cliff.toml.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "..");
const GIT_CLIFF = join(REPO_ROOT, "node_modules", "git-cliff", "lib", "cli", "cli.js");

interface FooterCase {
  name: string;
  /** The full commit message. */
  message: string[];
  /** The text its breaking line must have, without the scope and the commit link. */
  expected: string;
}

const CASES: FooterCase[] = [
  {
    name: "a wrapped line that starts with 'Authorization: ' does not end the text",
    message: [
      "feat(serve)!: require a token",
      "",
      "BREAKING CHANGE: a client must send a token as",
      "Authorization: Bearer or x-api-key. Set the token variable, or",
      "use the token printed at startup.",
    ],
    expected:
      "a client must send a token as Authorization: Bearer or x-api-key. Set the token variable, or use the token printed at startup.",
  },
  {
    name: "a wrapped line that starts with 'issue #12' does not end the text",
    message: [
      "feat(config)!: reject unknown keys",
      "",
      "BREAKING CHANGE: a config file with an unknown key is refused, see",
      "issue #12 for the list of keys. Remove the key",
      "to start again.",
    ],
    expected:
      "a config file with an unknown key is refused, see issue #12 for the list of keys. Remove the key to start again.",
  },
  {
    name: "an ordinary wrapped footer is joined into one line",
    message: [
      "feat(cli)!: rename a flag",
      "",
      "The body explains the change.",
      "",
      "BREAKING CHANGE: the old flag is gone. Pass the new flag",
      "with the same value.",
    ],
    expected: "the old flag is gone. Pass the new flag with the same value.",
  },
  {
    name: "only the first paragraph of a two-paragraph footer is printed",
    message: [
      "feat(store)!: move the data file",
      "",
      "BREAKING CHANGE: the data file has a new path. Move it",
      "before the first start.",
      "",
      "This second paragraph is detail for the commit reader.",
    ],
    expected: "the data file has a new path. Move it before the first start.",
  },
  {
    name: "a 'Co-Authored-By: ' line directly below the footer is not printed",
    message: [
      "feat(api)!: drop an endpoint",
      "",
      "BREAKING CHANGE: the old endpoint answers 404. Call",
      "the new endpoint.",
      "Co-Authored-By: Someone <someone@example.com>",
    ],
    expected: "the old endpoint answers 404. Call the new endpoint.",
  },
  {
    name: "a 'Claude-Session: ' line directly below the footer is not printed",
    message: [
      "feat(log)!: change the log format",
      "",
      "BREAKING CHANGE: log lines are JSON. Update any",
      "script that reads them.",
      "Claude-Session: https://example.com/session",
    ],
    expected: "log lines are JSON. Update any script that reads them.",
  },
  {
    name: "a 'Signed-off-by: ' line directly below the footer is not printed",
    message: [
      "feat(cache)!: change the cache key",
      "",
      "BREAKING CHANGE: old cache entries are ignored. Fill",
      "the cache again.",
      "Signed-off-by: Someone <someone@example.com>",
    ],
    expected: "old cache entries are ignored. Fill the cache again.",
  },
  {
    name: "a 'Co-authored-by: ' line directly below the footer is not printed",
    message: [
      "feat(auth)!: end old sessions",
      "",
      "BREAKING CHANGE: sessions from an older version end. Log",
      "in again.",
      "Co-authored-by: Someone <someone@example.com>",
    ],
    expected: "sessions from an older version end. Log in again.",
  },
  {
    name: "a '!' commit with no footer prints its subject",
    message: ["feat(x)!: remove the old command", "", "The body is not printed."],
    expected: "remove the old command",
  },
];

const scratch = mkdtempSync(join(tmpdir(), "changelog-footer-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Nothing of the caller's git setup: no identity, signing, hooks or repository variables. */
const ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: scratch,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function run(argv: string[], cwd: string, stdin = ""): string {
  const r = Bun.spawnSync(argv, { cwd, env: { ...ENV }, stdin: Buffer.from(stdin) });
  if (r.exitCode !== 0) {
    throw new Error(`${argv.join(" ")} exited ${r.exitCode}: ${r.stderr.toString()}`);
  }
  return r.stdout.toString();
}

/** The printed text of each breaking line, keyed by the short commit id in its link. */
function breakingLines(changelog: string): Map<string, string> {
  const section = changelog.split("### ⚠ BREAKING CHANGES\n")[1]?.split("\n### ")[0] ?? "";
  const lines = new Map<string, string>();
  for (const line of section.split("\n")) {
    const m = /^\s*- (.*?)(?: \*\([^)]*\)\*)? ?\(\[`([0-9a-f]{7})`\]\(\S+\)\)\s*$/.exec(line);
    if (m) lines.set(m[2], m[1]);
  }
  return lines;
}

describe("the breaking lines of the changelog", () => {
  /** The printed text of each case's commit, by case name. */
  const printed = new Map<string, string | undefined>();

  beforeAll(() => {
    const repo = join(scratch, "repo");
    mkdirSync(repo);
    const git = (args: string[], stdin?: string) =>
      run(
        ["git", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
        repo,
        stdin
      );
    git(["init", "--quiet"]);
    const ids = CASES.map((c) => {
      git(["commit", "--quiet", "--allow-empty", "-F", "-"], `${c.message.join("\n")}\n`);
      return git(["rev-parse", "HEAD"]).slice(0, 7);
    });
    const config = join(REPO_ROOT, "cliff.toml");
    const changelog = run(
      [process.execPath, "--no-env-file", GIT_CLIFF, "--offline", "--config", config],
      repo
    );
    const lines = breakingLines(changelog);
    CASES.forEach((c, i) => printed.set(c.name, lines.get(ids[i])));
  }, 30_000);

  for (const c of CASES) {
    test(c.name, () => {
      expect(printed.get(c.name)).toBe(c.expected);
    });
  }
});

/** The `version` input of each setup-git-cliff step in `workflow`; undefined when it has none. */
function installedCliffVersions(workflow: string): unknown[] {
  const { jobs } = Bun.YAML.parse(workflow) as {
    jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>;
  };
  return Object.values(jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.uses?.startsWith("kenji-miyake/setup-git-cliff@"))
    .map((step) => step.with?.version);
}

test("the release workflow installs the git-cliff version these cases run", () => {
  const manifest = join(REPO_ROOT, "node_modules", "git-cliff", "package.json");
  const { version } = JSON.parse(readFileSync(manifest, "utf8"));
  const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  expect(installedCliffVersions(workflow)).toEqual([version]);
});
