import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const root = new URL("../", import.meta.url).pathname;
const forbidden = [
  "requiresResponsesApi",
  "clampOpenAIEffortByName",
  "clampCodexEffort",
  "SEED_REJECTS",
  "isSakanaFugu",
  "isGpt51Plus",
  "isOSeries",
  "isOriginalGpt5",
  "isCodex51Plus",
  "acceptsXhigh",
  "acceptsMax",
  "isO3Model",
  "lookupModelTokenParam",
  "lookupModelEndpoint",
  "tokenParamName",
];
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory()
      ? files(path)
      : /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)
        ? [path]
        : [];
  });
}
function hits(path: string, needles: string[]): string[] {
  // Decode bytes explicitly: embedded NULs must never make a source file invisible.
  const source = new TextDecoder().decode(readFileSync(path));
  return source
    .split("\n")
    .flatMap((line, index) =>
      needles
        .filter((needle) => line.includes(needle))
        .map((needle) => `${relative(root, path)}:${index + 1}: ${needle}`)
    );
}
test("non-local production sources contain none of the deleted name rules", () => {
  const found = files(root)
    .filter((path) => relative(root, path) !== "adapters/local-adapter.ts")
    .flatMap((path) => hits(path, forbidden));
  expect(found, found.join("\n")).toEqual([]);
});
test("profiles do not select an API by model family", () => {
  const found = hits(
    join(root, "providers/provider-profiles.ts"),
    ["qwen3", "gpt-", "grok-", "minimax-", "claude-"].map((name) => `startsWith("${name}")`)
  );
  expect(found, found.join("\n")).toEqual([]);
});
test("OpenAI transport does not select Responses by codex in the name", () => {
  const found = hits(join(root, "providers/transport/openai.ts"), ['includes("codex")']);
  expect(found, found.join("\n")).toEqual([]);
});

/** The whole text is one Claude tier model id, bare or behind its vendor (`anthropic/`). */
const claudeTierModelId = /^(?:~?[\w.-]+\/)?claude-(?:opus|sonnet|haiku|fable)-\d[\w.:[\]-]*$/i;

/** Every string literal and template chunk of a source that is one such id, with its line. */
function claudeTierIds(path: string, source: string): string[] {
  // Parsing is slow: skip a source where no id follows a quote or the `}` of a template chunk.
  if (!/["'`}]\s*(?:~?[\w.-]+\/)?claude-(?:opus|sonnet|haiku|fable)-\d/i.test(source)) return [];
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    false,
    path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)) &&
      claudeTierModelId.test(node.text.trim())
    ) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
      found.push(`${relative(root, path)}:${line + 1}: ${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}
test("no production source holds a Claude tier model id as a literal", () => {
  const found = files(root)
    .filter((path) => !/(?:^|\/)test-(?:helpers|fixtures)\//.test(relative(root, path)))
    .flatMap((path) => claudeTierIds(path, new TextDecoder().decode(readFileSync(path))));
  expect(found, found.join("\n")).toEqual([]);
});
test("the Claude tier id check reads literals of every form, and nothing else", () => {
  const source = [
    'const a = "claude-sonnet-5-5";',
    "const b = 'anthropic/claude-opus-5.5';",
    "const c = `claude-haiku-4-5`;",
    'const d = "claude-fable-5[1m]";',
    "const e = `claude-sonnet-${a}`;",
    "const f = `claude-sonnet-5-${a}`;",
    "const g = `${a} claude-sonnet-5`;",
    "// claude-sonnet-5 in a comment",
    '/* "claude-sonnet-5" */',
    'const h = "use --model claude-sonnet-5 to choose it";',
    'const i = "claude-sonnet-latest";',
    "const j = /^claude-opus-5/;",
  ].join("\n");
  const lines = claudeTierIds(join(root, "sample.ts"), source).map((hit) => hit.split(":")[1]);
  expect(lines).toEqual(["1", "2", "3", "4", "6", "7"]);
});
