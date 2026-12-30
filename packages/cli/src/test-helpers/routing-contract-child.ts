import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface ChildAnswer {
  exitCode: number;
  output: string;
  errors: string;
}

// Import runtime modules only inside the child, after its HOME has been isolated.
async function runChild(path: string, scenario: string, limitMs: number): Promise<ChildAnswer> {
  const home = mkdtempSync(join(tmpdir(), "routing-contract-"));
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child = Bun.spawn([process.execPath, "--no-env-file", path], {
      cwd: home,
      env: {
        HOME: home,
        PATH: process.env.PATH ?? "",
        TMPDIR: tmpdir(),
        ZDOTDIR: home,
        XDG_CONFIG_HOME: home,
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        CLAUDISH_DISABLE_KEYCHAIN: "1",
        CLAUDISH_DISABLE_OP: "1",
        CLAUDISH_DISABLE_CATALOG_WARM: "1",
        CLAUDISH_DISABLE_BUNDLED_LIST: "0",
        CLAUDISH_DYNAMIC_CATALOG_DIR: join(home, "dynamic-models-catalog"),
        CLAUDISH_DYNAMIC_CATALOG_KEY: join(home, "dynamic-models-catalog.key"),
        SCENARIO: scenario,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    timer = setTimeout(() => child?.kill(), limitMs);
    const [exitCode, output, errors] = await Promise.all([child.exited, stdout, stderr]);
    return { exitCode, output, errors };
  } finally {
    clearTimeout(timer);
    if (child?.exitCode === null) child.kill();
    await child?.exited;
    rmSync(home, { recursive: true, force: true });
  }
}

export async function runRoutingContractChild(path: string, scenario: string): Promise<void> {
  const { exitCode, output, errors } = await runChild(path, scenario, 15_000);
  expect({ exitCode, output, errors: exitCode === 0 ? "" : errors }).toEqual({
    exitCode: 0,
    output: JSON.stringify({ scenario, result: "passed" }) + "\n",
    errors: "",
  });
}

/**
 * Ask one child process several questions. It answers one JSON line for each,
 * and a question with no line (the child died first) fails with the child's stderr.
 */
export async function askChild(
  path: string,
  subject: string,
  questions: readonly string[],
  limitMs: number
): Promise<(question: string) => void> {
  const { exitCode, output, errors } = await runChild(
    path,
    `${subject}:${questions.join(",")}`,
    limitMs
  );
  const answers = new Map<string, string | null>();
  for (const line of output.split("\n").filter(Boolean)) {
    const answer = JSON.parse(line) as { question: string; error: string | null };
    answers.set(answer.question, answer.error);
  }
  return (question) => {
    const error = answers.get(question);
    if (error === null) return;
    throw new Error(error ?? `no answer (exit ${exitCode}):\n${errors}`);
  };
}
