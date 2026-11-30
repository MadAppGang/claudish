/**
 * Compares the installed Claude Code with the facts claudish depends on
 * (`packages/cli/src/auth/claude-code-facts.ts`) and prints each fact it does not
 * carry, by name. It reads the binary as data: it starts no process of it, calls
 * no server and touches no login.
 *
 * Usage:
 *   bun scripts/recheck-claude-facts.ts [--bin <claude binary>] [--print-locks]
 * Without `--bin`: the binary the launcher would run (`CLAUDE_PATH` first).
 * `--print-locks` also prints the hash of each lock window and the occurrence
 * counts, the values a newly measured version is recorded with.
 * Exit 0 when every fact matches, 1 on a mismatch or an unreadable binary, 2 on a
 * usage error.
 */

import { readFileSync, realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  checkClaudeCodeFacts,
  readClaudeCodeLocks,
} from "../packages/cli/src/auth/claude-code-facts-check.js";
import {
  CLAUDE_CODE_LOCK_FACTS,
  CLAUDE_CODE_STATIC_FACTS_VERSION,
} from "../packages/cli/src/auth/claude-code-facts.js";
import { findClaudeBinary } from "../packages/cli/src/claude-runner.js";

const USAGE = "usage: bun scripts/recheck-claude-facts.ts [--bin <claude binary>] [--print-locks]";

function readArgs(): { bin?: string; printLocks: boolean } | null {
  try {
    const { values } = parseArgs({
      options: { bin: { type: "string" }, "print-locks": { type: "boolean" } },
    });
    if (values.bin === "") return null;
    return { bin: values.bin, printLocks: values["print-locks"] === true };
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const args = readArgs();
  if (args === null) {
    console.error(USAGE);
    return 2;
  }
  const found = args.bin ?? (await findClaudeBinary(process.env));
  if (found === null) {
    console.error("Claude Code was not found.");
    return 1;
  }

  let binary: string;
  let text: string;
  try {
    binary = realpathSync(found);
    text = readFileSync(binary).toString("latin1");
  } catch (error) {
    console.error(`${found} could not be read: ${error instanceof Error ? error.message : error}`);
    return 1;
  }

  console.log(`binary: ${binary}`);
  console.log(
    `facts: read from ${CLAUDE_CODE_STATIC_FACTS_VERSION}; lock behaviour observed on ${CLAUDE_CODE_LOCK_FACTS.liveVersion}`
  );
  if (args.printLocks) console.log(JSON.stringify(readClaudeCodeLocks(text), null, 2));

  const mismatches = checkClaudeCodeFacts(text);
  for (const { group, name, expected } of mismatches) {
    console.log(`MISMATCH ${group}: ${name} (expected ${expected})`);
  }
  console.log(mismatches.length === 0 ? "every fact matches" : `${mismatches.length} mismatch(es)`);
  return mismatches.length === 0 ? 0 : 1;
}

process.exit(await main());
