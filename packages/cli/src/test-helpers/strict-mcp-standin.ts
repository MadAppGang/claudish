/**
 * A stand-in for an MCP server child that never answers a request. The first argument is what
 * it does:
 *
 * - `silent` only stays alive, and exits 0 once its stdin ends;
 * - `sigterm` also exits 143 on SIGTERM, as a started server does;
 * - `exit-3` exits 3 once its stdin ends;
 * - `outlives-stdin` exits 143 on SIGTERM and stays alive after its stdin ends;
 * - `exit-holding-stderr` exits 0 on the first byte of stdin, leaving a descendant that keeps
 *   the stand-in's stderr open for the number of ms in the third argument.
 *
 * The second argument is a file it creates once its handlers are installed and its stderr
 * marker is written. A descendant's pid is written to that path plus `.descendant`.
 */

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

/** What every stand-in writes to stderr before it goes silent. */
export const STANDIN_STDERR_MARKER = "stand-in child started";

if (import.meta.main) {
  const [mode, readyFile, holdMs] = process.argv.slice(2);
  if (mode === "sigterm" || mode === "outlives-stdin") {
    process.on("SIGTERM", () => process.exit(143));
  }
  if (mode === "exit-holding-stderr") {
    const descendant = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${Number(holdMs)})`], {
      stdio: ["ignore", "ignore", "inherit"],
      detached: true,
      // The timer needs nothing from the environment, and an explicit env keeps the claudish
      // session-identity variables out of a process that outlives the stand-in.
      env: { PATH: process.env.PATH ?? "" },
    });
    descendant.unref();
    if (readyFile) writeFileSync(`${readyFile}.descendant`, String(descendant.pid));
    process.stdin.on("data", () => process.exit(0));
  } else {
    process.stdin.on("data", () => {});
  }
  if (mode === "outlives-stdin") {
    setInterval(() => {}, 1_000);
  } else {
    process.stdin.on("end", () => process.exit(mode === "exit-3" ? 3 : 0));
  }
  process.stderr.write(STANDIN_STDERR_MARKER + "\n");
  if (readyFile) writeFileSync(readyFile, "ready");
}
