import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import postcss from "postcss";
import ts from "typescript";
import { generatedAt } from "./utils.mjs";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".nuxt", ".turbo", ".cache",
  "coverage", "out", "storybook-static", ".storybook-out", "__snapshots__",
]);

const TEST_FILE_REGEX = /(?:^|\/)(?:__tests__|__mocks__|fixtures)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$/i;
const CSS_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"]);
const MARKUP_EXTS = new Set([".html", ".htm", ".vue", ".svelte", ".mdx", ".astro"]);
const TAILWIND_CONFIG_REGEX = /^tailwind\.(?:config|preset)\.[cm]?[jt]s$/i;

const ANIMATION_KEYWORDS = new Set([
  "none", "infinite", "normal", "reverse", "alternate", "alternate-reverse",
  "forwards", "backwards", "both", "running", "paused",
  "ease", "ease-in", "ease-out", "ease-in-out", "linear", "step-start", "step-end",
  "inherit", "initial", "unset", "revert", "revert-layer",
]);

function isAnimationKeywordOrTiming(tok) {
  const clean = tok.trim().replace(/!important$/i, "").toLowerCase();
  if (!clean) return true;
  if (ANIMATION_KEYWORDS.has(clean)) return true;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:ms|s)?$/i.test(clean)) return true;
  if (/^(?:cubic-bezier|steps|linear)\(/i.test(clean)) return true;
  if (/^var\(/i.test(clean)) return true;
  return false;
}

function extractAnimationNamesFromValue(value) {
  const names = [];
  // Strip parenthesized functions like cubic-bezier(0.4, 0, 0.2, 1) before splitting
  const stripped = String(value || "").replace(/\([^)]*\)/g, " ");
  for (const segment of stripped.split(",")) {
    for (const rawTok of segment.trim().split(/\s+/)) {
      const tok = rawTok.replace(/!important$/i, "").trim();
      if (!tok || isAnimationKeywordOrTiming(tok)) continue;
      if (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(tok)) {
        names.push(tok);
      }
    }
  }
  return names;
}

async function walkRepo(root, currentDir, out) {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".storybook") continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      await walkRepo(root, full, out);
    } else if (entry.isFile()) {
      if (TAILWIND_CONFIG_REGEX.test(entry.name)) out.tailwindConfigs.push(rel);
      if (TEST_FILE_REGEX.test(rel)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (CSS_EXTS.has(ext)) out.cssFiles.push(rel);
      else if (CODE_EXTS.has(ext)) out.codeFiles.push(rel);
      else if (MARKUP_EXTS.has(ext)) out.markupFiles.push(rel);
    }
  }
}

function extractTokensFromText(str, targetSet) {
  if (!str) return;
  // Split whitespace & common selector punctuation while keeping hyphen/underscore class names intact
  for (const part of str.split(/[\s"'`()[\]{},;:>~+]+/)) {
    const cleaned = part.replace(/^\./, "").trim();
    if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(cleaned)) {
      targetSet.add(cleaned);
    }
  }
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function scanCodeFileReferences(relPath, text, refs) {
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "tsx";
  const scriptKind =
    ext === "tsx" ? ts.ScriptKind.TSX :
    ext === "jsx" ? ts.ScriptKind.JSX :
    ext === "ts" || ext === "mts" || ext === "cts" ? ts.ScriptKind.TS :
    ts.ScriptKind.JS;
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKind);

  // Track imported CSS module local names (import styles from "./Card.module.css")
  const cssModuleBindings = new Map(); // localName -> resolvedRelPath
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text.replace(/[?#].*$/, "");
      if (/\.module\.(?:css|scss|sass|less)$/i.test(spec) && stmt.importClause?.name) {
        const dir = path.posix.dirname(relPath);
        const resolved = spec.startsWith(".")
          ? path.posix.normalize(path.posix.join(dir === "." ? "" : dir, spec))
          : spec;
        cssModuleBindings.set(stmt.importClause.name.text, resolved);
      }
    }
  }

  const walk = (node) => {
    // 1. Static string literals & no-substitution templates
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      extractTokensFromText(node.text, refs.staticClasses);
      // Tailwind arbitrary [animation:foo_1s] or [animation-name:foo]
      const arbAnim = node.text.matchAll(/\[animation(?:-name)?:([^\]]+)\]/gi);
      for (const m of arbAnim) {
        for (const animName of extractAnimationNamesFromValue(m[1].replace(/_/g, " "))) {
          refs.staticKeyframes.add(animName);
        }
      }
    }

    // 2. Template expressions: detect dynamic class concatenation per interpolation span (e.g. `prefix-${x}` or `${x}-active`)
    if (ts.isTemplateExpression(node)) {
      const line = getLine(sf, node);
      const head = node.head.text;
      // Extract complete static tokens inside template head (excluding trailing fragment glued to ${)
      const headComplete = /\s$/.test(head) ? head : head.replace(/\S+$/, "");
      extractTokensFromText(headComplete, refs.staticClasses);

      const evidence = node.getText(sf).split("\n")[0].trim();

      // Inspect each interpolation span independently so multi-span templates like
      // `used-card badge-${variant} ${activeKey}-active` emit separate patterns
      for (let i = 0; i < node.templateSpans.length; i += 1) {
        const prevLit = i === 0 ? head : node.templateSpans[i - 1].literal.text;
        const nextLit = node.templateSpans[i].literal.text;

        // Extract complete static tokens in middle/tail spans
        let middle = nextLit;
        if (!/^\s/.test(middle)) middle = middle.replace(/^\S+/, "");
        if (i < node.templateSpans.length - 1 && !/\s$/.test(middle)) middle = middle.replace(/\S+$/, "");
        extractTokensFromText(middle, refs.staticClasses);

        const prefixFrag = prevLit.match(/([A-Za-z_][A-Za-z0-9_-]*)$/)?.[1] ?? "";
        const suffixFrag = nextLit.match(/^([-_][A-Za-z0-9_-]+)/)?.[1] ?? "";

        if (prefixFrag.length >= 2 || suffixFrag.length >= 2) {
          refs.dynamicPatterns.push({
            kind: "template-literal",
            prefix: prefixFrag.length >= 2 ? prefixFrag : "",
            suffix: suffixFrag.length >= 2 ? suffixFrag : "",
            file: relPath,
            line,
            evidence,
          });
        }
      }
    }

    // 3. String concatenation: "prefix-" + x or x + "-active"
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      if (ts.isStringLiteral(node.left) && !ts.isStringLiteral(node.right)) {
        const frag = node.left.text.match(/([A-Za-z_][A-Za-z0-9_-]*[-_])$/)?.[1];
        if (frag && frag.length >= 2) {
          refs.dynamicPatterns.push({
            kind: "string-concat",
            prefix: frag,
            suffix: "",
            file: relPath,
            line: getLine(sf, node),
            evidence: node.getText(sf).split("\n")[0].trim(),
          });
        }
      } else if (ts.isStringLiteral(node.right) && !ts.isStringLiteral(node.left)) {
        const frag = node.right.text.match(/^([-_][A-Za-z0-9_-]+)/)?.[1];
        if (frag && frag.length >= 2) {
          refs.dynamicPatterns.push({
            kind: "string-concat",
            prefix: "",
            suffix: frag,
            file: relPath,
            line: getLine(sf, node),
            evidence: node.getText(sf).split("\n")[0].trim(),
          });
        }
      }
    }

    // 4. CSS module property access: styles.card (static) vs styles[key] (dynamic!)
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      if (cssModuleBindings.has(node.expression.text)) {
        refs.staticClasses.add(node.name.text);
      }
    }
    if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const targetCssModule = cssModuleBindings.get(node.expression.text);
      if (targetCssModule) {
        if (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) {
          refs.staticClasses.add(node.argumentExpression.text);
        } else {
          refs.dynamicCssModuleTargets.add(targetCssModule);
          refs.dynamicPatterns.push({
            kind: "computed-css-module",
            prefix: "",
            suffix: "",
            targetFile: targetCssModule,
            file: relPath,
            line: getLine(sf, node),
            evidence: node.getText(sf).split("\n")[0].trim(),
          });
        }
      }
    }

    // 5. Inline style animation / animationName
    if (ts.isPropertyAssignment(node)) {
      const propName =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : "";
      if (propName === "animation" || propName === "animationName") {
        if (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer)) {
          for (const animName of extractAnimationNamesFromValue(node.initializer.text)) {
            refs.staticKeyframes.add(animName);
          }
        } else if (ts.isTemplateExpression(node.initializer)) {
          const frag = node.initializer.head.text.match(/([A-Za-z_][A-Za-z0-9_-]*)$/)?.[1] ?? "";
          refs.dynamicKeyframePatterns.push({
            kind: "template-animation",
            prefix: frag.length >= 2 ? frag : "",
            file: relPath,
            line: getLine(sf, node),
            evidence: node.getText(sf).split("\n")[0].trim(),
          });
        }
      }
    }

    ts.forEachChild(node, walk);
  };

  walk(sf);
}

function scanMarkupFileReferences(text, refs) {
  const attrRegex = /\b(?:class|className)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let m;
  while ((m = attrRegex.exec(text)) !== null) {
    extractTokensFromText(m[1] ?? m[2] ?? "", refs.staticClasses);
  }
}

function scanTailwindConfigAnimations(text, refs) {
  const animBlock = text.match(/\banimation\s*:\s*\{([\s\S]*?)\}/);
  if (animBlock) {
    const strRegex = /["'`]([^"'`]+)["'`]/g;
    let m;
    while ((m = strRegex.exec(animBlock[1])) !== null) {
      for (const name of extractAnimationNamesFromValue(m[1])) {
        refs.staticKeyframes.add(name);
      }
    }
  }
}

function parseCssDefinitionsAndRefs(relPath, text, { collectDefs, refs, classDefs, keyframeDefs, parseErrors }) {
  let root;
  try {
    root = postcss.parse(text, { from: relPath });
  } catch (error) {
    parseErrors.push({ file: relPath, error: error.message });
    return;
  }

  const isCssModule = /\.module\.(?:css|scss|sass|less)$/i.test(relPath);

  root.walkAtRules((atRule) => {
    const name = atRule.name.toLowerCase();
    if ((name === "keyframes" || name === "-webkit-keyframes") && collectDefs) {
      const kfName = atRule.params.trim().replace(/^["']|["']$/g, "");
      if (kfName) {
        keyframeDefs.push({
          name: kfName,
          file: relPath,
          line: atRule.source?.start?.line ?? 1,
        });
      }
    } else if (name === "apply") {
      extractTokensFromText(atRule.params, refs.staticClasses);
    }
  });

  root.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    if (prop === "animation" || prop === "animation-name" || prop === "-webkit-animation" || prop === "-webkit-animation-name") {
      for (const animName of extractAnimationNamesFromValue(decl.value)) {
        refs.staticKeyframes.add(animName);
      }
    }
  });

  if (!collectDefs) return;

  root.walkRules((rule) => {
    // Skip keyframe stop rules (0%, 50%, from, to)
    if (rule.parent?.type === "atrule" && /keyframes$/i.test(rule.parent.name)) return;
    const selector = rule.selector || "";
    // Skip Tailwind escaped utility rules like .md\:flex
    const classRegex = /(?<!\\)\.([A-Za-z_][A-Za-z0-9_-]*)/g;
    let m;
    while ((m = classRegex.exec(selector)) !== null) {
      const className = m[1];
      // Skip escaped suffixes
      const afterIdx = m.index + m[0].length;
      if (selector[afterIdx] === "\\") continue;
      classDefs.push({
        className,
        file: relPath,
        line: rule.source?.start?.line ?? 1,
        selector: selector.replace(/\s+/g, " ").trim(),
        isCssModule,
      });
    }
  });
}

function matchesDynamicClassPattern(className, defFile, patterns) {
  const matches = [];
  for (const p of patterns) {
    if (p.kind === "computed-css-module") {
      if (p.targetFile === defFile) matches.push(p);
      continue;
    }
    if (p.prefix && p.suffix) {
      if (className.startsWith(p.prefix) && className.endsWith(p.suffix)) matches.push(p);
    } else if (p.prefix) {
      if (className.startsWith(p.prefix) && className.length > p.prefix.length) matches.push(p);
    } else if (p.suffix) {
      if (className.endsWith(p.suffix) && className.length > p.suffix.length) matches.push(p);
    }
  }
  return matches;
}

export async function scanDeadCss(repoRoot, options = {}) {
  const root = path.resolve(repoRoot);
  const scopePrefix = options.scope
    ? path.relative(root, path.resolve(root, options.scope)).replace(/\\/g, "/").replace(/\/+$/, "")
    : null;
  const isInScope = (relPath) => {
    if (!scopePrefix || scopePrefix === ".") return true;
    return relPath === scopePrefix || relPath.startsWith(`${scopePrefix}/`);
  };

  const files = { cssFiles: [], codeFiles: [], markupFiles: [], tailwindConfigs: [] };
  await walkRepo(root, root, files);

  const refs = {
    staticClasses: new Set(),
    staticKeyframes: new Set(),
    dynamicPatterns: [],
    dynamicCssModuleTargets: new Set(),
    dynamicKeyframePatterns: [],
  };
  const classDefs = [];
  const keyframeDefs = [];
  const parseErrors = [];

  // 1. Parse all CSS files (collect definitions in scope, animation & @apply refs across entire repo)
  let cssFilesInScope = 0;
  for (const rel of files.cssFiles.sort()) {
    const inScope = isInScope(rel);
    if (inScope) cssFilesInScope += 1;
    let text;
    try {
      text = await readFile(path.join(root, rel), "utf8");
    } catch {
      continue;
    }
    parseCssDefinitionsAndRefs(rel, text, { collectDefs: inScope, refs, classDefs, keyframeDefs, parseErrors });
  }

  // 2. Scan all code, markup, and Tailwind config files across the entire repo for references
  for (const rel of files.codeFiles.sort()) {
    try {
      const text = await readFile(path.join(root, rel), "utf8");
      scanCodeFileReferences(rel, text, refs);
    } catch {
      // skip unreadable
    }
  }
  for (const rel of files.markupFiles.sort()) {
    try {
      const text = await readFile(path.join(root, rel), "utf8");
      scanMarkupFileReferences(text, refs);
    } catch {
      // skip unreadable
    }
  }
  for (const rel of files.tailwindConfigs.sort()) {
    try {
      const text = await readFile(path.join(root, rel), "utf8");
      scanTailwindConfigAnimations(text, refs);
    } catch {
      // skip unreadable
    }
  }

  // 3. Deduplicate class definitions by file + className
  const uniqueClassDefs = new Map();
  for (const def of classDefs) {
    const key = `${def.file}::${def.className}`;
    if (!uniqueClassDefs.has(key)) {
      uniqueClassDefs.set(key, { ...def, selectors: [def.selector] });
    } else {
      const existing = uniqueClassDefs.get(key);
      if (!existing.selectors.includes(def.selector)) existing.selectors.push(def.selector);
    }
  }

  const deadClassCandidates = [];
  const needsReviewClasses = [];

  for (const def of [...uniqueClassDefs.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    if (refs.staticClasses.has(def.className)) continue;
    const dynMatches = matchesDynamicClassPattern(def.className, def.file, refs.dynamicPatterns);
    if (dynMatches.length > 0) {
      needsReviewClasses.push({
        className: def.className,
        file: def.file,
        line: def.line,
        selectors: def.selectors,
        status: "needs-review",
        reason: "dynamic-class-concatenation",
        reviewRequired: true,
        dynamicMatches: dynMatches.slice(0, 3).map((d) => ({
          kind: d.kind,
          file: d.file,
          line: d.line,
          evidence: d.evidence,
        })),
      });
    } else {
      deadClassCandidates.push({
        className: def.className,
        file: def.file,
        line: def.line,
        selectors: def.selectors,
        status: "dead-candidate",
        reason: "zero-static-references",
        reviewRequired: true,
      });
    }
  }

  // 4. Deduplicate & classify @keyframes definitions
  const uniqueKeyframes = new Map();
  for (const kf of keyframeDefs) {
    const key = `${kf.file}::${kf.name}`;
    if (!uniqueKeyframes.has(key)) uniqueKeyframes.set(key, kf);
  }

  const orphanKeyframes = [];
  const needsReviewKeyframes = [];

  for (const kf of [...uniqueKeyframes.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    if (refs.staticKeyframes.has(kf.name)) continue;
    const dynMatches = refs.dynamicKeyframePatterns.filter(
      (p) => !p.prefix || kf.name.startsWith(p.prefix)
    );
    if (dynMatches.length > 0) {
      needsReviewKeyframes.push({
        name: kf.name,
        file: kf.file,
        line: kf.line,
        status: "needs-review",
        reason: "dynamic-animation-reference",
        reviewRequired: true,
        dynamicMatches: dynMatches.slice(0, 3).map((d) => ({
          kind: d.kind,
          file: d.file,
          line: d.line,
          evidence: d.evidence,
        })),
      });
    } else {
      orphanKeyframes.push({
        name: kf.name,
        file: kf.file,
        line: kf.line,
        status: "dead-candidate",
        reason: "orphan-keyframes",
        reviewRequired: true,
      });
    }
  }

  return {
    schema: "uitokenforge.dead-css/1",
    generatedAt: generatedAt(),
    repoRoot: root,
    scope: scopePrefix || ".",
    advisory:
      "All results are static candidates requiring manual confirmation before deletion; static analysis cannot prove zero runtime usage.",
    stats: {
      cssFilesInScope,
      codeFilesScanned: files.codeFiles.length + files.markupFiles.length,
      classSelectorsChecked: uniqueClassDefs.size,
      keyframesChecked: uniqueKeyframes.size,
      deadClassCandidates: deadClassCandidates.length,
      needsReviewClasses: needsReviewClasses.length,
      orphanKeyframes: orphanKeyframes.length,
      needsReviewKeyframes: needsReviewKeyframes.length,
      parseErrors: parseErrors.length,
    },
    deadClassCandidates,
    needsReviewClasses,
    orphanKeyframes,
    needsReviewKeyframes,
    dynamicPatterns: refs.dynamicPatterns,
    parseErrors,
  };
}

export function formatDeadCssTerminal(report) {
  const s = report.stats;
  const lines = [];
  lines.push(`UITokenForge Dead CSS & Orphan @keyframes Scan (scope: ${report.scope})`);
  lines.push(
    `Scanned ${s.cssFilesInScope} CSS file(s) in scope against ${s.codeFilesScanned} code/markup file(s) repo-wide`
  );
  lines.push(
    `Results: ${s.deadClassCandidates} dead class candidate(s), ${s.needsReviewClasses} dynamic needs-review class(es), ` +
    `${s.orphanKeyframes} orphan @keyframes, ${s.needsReviewKeyframes} needs-review @keyframes`
  );
  lines.push(`Note: ${report.advisory}`);

  if (report.deadClassCandidates.length > 0) {
    lines.push("");
    lines.push(`Dead Class Candidates (${report.deadClassCandidates.length} — manual confirmation required):`);
    for (const c of report.deadClassCandidates) {
      lines.push(`  - .${c.className} (${c.file}:${c.line})`);
    }
  }
  if (report.needsReviewClasses.length > 0) {
    lines.push("");
    lines.push(`Needs Review — Dynamic Class Concatenation (${report.needsReviewClasses.length}):`);
    for (const c of report.needsReviewClasses) {
      const ev = c.dynamicMatches[0] ? `${c.dynamicMatches[0].file}:${c.dynamicMatches[0].line} (${c.dynamicMatches[0].evidence})` : "";
      lines.push(`  - .${c.className} (${c.file}:${c.line}) <- dynamic pattern: ${ev}`);
    }
  }
  if (report.orphanKeyframes.length > 0) {
    lines.push("");
    lines.push(`Orphan @keyframes Candidates (${report.orphanKeyframes.length} — manual confirmation required):`);
    for (const k of report.orphanKeyframes) {
      lines.push(`  - @keyframes ${k.name} (${k.file}:${k.line})`);
    }
  }
  if (report.needsReviewKeyframes.length > 0) {
    lines.push("");
    lines.push(`Needs Review — Dynamic @keyframes (${report.needsReviewKeyframes.length}):`);
    for (const k of report.needsReviewKeyframes) {
      lines.push(`  - @keyframes ${k.name} (${k.file}:${k.line})`);
    }
  }

  return lines.join("\n");
}
