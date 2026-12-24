import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".nuxt", ".turbo", ".cache",
  "coverage", "out", "storybook-static", ".storybook-out", "__snapshots__",
]);

const TEST_FILE_REGEX = /(?:^|\/)(?:__tests__|tests?|spec)\/.*\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const CSS_FILE_REF_REGEX = /(?:^|[\s/'"`\\])([A-Za-z0-9_.-]+\.(?:css|scss|sass|less))(?:\?raw)?(?:$|[\s'"`?])/i;
const CSS_CLASS_OR_TOKEN_PATTERN =
  /(?:--[a-z][a-z0-9_-]{2,}|\\\.[a-z_][a-z0-9_-]+|\b(?:bg|text|border|ring|outline|fill|stroke|shadow|rounded)-[a-z0-9_-]+|className\s*=|@keyframes\b)/i;

async function collectTestFiles(root, currentDir, out) {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      await collectTestFiles(root, full, out);
    } else if (entry.isFile() && TEST_FILE_REGEX.test(rel)) {
      out.push(rel);
    }
  }
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getCalleeName(expr) {
  if (!expr) return "";
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const left = getCalleeName(expr.expression);
    return left ? `${left}.${expr.name.text}` : expr.name.text;
  }
  return "";
}

function extractLiteralsFromSubtree(node, out) {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push({ kind: "string", text: node.text, node });
    return;
  }
  if (ts.isRegularExpressionLiteral(node)) {
    out.push({ kind: "regex", text: node.text, node });
    return;
  }
  if (ts.isTemplateExpression(node)) {
    if (node.head.text) out.push({ kind: "string", text: node.head.text, node: node.head });
    for (const span of node.templateSpans) {
      extractLiteralsFromSubtree(span.expression, out);
      if (span.literal.text) out.push({ kind: "string", text: span.literal.text, node: span.literal });
    }
    return;
  }
  ts.forEachChild(node, (child) => extractLiteralsFromSubtree(child, out));
}

export function analyzeTestFileForFragility(relPath, text, options = {}) {
  const targetCssBasenames = new Set(
    (options.targetCssFiles ?? []).map((f) => path.posix.basename(String(f).replace(/\\/g, "/")).toLowerCase())
  );
  const targetTokens = (options.targetTokens ?? []).map((t) => String(t).trim()).filter(Boolean);
  const targetClasses = (options.targetClassNames ?? []).map((c) => String(c).trim()).filter(Boolean);

  const ext = relPath.split(".").pop()?.toLowerCase() ?? "ts";
  const scriptKind =
    ext === "tsx" ? ts.ScriptKind.TSX :
    ext === "jsx" ? ts.ScriptKind.JSX :
    ext === "ts" || ext === "mts" || ext === "cts" ? ts.ScriptKind.TS :
    ts.ScriptKind.JS;

  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKind);

  const readSignals = [];
  const cssFileRefs = [];
  const assertionHits = [];
  const matchedTargets = new Set();

  const walk = (node) => {
    // 1. ?raw stylesheet or source imports (e.g. import themeCss from "./theme.css?raw")
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (/\?raw(?:&|$)/i.test(spec)) {
        const line = getLine(sf, node);
        readSignals.push({ kind: "raw-import", line, evidence: node.getText(sf).split("\n")[0].trim(), target: spec });
        const cssMatch = spec.match(CSS_FILE_REF_REGEX);
        if (cssMatch) {
          cssFileRefs.push({ file: cssMatch[1], line });
          matchedTargets.add(cssMatch[1]);
        }
      }
    }

    // 2. readFileSync / readFile calls
    if (ts.isCallExpression(node)) {
      const callee = getCalleeName(node.expression);
      if (/(?:^|\.)readFileSync$|^(?:fs|fsPromises|promises)\.readFile$|^readFile$/.test(callee)) {
        const line = getLine(sf, node);
        const evidence = node.getText(sf).split("\n")[0].trim();
        readSignals.push({ kind: callee.includes("Sync") ? "readFileSync" : "readFile", line, evidence });
        const argLiterals = [];
        if (node.arguments[0]) extractLiteralsFromSubtree(node.arguments[0], argLiterals);
        for (const lit of argLiterals) {
          const cssMatch = lit.text.match(CSS_FILE_REF_REGEX);
          if (cssMatch) {
            cssFileRefs.push({ file: cssMatch[1], line });
            matchedTargets.add(cssMatch[1]);
          } else if (targetCssBasenames.has(path.posix.basename(lit.text.replace(/\\/g, "/")).toLowerCase())) {
            const bn = path.posix.basename(lit.text.replace(/\\/g, "/"));
            cssFileRefs.push({ file: bn, line });
            matchedTargets.add(bn);
          }
        }
      }

      // 3. Assertion / regex / string matching against CSS selectors, classes, or tokens
      const methodName = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : ts.isIdentifier(node.expression)
          ? node.expression.text
          : "";
      if (/^(?:toMatch|toContain|toInclude|includes|match|test|ok|equal|strictEqual)$/.test(methodName)) {
        const argLiterals = [];
        for (const arg of node.arguments) extractLiteralsFromSubtree(arg, argLiterals);
        for (const lit of argLiterals) {
          const line = getLine(sf, lit.node);
          for (const tok of targetTokens) {
            if (lit.text.includes(tok)) {
              assertionHits.push({ kind: "target-token-assertion", line, value: tok });
              matchedTargets.add(tok);
            }
          }
          for (const cls of targetClasses) {
            if (lit.text.includes(cls)) {
              assertionHits.push({ kind: "target-class-assertion", line, value: cls });
              matchedTargets.add(cls);
            }
          }
          if (lit.kind === "regex" && CSS_CLASS_OR_TOKEN_PATTERN.test(lit.text)) {
            assertionHits.push({ kind: "regex-style-assertion", line, value: lit.text });
            matchedTargets.add(lit.text);
          } else if (
            lit.kind === "string" &&
            (/^\.[a-z_][a-z0-9_-]+$/i.test(lit.text.trim()) ||
              /^--[a-z][a-z0-9_-]{2,}$/i.test(lit.text.trim()) ||
              /\b(?:bg|text|border|ring|outline|rounded)-[a-z0-9_-]+/i.test(lit.text))
          ) {
            assertionHits.push({ kind: "string-style-assertion", line, value: lit.text.trim() });
            matchedTargets.add(lit.text.trim());
          }
        }
      }
    }

    ts.forEachChild(node, walk);
  };

  walk(sf);

  if (readSignals.length === 0) return null;
  if (cssFileRefs.length === 0 && assertionHits.length === 0) return null;

  const signals = [
    ...new Set([
      ...readSignals.map((r) => r.kind),
      ...cssFileRefs.map((c) => `css-file-ref:${c.file}`),
      ...assertionHits.map((a) => a.kind),
    ]),
  ];

  const firstSignal = readSignals[0];
  return {
    kind: "fragile-source-test",
    file: relPath,
    line: firstSignal.line,
    signals,
    matchedTargets: [...matchedTargets].sort(),
    evidence: firstSignal.evidence,
    suggestion:
      "Refactor source-reading / regex CSS assertions into behavioral or computed-style tests before migrating stylesheets or class names",
  };
}

export async function scanFragileSourceTests(repoRoot, options = {}) {
  const root = path.resolve(repoRoot);
  const testFiles = [];
  await collectTestFiles(root, root, testFiles);
  testFiles.sort();

  const warnings = [];
  for (const rel of testFiles) {
    let text;
    try {
      text = await readFile(path.join(root, rel), "utf8");
    } catch {
      continue;
    }
    const hit = analyzeTestFileForFragility(rel, text, options);
    if (hit) warnings.push(hit);
  }

  return warnings;
}

export function formatFragileTestsTerminal(warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return "Fragile Source Tests: 0 detected.";
  }
  const lines = [`Fragile Source Tests (${warnings.length}):`];
  for (const w of warnings) {
    lines.push(`  - [fragile-source-test] ${w.file}:${w.line} (${w.signals.join(", ")})`);
    lines.push(`      evidence: ${w.evidence}`);
    lines.push(`      -> ${w.suggestion}`);
  }
  return lines.join("\n");
}
