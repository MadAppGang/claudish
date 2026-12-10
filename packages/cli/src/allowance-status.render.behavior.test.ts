import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// The public dev:mcp script is the transport entry point; no handler internals are loaded here.
const repo = fileURLToPath(new URL("../../../", import.meta.url));

function reasonOf(answer: unknown): string {
  if (typeof answer !== "object" || answer === null) throw new Error("Expected an MCP answer");
  const response = answer as {
    structuredContent?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };
  return [
    response.structuredContent === undefined ? "" : JSON.stringify(response.structuredContent),
    ...(response.content ?? []).filter((part) => part.type === "text").map((part) => part.text),
  ].join("\n");
}

async function withMcp(
  poolConfigured: false | "native-anthropic" | "openai-codex",
  check: (call: (args: Record<string, unknown>) => Promise<unknown>) => Promise<void>
) {
  const home = mkdtempSync(join(tmpdir(), "claudish-render-test-"));
  const claude = join(home, ".claude");
  mkdirSync(claude);
  const config = join(home, ".claudish");
  mkdirSync(config);
  if (poolConfigured) {
    const accounts = [
      { id: "account00001", label: "Synthetic-A", store: "file", addedAt: "2026-11-30T12:00:00Z" },
      { id: "account00002", label: "Synthetic-B", store: "file", addedAt: "2026-11-30T12:00:00Z" },
    ];
    writeFileSync(
      join(config, "config.json"),
      JSON.stringify({
        subscriptionAccounts: { [poolConfigured]: { enabled: true, generation: 1, accounts } },
      })
    );
  }
  const guard = join(home, "deny-fetch.ts");
  writeFileSync(
    guard,
    `
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const protocol = URL.parse(input instanceof Request ? input.url : input)?.protocol;
      if (protocol === "http:" || protocol === "https:") {
        throw new Error("Network is disabled in this test");
      }
      return originalFetch(input, init);
    };
  `
  );
  const client = new Client({ name: "allowance-contract-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-env-file", "run", "dev:mcp"],
    cwd: repo,
    env: {
      PATH: process.env.PATH ?? "",
      BUN_OPTIONS: `--no-env-file --preload=${guard}`,
      HOME: home,
      CLAUDE_CONFIG_DIR: claude,
      CLAUDISH_DISABLE_KEYCHAIN: "1",
      CLAUDISH_DISABLE_OP: "1",
      CLAUDISH_DISABLE_CATALOG_WARM: "1",
    },
    stderr: "pipe",
  });

  try {
    await client.connect(transport, { timeout: 4_000 });
    await check((args) =>
      client.callTool({ name: "allowance_status", arguments: args }, undefined, { timeout: 2_000 })
    );
  } finally {
    try {
      await client.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
}

test("R13 R14: MCP validates render arguments and distinguishes unconfigured Claude and Codex pools", async () => {
  await withMcp(false, async (call) => {
    const valid = { part: "row", columns: 80, appearance: "light" };
    for (const args of [
      { render: { ...valid, columns: 19 } },
      { render: { ...valid, columns: 401 } },
      { render: { ...valid, columns: 80.5 } },
      { render: { ...valid, part: "meter" } },
      { render: { ...valid, appearance: "auto" } },
      { render: valid, sections: ["accounts"] },
    ]) {
      expect(reasonOf(await call(args))).toContain("invalid_args");
    }

    for (const { session, reason } of [
      { session: undefined, reason: "no account pool is configured for native-anthropic" },
      { session: "", reason: "no account pool is configured for native-anthropic" },
      {
        session: "claude-sonnet-4-6",
        reason: "no account pool is configured for native-anthropic",
      },
      {
        session: "claude@claude-sonnet-4-6",
        reason: "no account pool is configured for native-anthropic",
      },
      { session: "cx@gpt-test", reason: "no account pool is configured for openai-codex" },
      { session: "codex@gpt-test", reason: "no account pool is configured for openai-codex" },
      { session: "ollama@local-test", reason: "this session does not spend an account pool" },
    ]) {
      const answer = reasonOf(await call({ render: { ...valid, session } }));
      expect(answer).toContain(reason);
      expect(answer).toMatch(/"allowance"\s*:\s*null/u);
      expect(answer).toContain("allowance-render");
      expect(answer).toContain("contract_version");
    }
  });
}, 12_000);

function answerBody(answer: unknown): Record<string, unknown> {
  const result = answer as {
    structuredContent?: Record<string, unknown>;
    content?: { type: string; text?: string }[];
  };
  if (result.structuredContent?.rendered) return result.structuredContent;
  const part = result.content?.find((entry) => entry.type === "text");
  if (!part?.text) throw new Error("Expected a JSON response body in the MCP answer");
  return JSON.parse(part.text) as Record<string, unknown>;
}

test("R5 R13 R14: a plain session gets Claude's rendered panel and row without inventing usage", async () => {
  await withMcp("native-anthropic", async (call) => {
    const panel = answerBody(
      await call({ render: { part: "panel", columns: 400, appearance: "light" } })
    );
    const rendered = panel.rendered as {
      part: string;
      columns: number;
      renderedAt: string;
      styles: { fg?: string }[];
      lines: (string | [string, number])[][];
    };
    expect(rendered).toMatchObject({ part: "panel", columns: 400 });
    expect(Number.isFinite(Date.parse(rendered.renderedAt))).toBe(true);
    expect(rendered.lines).toHaveLength(1);
    const [notice] = rendered.lines[0] ?? [];
    if (!Array.isArray(notice))
      throw new Error("Expected a styled notice for insufficient evidence");
    expect(notice[0]).toBe("Not enough usage recorded yet");
    expect(rendered.styles[notice[1]]?.fg).toBe("#4B5068");
    expect(Buffer.byteLength(JSON.stringify(panel))).toBeLessThanOrEqual(24_000);

    const row = answerBody(
      await call({ render: { part: "row", columns: 20, appearance: "dark" } })
    );
    expect(row.rendered).toMatchObject({ part: "row", columns: 20, lines: [] });
    expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThanOrEqual(24_000);
  });
}, 12_000);

test("R13 R14: both Codex session shortcuts render the configured Codex pool", async () => {
  await withMcp("openai-codex", async (call) => {
    const render = { part: "panel", columns: 400, appearance: "dark" };
    const plain = reasonOf(await call({ render }));
    expect(plain).toContain("no account pool is configured for native-anthropic");
    for (const session of ["cx@gpt-test", "codex@gpt-test"]) {
      const answer = answerBody(await call({ render: { ...render, session } }));
      expect(answer.rendered).toMatchObject({ part: "panel", columns: 400 });
      expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(24_000);
    }
  });
}, 12_000);
