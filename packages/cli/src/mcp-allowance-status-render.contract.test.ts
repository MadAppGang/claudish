import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ALLOWANCE_REPORT_SECTIONS } from "./auth/accounts/allowance-report-schema.js";
import { buildResponseRow } from "./auth/accounts/ledger/ledger-row.js";
import { RENDER_ANSWER_MAX_BYTES } from "./mcp/allowance-render.js";
import {
  MCP_START_HOOK_MS,
  McpServer,
  type ToolResult,
  paneOrphans,
  serverEnv,
} from "./test-helpers/contract-mcp.js";
import { type TempLayout, makeTempLayout } from "./test-helpers/contract-records.js";
import { finishStrictMcpTest } from "./test-helpers/strict-mcp.js";

const H = 3_600_000;
const T = Date.parse("2026-10-26T00:00:00Z");
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const HEADERS = [
  "schema",
  "generatedAt",
  "forecastAt",
  "provider",
  "strategy",
  "evidence",
  "unit",
  "assumption",
  "horizonHours",
  "status",
  "blockedNow",
];
type Json = Record<string, unknown>;
type Answer = {
  capabilities: string[];
  allowance: Json | null;
  reason?: string;
  sections?: string[];
  rendered?: {
    part: string;
    columns: number;
    renderedAt: string;
    styles: Json[];
    lines: unknown[][];
  };
};
let layout: TempLayout;
let server: McpServer | undefined;
let fetches: string;

function json(result: ToolResult): Answer {
  expect(result.isError).toBe(false);
  expect(result.text).not.toContain("\n");
  return JSON.parse(result.text) as Answer;
}
async function call(args: Json = {}) {
  return server!.callTool("allowance_status", args);
}
beforeAll(async () => {
  layout = makeTempLayout("allowance-render");
  server = undefined;
  fetches = join(layout.root, "blocked-fetches.jsonl");
  const configDir = join(layout.home, ".claudish");
  const accountsDir = join(layout.home, "accounts");
  mkdirSync(configDir, { recursive: true });
  const accounts = [A, B].map((id, i) => ({
    id,
    label: i ? "home" : "work",
    store: "file",
    addedAt: "2026-10-20T00:00:00Z",
  }));
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      version: "1.0.0",
      defaultProfile: "default",
      profiles: {},
      subscriptionAccounts: { "openai-codex": { generation: 1, strategy: "sticky", accounts } },
    })
  );
  mkdirSync(accountsDir, { recursive: true });
  writeFileSync(
    join(accountsDir, "state.json"),
    JSON.stringify({
      version: 1,
      providers: { "openai-codex": { active: A, accounts: {} } },
    })
  );
  const days = new Map<string, unknown[]>();
  for (const [index, account] of accounts.entries())
    for (let i = 0; i <= 36; i++) {
      const at = T - (37 - i) * H;
      const row = buildResponseRow({
        provider: "openai-codex",
        requestId: `sections-${index}-${i}`,
        attempt: 0,
        at,
        accountId: account.id,
        label: account.label,
        planClass: "pro",
        session: index
          ? "22222222-bbbb-cccc-dddd-123456789abc"
          : "11111111-aaaa-bbbb-cccc-123456789abc",
        model: "contract-model",
        reason: undefined,
        outcome: "ok",
        tokens: { input: 10000, cacheRead: 0, cacheWrite: 0, output: 0 },
        finalInput: 10000,
        usage: {
          observedAt: at,
          windows: [
            {
              slot: "secondary",
              displayId: "7d",
              lengthMinutes: 10080,
              usedFraction: 0.1 + i * 0.002,
              resetAt: T + (72 + index * 24) * H,
            },
          ],
        },
      })!;
      const day = new Date(at).toISOString().slice(0, 10);
      days.set(day, [...(days.get(day) ?? []), row]);
    }
  const rawDir = join(accountsDir, "usage/raw");
  mkdirSync(rawDir, { recursive: true });
  for (const [day, rows] of days)
    writeFileSync(
      join(rawDir, day + ".jsonl"),
      rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      { mode: 0o600 }
    );

  // Same stdio server and startup interception as the existing MCP black-box tests.
  const source = `
    import { appendFileSync } from "node:fs";
    import { homedir } from "node:os";
    if (homedir() !== process.env.HOME) throw new Error("HOME is not isolated");
    Date.now = () => ${T};
    const originalFetch = globalThis.fetch;
    const blocked = (input) => {
      appendFileSync(${JSON.stringify(fetches)}, JSON.stringify(String(input)) + "\\n");
      throw new Error("Network blocked by allowance-render test");
    };
    const intercepted = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url ?? input.href);
      if (url.protocol === "data:") return originalFetch(input, init);
      return blocked(url.href);
    };
    intercepted.preconnect = blocked;
    globalThis.fetch = intercepted;
    const { startMcpServer } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "mcp-server.ts")).href)});
    startMcpServer();
  `;
  server = await McpServer.start({
    env: serverEnv(layout, {
      CLAUDISH_ACCOUNTS_DIR: accountsDir,
      CLAUDISH_CONFIG: join(configDir, "config.json"),
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      CLAUDISH_DISABLE_OP: "1",
      CLAUDISH_DISABLE_CATALOG_WARM: "1",
      CLAUDISH_MCP_TOOLS: "all",
    }),
    cwd: layout.cwd,
    command: [process.execPath, "--no-env-file", "-e", source],
  });
}, MCP_START_HOOK_MS);
afterAll(async () => {
  await finishStrictMcpTest({
    close: async () => {
      await server?.close();
      expect(existsSync(fetches) ? readFileSync(fetches, "utf8") : "").toBe("");
    },
    orphans: () => paneOrphans(layout),
    cleanup: () => layout.cleanup(),
  });
}, 30000);

const PANEL = { part: "panel", columns: 120, appearance: "dark", session: "cx@gpt-6-astra" };

describe("allowance_status render over MCP", () => {
  test("lists the allowance-render capability", async () => {
    expect(json(await call()).capabilities).toContain("allowance-render");
  });
  test("a Codex session's panel: the header, no report section, the rendered lines, under the cap", async () => {
    const result = await call({ render: PANEL });
    const answer = json(result);
    for (const key of HEADERS) expect(answer.allowance).toHaveProperty(key);
    for (const key of ALLOWANCE_REPORT_SECTIONS) expect(answer.allowance).not.toHaveProperty(key);
    expect(answer).not.toHaveProperty("sections");
    expect(answer.rendered?.part).toBe("panel");
    expect(answer.rendered?.columns).toBe(120);
    expect(answer.rendered?.renderedAt).toBe(new Date(T).toISOString());
    const text = (answer.rendered?.lines ?? [])
      .map((line) => line.map((p) => (typeof p === "string" ? p : (p as [string])[0])).join(""))
      .join("\n");
    expect(text).toContain("ACCOUNT");
    expect(text).toContain("work");
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(RENDER_ANSWER_MAX_BYTES);
  });
  test("the row is at most one line", async () => {
    const answer = json(await call({ render: { ...PANEL, part: "row", appearance: "light" } }));
    expect(answer.rendered?.part).toBe("row");
    expect(answer.rendered?.lines.length).toBeLessThanOrEqual(1);
  });
  test("a session on another route spends no pool", async () => {
    const answer = json(await call({ render: { ...PANEL, session: "or@openai/gpt-test" } }));
    expect(answer.allowance).toBeNull();
    expect(answer.reason).toBe("this session does not spend an account pool");
    expect(answer).not.toHaveProperty("rendered");
  });
  test("a plain Claude Code session asks for the Claude pool, which has no account here", async () => {
    const { session: _, ...plain } = PANEL;
    const answer = json(await call({ render: plain }));
    expect(answer.allowance).toBeNull();
    expect(answer.reason).toBe("no account pool is configured for native-anthropic");
  });
  for (const args of [
    { render: PANEL, sections: ["burn"] },
    { render: { ...PANEL, columns: 19 } },
    { render: { ...PANEL, columns: 401 } },
    { render: { ...PANEL, part: "band" } },
    { render: { ...PANEL, appearance: "dim" } },
  ])
    test(`invalid_args for ${JSON.stringify(args)}`, async () => {
      const result = await call(args);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.text).error.code).toBe("invalid_args");
    });
  test("without render the answer is the report as before", async () => {
    const answer = json(await call({ sections: ["burn"] }));
    expect(answer).not.toHaveProperty("rendered");
    expect(answer.allowance).toHaveProperty("burn");
  });
});
