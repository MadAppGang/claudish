import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import manifest from "./switch-rule-manifest.json";

const src = resolve(import.meta.dir, "../..");
const repo = resolve(src, "../../..");
const manifestPath = "packages/cli/src/auth/accounts/switch-rule-manifest.json";
const settingsPath = ".claude/settings.json";
const settingsSources = [settingsPath, ".claude/profiles.json"];
const protectedFiles = [...Object.keys(manifest.sha256), manifestPath, ...settingsSources];

// Activated at install, with the permission rules and the CLAUDE.md text, once Jack approves the
// manifest's values; until then the protected files are still being edited.
test.todo("switching rule and its guards match the approved SHA-256 values", () => {
  for (const name of [
    "policy.ts",
    "types.ts",
    "switch-rule.ts",
    "one-switch-rule.test.ts",
    "switch-rule-guard.test.ts",
    "switch-rule-equivalence.test.ts",
  ])
    expect(Object.keys(manifest.sha256)).toContain(`packages/cli/src/auth/accounts/${name}`);
  for (const [file, hash] of Object.entries(manifest.sha256)) {
    expect(
      createHash("sha256")
        .update(readFileSync(resolve(repo, file)))
        .digest("hex"),
      file
    ).toBe(hash);
  }
});

// Activated at install, with the manifest: the ask rules are not in .claude/settings.json yet.
test.todo("every protected file requires approval for file edits in every profile", () => {
  const json = (name: string) => JSON.parse(readFileSync(resolve(repo, name), "utf8"));
  const required = protectedFiles.map((file) => `Edit(/${file})`);
  const profiles: Record<string, { settings: { permissions?: { ask?: string[] } } }> = json(
    settingsSources[1]!
  ).profiles;
  for (const settings of [json(settingsPath), ...Object.values(profiles).map((p) => p.settings)]) {
    for (const rule of required) expect(settings.permissions?.ask, rule).toContain(rule);
  }
});

const K = ts.SyntaxKind;
const reading = 1;
const configured = 2;
const canonical = 4;
const defaultValue = 8;
const fields = new Map<string, number>([
  ...["usedFraction", "used", "remaining", "utilization"].map((s) => [s, reading] as const),
  ...["switchAt", "switchAtByWindow", "maxUsageByWindow", "threshold"].map(
    (s) => [s, configured] as const
  ),
  ...["DEFAULT_SWITCH_AT", "DEFAULT_SWITCH_AT", "defaultSwitchAtFor"].map(
    (s) => [s, defaultValue] as const
  ),
]);
const display = /^(?:allowance-panel|picker|accounts-cli\/views)\//;
const forbiddenModule = /^auth\/accounts\/(?:policy$|claude-follow[^/]*$|allowance\/strategies\/)/;
const operators = new Set<ts.SyntaxKind>([
  K.GreaterThanToken,
  K.GreaterThanEqualsToken,
  K.LessThanToken,
  K.LessThanEqualsToken,
  K.EqualsEqualsToken,
  K.EqualsEqualsEqualsToken,
]);

/**
 * Parse each candidate file once (`ts.createSourceFile`, no program, no type checker) and resolve
 * names through a file's own declarations, its imports and the re-export chain of local modules.
 * The checker was the cost: building a program over every production file took ~15–28 s.
 */
function violations(sources: Map<string, string>) {
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (path: string): ts.SourceFile | undefined => {
    const hit = parsed.get(path);
    if (hit) return hit;
    const text = sources.get(path);
    if (text === undefined) return undefined;
    const kind = path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
    parsed.set(path, file);
    return file;
  };
  /** A relative module specifier → the source path it names; undefined outside `sources`. */
  const moduleOf = (from: string, spec: string): string | undefined => {
    if (!spec.startsWith(".")) return undefined;
    const base = relative(src, resolve(dirname(resolve(src, from)), spec)).replace(
      /\.[cm]?[jt]sx?$/,
      ""
    );
    for (const suffix of [
      ".ts",
      ".tsx",
      ".mts",
      ".cts",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      "/index.ts",
    ])
      if (sources.has(base + suffix)) return base + suffix;
    return undefined;
  };

  type Decl = { file: string; name: string; node?: ts.Node };
  type Scope = {
    /** local declarations by name: variables, binding elements, functions */
    locals: Map<string, ts.Node[]>;
    /** imported local name → the module and the name it exports */
    imports: Map<string, { module: string; name: string }>;
    /** exported name → a local name, or a module and its exported name */
    exports: Map<string, { local: string } | { module: string; name: string }>;
    stars: string[];
  };
  const scopes = new Map<string, Scope>();
  const scopeOf = (path: string): Scope | undefined => {
    const cached = scopes.get(path);
    if (cached) return cached;
    const file = parse(path);
    if (!file) return undefined;
    const scope: Scope = { locals: new Map(), imports: new Map(), exports: new Map(), stars: [] };
    const add = (name: string, node: ts.Node) =>
      scope.locals.set(name, [...(scope.locals.get(name) ?? []), node]);
    const exported = (n: ts.Node) =>
      ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === K.ExportKeyword);
    const walk = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) add(n.name.text, n);
      else if (ts.isBindingElement(n) && ts.isIdentifier(n.name)) add(n.name.text, n);
      else if (ts.isFunctionDeclaration(n) && n.name) add(n.name.text, n);
      ts.forEachChild(n, walk);
    };
    walk(file);
    for (const stmt of file.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const module = moduleOf(path, stmt.moduleSpecifier.text);
        const named = stmt.importClause?.namedBindings;
        if (module && named && ts.isNamedImports(named))
          for (const e of named.elements)
            scope.imports.set(e.name.text, { module, name: (e.propertyName ?? e.name).text });
      } else if (ts.isExportDeclaration(stmt)) {
        const module =
          stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)
            ? moduleOf(path, stmt.moduleSpecifier.text)
            : undefined;
        if (!stmt.exportClause && module) scope.stars.push(module);
        else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause))
          for (const e of stmt.exportClause.elements) {
            const from = (e.propertyName ?? e.name).text;
            if (module) scope.exports.set(e.name.text, { module, name: from });
            else if (!stmt.moduleSpecifier) scope.exports.set(e.name.text, { local: from });
          }
      } else if (exported(stmt)) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name)
          scope.exports.set(stmt.name.text, { local: stmt.name.text });
        else if (ts.isVariableStatement(stmt))
          for (const d of stmt.declarationList.declarations)
            if (ts.isIdentifier(d.name)) scope.exports.set(d.name.text, { local: d.name.text });
      }
    }
    scopes.set(path, scope);
    return scope;
  };
  /** Where `name`, as `path` sees it, is declared: through its imports and re-exports. */
  /** Which modules a resolution may parse: all, or (for a value's flags) only those that can add one. */
  type Gate = (path: string, name: string) => boolean;
  const anyModule: Gate = () => true;
  const resolveName = (
    path: string,
    name: string,
    seen = new Set<string>(),
    gate: Gate = anyModule
  ): Decl | undefined => {
    const key = `${path}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const scope = scopeOf(path);
    if (!scope) return undefined;
    const local = scope.locals.get(name)?.[0];
    if (local) return { file: path, name, node: local };
    const imported = scope.imports.get(name);
    if (imported)
      return (
        resolveExport(imported.module, imported.name, seen, gate) ?? {
          file: imported.module,
          name: imported.name,
        }
      );
    return undefined;
  };
  const resolveExport = (
    path: string,
    name: string,
    seen: Set<string>,
    gate: Gate = anyModule
  ): Decl | undefined => {
    // A module that never names `name` cannot declare or re-export it (bar `export *`): not parsed.
    if (!tokensOf(path).has(name) && !sources.get(path)?.includes("export *")) return undefined;
    if (!gate(path, name)) return undefined;
    const scope = scopeOf(path);
    if (!scope) return undefined;
    const e = scope.exports.get(name);
    if (e && "local" in e)
      return resolveName(path, e.local, seen, gate) ?? { file: path, name: e.local };
    if (e) return resolveExport(e.module, e.name, seen, gate) ?? { file: e.module, name: e.name };
    for (const star of scope.stars) {
      const hit = resolveExport(star, name, seen, gate);
      if (hit) return hit;
    }
    return undefined;
  };
  const declOf = (id: ts.Identifier, gate: Gate = anyModule): Decl | undefined =>
    resolveName(id.getSourceFile().fileName, id.text, new Set(), gate);
  /**
   * A value's flags can come from another module only through a rule reader it names, or a
   * declaration over a switch-at value there (a reading's own name is known without parsing): only
   * a module that names a switch-at word is parsed for them.
   */
  const readers = new Set(["thresholdFor", "switchAtOf", "defaultSwitchAtFor"]);
  /** Does the module re-export from another (`export { … } from`, `export * from`)? */
  const reexports = (path: string) =>
    /\bexport\s*(?:type\s*)?(?:\*|\{[^}]*\})\s*from\b/u.test(sources.get(path) ?? "");
  const valueGate: Gate = (path, name) => readers.has(name) || hasThresholdWord(path);

  const errors: string[] = [];
  const cache = new Map<ts.Node, number>();
  function flags(n: ts.Node | undefined): number {
    if (!n) return 0;
    if (ts.isNumericLiteral(n) && Number(n.text) === 0.99) return defaultValue;
    const cached = cache.get(n);
    if (cached !== undefined) return cached;
    cache.set(n, 0);
    let result = 0;
    if (ts.isIdentifier(n)) {
      result = fields.get(n.text) ?? 0;
      if (result) {
        cache.set(n, result);
        return result;
      }
      const d = declOf(n, valueGate);
      result |= fields.get(d?.name ?? "") ?? 0;
      const node = d?.node;
      if (node && ts.isVariableDeclaration(node)) result |= flags(node.initializer);
      if (node && ts.isBindingElement(node)) result |= flags(node.propertyName);
    } else if (ts.isPropertyAccessExpression(n))
      result = fields.get(n.name.text) ?? flags(n.expression);
    else if (ts.isElementAccessExpression(n))
      result =
        flags(n.expression) |
        (ts.isStringLiteralLike(n.argumentExpression)
          ? (fields.get(n.argumentExpression.text) ?? 0)
          : 0);
    else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      // A named rule reader needs resolution; a local arrow function can also wrap one.
      const d = ts.isIdentifier(callee)
        ? declOf(callee, valueGate)
        : ts.isPropertyAccessExpression(callee) &&
            ["thresholdFor", "switchAtOf", "defaultSwitchAtFor"].includes(callee.name.text) &&
            ts.isIdentifier(callee.expression)
          ? (() => {
              // `ns.thresholdFor`: a namespace import names the module.
              const ns = callee.expression as ts.Identifier;
              const file = ns.getSourceFile();
              for (const stmt of file.statements)
                if (
                  ts.isImportDeclaration(stmt) &&
                  stmt.importClause?.namedBindings &&
                  ts.isNamespaceImport(stmt.importClause.namedBindings) &&
                  stmt.importClause.namedBindings.name.text === ns.text &&
                  ts.isStringLiteralLike(stmt.moduleSpecifier)
                ) {
                  const module = moduleOf(file.fileName, stmt.moduleSpecifier.text);
                  return module ? resolveExport(module, callee.name.text, new Set()) : undefined;
                }
              return undefined;
            })()
          : undefined;
      if (
        (d?.file === "auth/accounts/policy.ts" && d.name === "thresholdFor") ||
        (d?.file === "auth/accounts/allowance/request.ts" && d.name === "switchAtOf")
      )
        result = canonical;
      if (d?.file === "auth/accounts/types.ts" && d.name === "defaultSwitchAtFor")
        result = defaultValue;
      const node = d?.node;
      if (
        node &&
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isArrowFunction(node.initializer)
      )
        result |= flags(node.initializer.body);
    } else if (
      ts.isBinaryExpression(n) &&
      !operators.has(n.operatorToken.kind) &&
      n.operatorToken.kind !== K.ExclamationEqualsEqualsToken
    )
      result = flags(n.left) | flags(n.right);
    else if (ts.isAsExpression(n) || ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n))
      result = flags(n.expression);
    cache.set(n, result);
    return result;
  }

  // The names `selectAccount` travels under: every import or export alias of it.
  const selectionNames = new Set(["selectAccount"]);
  const mentionsSelection = (text: string) => [...selectionNames].some((k) => text.includes(k));
  const thresholdWords = [...fields.keys()]
    .filter((k) => fields.get(k) !== reading)
    .concat("thresholdFor", "switchAtOf", "0.99");
  // Cheap rejection only, by tokens and never by comments or strings: the scanner reads a file's
  // identifiers and numbers without building a tree, so only files that can hold a violation are
  // parsed. A string literal still counts (`row["switchAt"]` is an element access).
  const tokens = new Map<string, Set<string>>();
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true);
  const tokensOf = (path: string): Set<string> => {
    const hit = tokens.get(path);
    if (hit) return hit;
    const out = new Set<string>();
    scanner.setText(sources.get(path)!);
    scanner.setLanguageVariant(
      path.endsWith("x") ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard
    );
    // A `}` closes either a block or a template's `${…}`: a stack tells which, so the scanner
    // re-reads the template's rest instead of scanning its text as code.
    const braces: boolean[] = [];
    for (let t = scanner.scan(); t !== K.EndOfFileToken; t = scanner.scan()) {
      if (t === K.TemplateHead) braces.push(true);
      else if (t === K.OpenBraceToken) braces.push(false);
      else if (t === K.CloseBraceToken && braces.pop() === true) {
        t = scanner.reScanTemplateToken(false);
        if (t === K.TemplateMiddle) braces.push(true);
      } else if (t === K.SlashToken || t === K.SlashEqualsToken) {
        // A regular expression where an expression starts; a division otherwise.
        const before = scanner.getTokenFullStart();
        const prev = sources
          .get(path)!
          .slice(Math.max(0, before - 1), before)
          .trimEnd();
        if (prev === "" || /[(,=:[!&|?{};]$/.test(prev)) t = scanner.reScanSlashToken();
      }
      if (t === K.Identifier || t === K.NumericLiteral || t === K.StringLiteral)
        out.add(scanner.getTokenValue());
    }
    tokens.set(path, out);
    return out;
  };
  const hasThresholdWord = (path: string) => {
    const seen = tokensOf(path);
    return thresholdWords.some((k) => seen.has(k)) || seen.has("0.99");
  };
  let previous: number;
  do {
    previous = selectionNames.size;
    for (const path of sources.keys()) {
      if (!mentionsSelection(sources.get(path)!)) continue;
      const file = parse(path)!;
      for (const stmt of file.statements) {
        const named = ts.isImportDeclaration(stmt)
          ? stmt.importClause?.namedBindings
          : ts.isExportDeclaration(stmt)
            ? stmt.exportClause
            : undefined;
        if (named && (ts.isNamedImports(named) || ts.isNamedExports(named)))
          for (const e of named.elements)
            if (selectionNames.has((e.propertyName ?? e.name).text))
              selectionNames.add(e.name.text);
      }
    }
  } while (previous !== selectionNames.size);

  const forbidden = (target: string | undefined) =>
    target !== undefined && forbiddenModule.test(target.replace(/\.[cm]?[jt]sx?$/, ""));
  // A display file with no switch-at word and no selection name can break only the import rule:
  // its imports are read by the scanner (`ts.preProcessFile`: static, dynamic and `require`), and
  // it is parsed only when it imports from a module that re-exports (the named-import check).
  const candidates = [...sources.keys()].filter((path) => {
    const text = sources.get(path)!;
    const deep =
      (thresholdWords.some((k) => text.includes(k)) && hasThresholdWord(path)) ||
      mentionsSelection(text);
    if (deep) return true;
    if (!display.test(path)) return false;
    const imports = ts.preProcessFile(text, true, true).importedFiles;
    const viaReexport = imports.some((spec) => {
      const module = moduleOf(path, spec.fileName);
      return module !== undefined && !forbidden(module) && reexports(module);
    });
    // Parsed and visited: the visit checks every import itself.
    if (viaReexport) return true;
    for (const spec of imports) {
      const target = relative(src, resolve(dirname(resolve(src, path)), spec.fileName));
      if (spec.fileName.startsWith(".") && forbidden(target)) {
        const line = text.slice(0, spec.pos).split("\n").length;
        errors.push(`${path}:${line}: display imports a switching module`);
      }
    }
    return false;
  });

  for (const path of candidates) {
    const file = parse(path)!;
    // Cheap rejection only; source text never decides whether a node violates the rule.
    const inspectThresholds = hasThresholdWord(path);
    const issue = (n: ts.Node, reason: string) =>
      errors.push(
        `${path}:${file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1}: ${reason}`
      );
    function visit(n: ts.Node) {
      if (
        ts.isIdentifier(n) &&
        selectionNames.has(n.text) &&
        !ts.isImportSpecifier(n.parent) &&
        !ts.isExportSpecifier(n.parent) &&
        !manifest.selectionCallers.includes(path)
      ) {
        if (declOf(n)?.file === "auth/accounts/policy.ts")
          issue(n, "selectAccount belongs to the switching rule");
      }
      if (display.test(path)) {
        const spec =
          ts.isImportDeclaration(n) || ts.isExportDeclaration(n)
            ? n.moduleSpecifier
            : ts.isCallExpression(n) &&
                (n.expression.kind === K.ImportKeyword ||
                  (ts.isIdentifier(n.expression) && n.expression.text === "require"))
              ? n.arguments[0]
              : undefined;
        if (
          spec &&
          ts.isStringLiteralLike(spec) &&
          forbidden(relative(src, resolve(dirname(resolve(src, path)), spec.text)))
        )
          issue(spec, "display imports a switching module");
        if (ts.isImportSpecifier(n) && ts.isImportDeclaration(n.parent.parent.parent)) {
          const direct = n.parent.parent.parent.moduleSpecifier;
          const module = ts.isStringLiteralLike(direct) ? moduleOf(path, direct.text) : undefined;
          // A module with no `export … from` declares what it exports itself: its own path decides,
          // and it is not parsed.
          const d =
            module && !forbidden(module) && reexports(module)
              ? resolveExport(module, (n.propertyName ?? n.name).text, new Set())
              : undefined;
          if (d && forbidden(d.file) && !forbidden(module)) {
            issue(n, "display imports a re-export from a switching module");
          }
        }
      }
      if (
        inspectThresholds &&
        !manifest.thresholdOwners.includes(path) &&
        (ts.isBinaryExpression(n) || ts.isConditionalExpression(n))
      ) {
        const ternary = ts.isConditionalExpression(n);
        const op = ternary ? K.QuestionToken : n.operatorToken.kind;
        if (
          ternary ||
          op === K.QuestionQuestionToken ||
          op === K.BarBarToken ||
          operators.has(op)
        ) {
          const a = ternary ? n.whenTrue : n.left;
          const b = ternary ? n.whenFalse : n.right;
          const l = flags(a);
          const r = flags(b);
          const at = configured | canonical | defaultValue;
          if (operators.has(op)) {
            const limit = l & reading ? r : r & reading ? l : 0;
            if (limit & at && !(limit & canonical && manifest.canonicalComparisons.includes(path)))
              issue(n, "usage compared against a switch-at outside the rule");
          } else if (
            manifest.providerDefaultCallers.includes(path) &&
            r === defaultValue &&
            !ts.isNumericLiteral(b)
          ) {
            // Supplying the provider's canonical default does not choose between window limits.
          } else if ((l & at && r & at) || (l & (configured | canonical) && ts.isNumericLiteral(b)))
            issue(n, "switch-at precedence outside policy.ts");
        }
      }
      ts.forEachChild(n, visit);
    }
    visit(file);
  }
  // Each file's issues in source order, files in path order, whichever path found them.
  const at = (e: string) => {
    const [path, line] = e.split(":");
    return { path: path!, line: Number(line) };
  };
  return errors.sort((a, b) => {
    const x = at(a);
    const y = at(b);
    return x.path < y.path ? -1 : x.path > y.path ? 1 : x.line - y.line;
  });
}

const productionFiles = () =>
  new Map(
    [...new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}").scanSync(src)]
      .filter((p) => !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(p))
      .sort()
      .map((p) => [p, readFileSync(resolve(src, p), "utf8")])
  );

test("only the switching rule chooses; displays do not import it", () => {
  expect(violations(productionFiles())).toEqual([]);
});

test("the guard rejects a forbidden call added to an in-memory source copy", () => {
  const policy = "auth/accounts/policy.ts";
  const consumer = "picker/field-layout.ts";
  const original = readFileSync(resolve(src, consumer), "utf8");
  const files = new Map([
    [policy, readFileSync(resolve(src, policy), "utf8")],
    [consumer, original],
  ]);
  expect(violations(files)).toEqual([]);
  const line = original.split("\n").length;
  files.set(
    consumer,
    `${original}import {selectAccount as choose} from '../auth/accounts/policy.js';\nchoose([], {});\nconst {usedFraction: usedNow} = row;\nconst cap = row.maxUsageByWindow[slot] ?? cfg.switchAt;\nif (cap <= usedNow) move();`
  );
  expect(violations(files)).toEqual([
    `${consumer}:${line}: display imports a switching module`,
    `${consumer}:${line + 1}: selectAccount belongs to the switching rule`,
    `${consumer}:${line + 3}: switch-at precedence outside policy.ts`,
    `${consumer}:${line + 4}: usage compared against a switch-at outside the rule`,
  ]);
});
