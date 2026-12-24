import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { detectComponentBoundaryIssues, detectCssBoundaryIssues } from "../component-check.mjs";
import { generatedAt, sha, stableSort } from "../utils.mjs";
import { scanAstFile } from "./ast-scanner.mjs";
import { scanCssFile } from "./css-scanner.mjs";
import { historyMatch, loadRegistry, loadSpec, matchGlobList, validateRegistry, validateSpec } from "./schema.mjs";
import { detectTailwindCascadeIssues } from "./tailwind-cascade.mjs";
import {
  isNonColorUtilityValue,
  isTailwindPaletteColor,
  loadTailwindConfigKeys,
  splitVariants,
} from "./tailwind-config.mjs";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".nuxt", ".turbo", ".cache",
  "coverage", "out", "storybook-static", ".storybook-out", "__snapshots__",
]);

const TEST_FILE_REGEX = /(?:^|\/)(?:__tests__|__mocks__|fixtures)\/|\.(?:test|spec|stories)\.[jt]sx?$/i;
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]);
const CSS_EXTS = new Set([".css", ".scss", ".sass", ".less"]);

const TAILWIND_CONFIG_FILENAME_REGEX = /^tailwind\.(?:config|preset)\.[cm]?[jt]s$/i;

const FOCUS_SUPPRESSION_CLASSES = new Set([
  "outline-none", "outline-0", "ring-0", "ring-transparent", "ring-offset-0",
  "shadow-none", "border-transparent",
]);

function mapCssPropToSemanticProperty(prop) {
  const p = String(prop || "").toLowerCase();
  if (p === "bg" || p === "background" || p === "background-color" || p === "backgroundcolor" || p === "from" || p === "via" || p === "to") {
    return "background";
  }
  if (p === "text" || p === "color" || p === "placeholder" || p === "caret" || p === "caret-color" || p === "caretcolor") {
    return "text";
  }
  if (p === "fill") return "icon";
  if (
    p === "border" || p.startsWith("border-") || p === "bordercolor" ||
    p === "stroke" || p === "divide" || p === "outline" || p === "outline-color" || p === "outlinecolor" ||
    p === "ring" || p === "ring-offset"
  ) {
    return "stroke";
  }
  return "other";
}

function isPropertyCompatible(tokenProperty, usageProperty) {
  if (!tokenProperty || tokenProperty === "any" || usageProperty === "other") return true;
  if (tokenProperty === usageProperty) return true;
  // Action tokens can be used on background/text/stroke depending on token role
  if (tokenProperty === "action") return true;
  if (tokenProperty === "functional") return true;
  if (tokenProperty === "on-media" || tokenProperty === "canvas") return true;
  // Icons often use text-* or stroke-* / fill-* in Tailwind/Lucide
  if (tokenProperty === "icon" && (usageProperty === "text" || usageProperty === "stroke")) return true;
  return false;
}

function resolveModuleName(relPath, specModules) {
  for (const mod of specModules) {
    if (matchGlobList(relPath, mod.paths)) return mod.name;
  }
  const parts = relPath.split("/");
  if ((parts[0] === "apps" || parts[0] === "packages") && parts.length >= 2) {
    if (parts[2] === "src" && parts[3] === "pages" && parts[4]) {
      return `${parts[0]}/${parts[1]}/${parts[4]}`;
    }
    if (parts[2] === "src" && parts[3] === "features" && parts[4]) {
      return `${parts[0]}/${parts[1]}/${parts[4]}`;
    }
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts[0] === "src" && parts.length >= 2) {
    return `src/${parts[1]}`;
  }
  return parts[0] || "root";
}

function matchException(finding, exceptions) {
  for (const ex of exceptions) {
    if (Array.isArray(ex.paths) && ex.paths.length > 0 && !matchGlobList(finding.file, ex.paths)) {
      continue;
    }
    if (Array.isArray(ex.ruleIds) && ex.ruleIds.length > 0 && !ex.ruleIds.includes(finding.ruleId)) {
      continue;
    }
    if (Array.isArray(ex.values) && ex.values.length > 0) {
      const hay = `${finding.value ?? ""} ${finding.evidence ?? ""}`.toLowerCase();
      const matchedVal = ex.values.some((v) => hay.includes(String(v).toLowerCase()));
      if (!matchedVal) continue;
    }
    return ex;
  }
  return null;
}

function matchDecision(finding, decisions) {
  for (const dec of decisions) {
    if (Array.isArray(dec.paths) && dec.paths.length > 0 && !matchGlobList(finding.file, dec.paths)) {
      continue;
    }
    const target = String(dec.match || "").toLowerCase();
    if (!target) continue;
    if (
      String(finding.value || "").toLowerCase() === target ||
      String(finding.evidence || "").toLowerCase().includes(target)
    ) {
      return dec;
    }
  }
  return null;
}

const UNEXEMPTABLE_RULE_IDS = new Set([
  "token.retired-resurrection",
  "stylesheet.frozen-unauthorized-import",
]);

function resolveStylesheetImportPath(importerRelPath, specifier, frozenPathSet) {
  const cleanSpec = String(specifier || "").replace(/[?#].*$/, "").trim();
  if (!cleanSpec || /^(?:https?:|\/\/|data:)/i.test(cleanSpec)) return null;

  if (cleanSpec.startsWith(".")) {
    const dir = path.posix.dirname(importerRelPath.replace(/\\/g, "/"));
    const resolved = path.posix.normalize(path.posix.join(dir === "." ? "" : dir, cleanSpec));
    if (frozenPathSet.has(resolved)) return resolved;
    return null;
  }

  const stripped = cleanSpec.replace(/^(?:@\/|~\/|\/)/, "");
  if (frozenPathSet.has(stripped)) return stripped;
  for (const frozenPath of frozenPathSet) {
    if (frozenPath.endsWith(`/${stripped}`)) return frozenPath;
  }
  return null;
}

function scanTailwindConfigForRetiredTokens(relPath, text, retiredSet) {
  if (retiredSet.size === 0) return [];
  const hits = [];
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const varRegex = /var\(\s*(--[A-Za-z0-9_-]+)/g;
  const seen = new Set();

  const recordHit = (token, line, evidence) => {
    const key = `${line}:${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ token, file: relPath, line, evidence });
  };

  const inspectString = (str, line) => {
    const trimmed = str.trim();
    if (retiredSet.has(trimmed)) {
      recordHit(trimmed, line, trimmed);
    }
    varRegex.lastIndex = 0;
    let m;
    while ((m = varRegex.exec(str)) !== null) {
      if (retiredSet.has(m[1])) {
        recordHit(m[1], line, trimmed);
      }
    }
  };

  const walk = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      inspectString(node.text, line);
    } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      if (retiredSet.has(name)) {
        const line = sf.getLineAndCharacterOfPosition(node.name.getStart(sf)).line + 1;
        recordHit(name, line, node.getText(sf).split("\n")[0].trim());
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return hits;
}

function findScopedDomainForToken(varName, scopedDomains) {
  if (!varName || !Array.isArray(scopedDomains) || scopedDomains.length === 0) return null;
  let best = null;
  for (const domain of scopedDomains) {
    if (varName.startsWith(domain.prefix)) {
      if (!best || domain.prefix.length > best.prefix.length) {
        best = domain;
      }
    }
  }
  return best;
}

function matchRetiredClassToken(rawToken, retiredSet) {
  if (retiredSet.has(rawToken)) return rawToken;
  const { base: rawBase } = splitVariants(rawToken);
  const baseNoImp = rawBase.replace(/^!/, "").replace(/!$/, "");
  if (retiredSet.has(baseNoImp)) return baseNoImp;
  const slashIdx = baseNoImp.indexOf("/");
  if (slashIdx > 0) {
    const withoutOpacity = baseNoImp.slice(0, slashIdx);
    if (retiredSet.has(withoutOpacity)) return withoutOpacity;
  }
  return null;
}

async function walkFiles(repoRoot, currentDir, out) {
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
    const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      await walkFiles(repoRoot, full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (TAILWIND_CONFIG_FILENAME_REGEX.test(entry.name)) {
        out.tailwindConfigs.push(rel);
      }
      if (TEST_FILE_REGEX.test(rel)) continue;
      if (CSS_EXTS.has(ext)) out.cssFiles.push(rel);
      else if (CODE_EXTS.has(ext)) out.codeFiles.push(rel);
    }
  }
}

export async function sweepRepository(repoRoot, options = {}) {
  const root = path.resolve(repoRoot);
  let spec;
  if (options.specObject) {
    const validated = validateSpec(options.specObject);
    if (!validated.valid) throw new Error(`Invalid specObject: ${validated.errors.join("; ")}`);
    spec = validated.spec;
  } else {
    spec = await loadSpec(options.specPath);
  }
  let registry;
  if (options.registryObject) {
    const validated = validateRegistry(options.registryObject);
    if (!validated.valid) throw new Error(`Invalid registryObject: ${validated.errors.join("; ")}`);
    registry = validated.registry;
  } else {
    registry = await loadRegistry(options.registryPath);
  }
  const scopePrefix = options.scope
    ? path.relative(root, path.resolve(root, options.scope)).replace(/\\/g, "/").replace(/\/+$/, "")
    : null;

  const isInScope = (relPath) => {
    if (!scopePrefix || scopePrefix === ".") return true;
    return relPath === scopePrefix || relPath.startsWith(`${scopePrefix}/`);
  };

  const collected = { cssFiles: [], codeFiles: [], tailwindConfigs: [] };
  await walkFiles(root, root, collected);

  // 1. Load real Tailwind config color keys (static AST, never executes target code)
  const twConfigCandidates = [...new Set([...spec.tailwindConfigFiles, ...collected.tailwindConfigs])];
  const twConfig = await loadTailwindConfigKeys(root, twConfigCandidates, spec.tailwindAllowedKeys, options.strictHistory);

  // 2. Scan ALL CSS files first so variable definitions & dark theme coverage are repository-accurate
  const allCssDefs = new Map(); // name -> { root: [], dark: [], other: [] }
  const cssScans = [];

  const scopedDomains = spec.scopedDomains ?? [];
  const scopedDomainDefFiles = scopedDomains.flatMap((d) => d.tokenDefinitionFiles ?? []);

  for (const rel of collected.cssFiles) {
    if (!options.strictHistory && matchGlobList(rel, registry.ignoredPaths)) continue;
    const text = await readFile(path.join(root, rel), "utf8");
    const isTokenDefFile =
      matchGlobList(rel, spec.tokenDefinitionFiles) ||
      matchGlobList(rel, scopedDomainDefFiles) ||
      /(?:tokens?|theme|variables|primitives)\.(?:css|scss)$/i.test(rel);
    const scanned = scanCssFile(rel, text, { isTokenDefFile });
    cssScans.push({ rel, isTokenDefFile, scanned });
    for (const def of scanned.definitions) {
      if (!allCssDefs.has(def.name)) {
        allCssDefs.set(def.name, { root: [], dark: [], other: [] });
      }
      allCssDefs.get(def.name)[def.scope].push(def);
    }
  }

  const rawFindings = [];
  const suppressedByRegistry = [];
  const retiredSet = new Set(spec.retiredTokens ?? []);
  const frozenList = spec.frozenStylesheets ?? [];
  const frozenPathSet = new Set(frozenList.map((f) => f.path));
  const frozenImportsByPath = new Map(frozenList.map((f) => [f.path, []]));
  const cssScanByRel = new Map(cssScans.map((c) => [c.rel, c]));

  const pushFinding = (item) => {
    const mod = resolveModuleName(item.file, spec.modules);
    const unexemptable = Boolean(item.unexemptable || UNEXEMPTABLE_RULE_IDS.has(item.ruleId));
    const finding = {
      tier: item.tier,
      ruleId: item.ruleId,
      module: mod,
      file: item.file,
      line: item.line ?? 1,
      value: item.value ?? "",
      evidence: item.evidence ?? "",
      clusterKey: item.clusterKey ?? `${item.ruleId}:${item.value ?? ""}`,
      suggestion: item.suggestion ?? null,
      reason: item.reason ?? "",
      autofixable: Boolean(item.autofixable),
      replacement: item.replacement ?? null,
      ...(unexemptable ? { unexemptable: true } : {}),
    };

    if (!unexemptable) {
      const history = options.strictHistory ? historyMatch(registry, finding, options.contextFor?.(finding)) : null;
      if (history?.candidates.length) finding.historyCandidates = history.candidates;
      const ex = history ? history.exception : matchException(finding, registry.exceptions);
      if (ex) {
        suppressedByRegistry.push({ ...finding, exceptionId: ex.id, exceptionReason: ex.reason });
        return;
      }

      if (finding.tier === "T2") {
        const dec = history ? history.decision : matchDecision(finding, registry.decisions);
        if (dec) {
          finding.tier = "T0";
          finding.ruleId = "t0.decision-resolved";
          finding.replacement = dec.resolution;
          finding.suggestion = `Apply recorded decision (${dec.id}): ${dec.resolution}`;
          finding.reason = dec.reason || finding.reason;
          finding.autofixable = Boolean(dec.resolution);
          finding.clusterKey = `t0.decision-resolved:${dec.id}:${finding.value}`;
        }
      }
    }

    finding.id = sha(`${finding.ruleId}:${finding.file}:${finding.line}:${finding.value}:${finding.evidence}`, 16);
    rawFindings.push(finding);
  };

  // Precompile T1 custom color patterns from spec
  const t1Patterns = spec.policies.t1ColorPatterns
    .map((p) => {
      try {
        return { ...p, regex: new RegExp(p.pattern, "i") };
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  // 3. Evaluate P0 missing dark theme overrides on canonical tokens & scopedDomains
  if (spec.policies.checkDarkTheme) {
    const checkedDarkTokens = new Set();
    for (const [tokenName, meta] of Object.entries(spec.canonicalTokens)) {
      if (!meta.requireDark) continue;
      checkedDarkTokens.add(tokenName);
      const defs = allCssDefs.get(tokenName);
      if (!defs || defs.root.length === 0) continue;
      if (defs.dark.length === 0) {
        const firstRoot = defs.root[0];
        if (!isInScope(firstRoot.file)) continue;
        pushFinding({
          tier: "P0",
          ruleId: "p0.missing-dark-theme",
          file: firstRoot.file,
          line: firstRoot.line,
          value: tokenName,
          evidence: `${tokenName}: ${firstRoot.value}`,
          clusterKey: `p0.missing-dark-theme:${tokenName}`,
          suggestion: `Add .dark override for ${tokenName}`,
          reason: "Canonical token requires dark theme mapping but no .dark override was found",
        });
      }
    }

    for (const domain of scopedDomains) {
      if (!domain.requireDark) continue;
      for (const [tokenName, defs] of allCssDefs.entries()) {
        if (!tokenName.startsWith(domain.prefix) || checkedDarkTokens.has(tokenName)) continue;
        checkedDarkTokens.add(tokenName);
        if (defs.root.length === 0) continue;
        if (defs.dark.length === 0) {
          const firstRoot = defs.root[0];
          if (!isInScope(firstRoot.file)) continue;
          pushFinding({
            tier: "P0",
            ruleId: "p0.missing-dark-theme",
            file: firstRoot.file,
            line: firstRoot.line,
            value: tokenName,
            evidence: `${tokenName}: ${firstRoot.value}`,
            clusterKey: `p0.missing-dark-theme:${domain.name}:${tokenName}`,
            suggestion: `Add .dark override for scoped "${domain.name}" token ${tokenName}`,
            reason: `Scoped domain "${domain.name}" token requires dark theme mapping but no .dark override was found`,
          });
        }
      }
    }
  }

  // Helper to evaluate any var(--*) reference
  const evaluateVarRef = (ref, { isTokenDefFile = false, isVariableAssignment = false } = {}) => {
    const varName = ref.name;

    // Retired token permanent blacklist (P0, cannot be exempted)
    if (retiredSet.has(varName)) {
      pushFinding({
        tier: "P0",
        ruleId: "token.retired-resurrection",
        file: ref.file,
        line: ref.line,
        value: varName,
        evidence: ref.evidence,
        clusterKey: `token.retired-resurrection:${varName}`,
        suggestion: `Remove retired token "${varName}" and replace with an active canonical token`,
        reason: `Token "${varName}" is permanently retired in spec.retiredTokens and cannot be reintroduced`,
        unexemptable: true,
      });
      return;
    }

    // Legacy token check (even if defined in compat.css!)
    if (spec.legacyTokens[varName] && !isTokenDefFile) {
      const legacy = spec.legacyTokens[varName];
      pushFinding({
        tier: legacy.tier || "T0",
        ruleId: "t0.legacy-token",
        file: ref.file,
        line: ref.line,
        value: varName,
        evidence: ref.evidence,
        clusterKey: `t0.legacy-token:${varName}->${legacy.replacement ?? "review"}`,
        suggestion: legacy.replacement ? `Replace ${varName} with ${legacy.replacement}` : `Migrate legacy token ${varName}`,
        reason: legacy.reason || "Deprecated legacy CSS token",
        autofixable: Boolean(legacy.replacement),
        replacement: legacy.replacement,
      });
      return;
    }

    // Scoped business domain reverse boundary check (T0: token.scoped-domain-leak)
    const scopedDomain = findScopedDomainForToken(varName, scopedDomains);
    if (scopedDomain && !isTokenDefFile) {
      const inAllowed =
        matchGlobList(ref.file, scopedDomain.allowedPaths) ||
        matchGlobList(ref.file, scopedDomain.tokenDefinitionFiles);
      if (!inAllowed) {
        pushFinding({
          tier: "T0",
          ruleId: "token.scoped-domain-leak",
          file: ref.file,
          line: ref.line,
          value: varName,
          evidence: ref.evidence,
          clusterKey: `token.scoped-domain-leak:${scopedDomain.name}:${varName}`,
          suggestion: `Replace scoped "${scopedDomain.name}" token "${varName}" with a global canonical token (allowed only in ${scopedDomain.allowedPaths.join(", ")})`,
          reason: `Token "${varName}" belongs to scoped domain "${scopedDomain.name}" (prefix "${scopedDomain.prefix}") and cannot be consumed outside its allowedPaths`,
        });
        return;
      }
    }

    // Undefined CSS variable check (P0)
    if (!allCssDefs.has(varName) && !spec.canonicalTokens[varName] && !spec.primitives.has(varName)) {
      if (
        scopedDomain ||
        /^--(?:color|bg|text|border|stroke|icon|surface|action|functional|brand|theme)-/i.test(varName)
      ) {
        pushFinding({
          tier: "P0",
          ruleId: "p0.undefined-css-var",
          file: ref.file,
          line: ref.line,
          value: varName,
          evidence: ref.evidence,
          clusterKey: `p0.undefined-css-var:${varName}`,
          suggestion: `Define ${varName} or replace with a canonical semantic token`,
          reason: "Referenced CSS variable is not defined anywhere in the repository",
        });
        return;
      }
    }

    // Direct primitive usage outside token definition files (T0)
    if (spec.primitives.has(varName) && !isTokenDefFile && !isVariableAssignment) {
      pushFinding({
        tier: "T0",
        ruleId: "t0.direct-primitive",
        file: ref.file,
        line: ref.line,
        value: varName,
        evidence: ref.evidence,
        clusterKey: `t0.direct-primitive:${varName}`,
        suggestion: `Replace direct primitive ${varName} with a semantic token`,
        reason: "Primitive tokens may only be referenced inside token definition files",
      });
      return;
    }

    // Cross-property misuse check (T0)
    const canonical = spec.canonicalTokens[varName];
    if (spec.policies.enforceCrossProperty && canonical && !isTokenDefFile && !isVariableAssignment) {
      const usageProp = mapCssPropToSemanticProperty(ref.cssProperty);
      if (!isPropertyCompatible(canonical.property, usageProp)) {
        pushFinding({
          tier: "T0",
          ruleId: "t0.cross-property-misuse",
          file: ref.file,
          line: ref.line,
          value: varName,
          evidence: ref.evidence,
          clusterKey: `t0.cross-property-misuse:${varName}@${usageProp}`,
          suggestion: `Use a ${usageProp} semantic token instead of ${canonical.property} token ${varName}`,
          reason: `Token ${varName} belongs to "${canonical.property}" but is used on "${usageProp}"`,
        });
      }
    }
  };

  // Helper to evaluate raw color literals
  const evaluateRawColor = (raw) => {
    const val = raw.value;
    for (const pat of t1Patterns) {
      if (pat.regex.test(val)) {
        pushFinding({
          tier: "T1",
          ruleId: "t1.pattern-matched-color",
          file: raw.file,
          line: raw.line,
          value: val,
          evidence: raw.evidence,
          clusterKey: `t1.pattern:${pat.id}`,
          suggestion: pat.suggestion ?? null,
          reason: pat.reason || `Matches T1 color pattern ${pat.id}`,
          autofixable: Boolean(pat.suggestion),
          replacement: pat.suggestion ?? null,
        });
        return;
      }
    }
    pushFinding({
      tier: "T2",
      ruleId: "t2.raw-color-literal",
      file: raw.file,
      line: raw.line,
      value: val,
      evidence: raw.evidence,
      clusterKey: `t2.raw-color:${val.toLowerCase()}`,
      suggestion: "Map to semantic token or register decorative exception in registry.json",
      reason: "Unregistered hardcoded color literal",
    });
  };

  // 3b. Scan Tailwind config files for retired token resurrections (P0, unexemptable)
  if (retiredSet.size > 0) {
    for (const twRel of twConfig.parsedFiles) {
      if (!isInScope(twRel)) continue;
      try {
        const text = await readFile(path.join(root, twRel), "utf8");
        for (const hit of scanTailwindConfigForRetiredTokens(twRel, text, retiredSet)) {
          pushFinding({
            tier: "P0",
            ruleId: "token.retired-resurrection",
            file: hit.file,
            line: hit.line,
            value: hit.token,
            evidence: hit.evidence,
            clusterKey: `token.retired-resurrection:${hit.token}`,
            suggestion: `Remove retired token "${hit.token}" from Tailwind config "${hit.file}"`,
            reason: `Token "${hit.token}" is permanently retired in spec.retiredTokens and cannot be reintroduced in Tailwind config`,
            unexemptable: true,
          });
        }
      } catch {
        // Ignore unreadable config
      }
    }
  }

  // 4. Evaluate CSS findings within scope & collect CSS imports for frozen stylesheets across repo
  for (const { rel, isTokenDefFile, scanned } of cssScans) {
    if (frozenPathSet.size > 0) {
      for (const imp of scanned.imports ?? []) {
        const target = resolveStylesheetImportPath(rel, imp.specifier, frozenPathSet);
        if (target) {
          frozenImportsByPath.get(target).push({ file: rel, line: imp.line, evidence: imp.evidence });
        }
      }
    }
    if (!isInScope(rel)) continue;

    // Retired token CSS definitions (even inside token definition files!)
    if (retiredSet.size > 0) {
      for (const def of scanned.definitions) {
        if (retiredSet.has(def.name)) {
          pushFinding({
            tier: "P0",
            ruleId: "token.retired-resurrection",
            file: def.file,
            line: def.line,
            value: def.name,
            evidence: `${def.name}: ${def.value}`,
            clusterKey: `token.retired-resurrection:${def.name}`,
            suggestion: `Remove retired token definition "${def.name}" from "${def.file}"`,
            reason: `Token "${def.name}" is permanently retired in spec.retiredTokens and cannot be redefined`,
            unexemptable: true,
          });
        }
      }
    }

    for (const ref of scanned.references) {
      evaluateVarRef(ref, { isTokenDefFile, isVariableAssignment: ref.isVariableAssignment });
    }
    if (!isTokenDefFile) {
      for (const raw of scanned.rawColors) {
        evaluateRawColor(raw);
      }
    }
    if (spec.policies.focusRing === "suppress-on-action-controls") {
      for (const fr of scanned.focusRules) {
        pushFinding({
          tier: "T0",
          ruleId: "t0.forbidden-focus-ring",
          file: fr.file,
          line: fr.line,
          value: `${fr.cssProperty}: ${fr.value}`,
          evidence: fr.evidence,
          clusterKey: `t0.forbidden-focus-ring:css:${fr.cssProperty}`,
          suggestion: "Remove visual focus ring style on non-input controls per focusRing policy",
          reason: "Project policy suppresses visual focus rings on action controls",
        });
      }
    }

    // CSS component visual takeover & locale attribute hook guards (T3)
    const isFrozenFile = frozenPathSet.has(rel);
    for (const cssBoundaryFinding of detectCssBoundaryIssues(rel, scanned, {
      componentSpec: spec.components,
      isTokenDefFile,
      checkComponentOverrides: spec.policies.checkComponentOverrides && !isFrozenFile,
      checkLocaleAttrHook: spec.policies.checkLocaleAttrHook,
    })) {
      pushFinding(cssBoundaryFinding);
    }
  }

  // 5. Scan TS/TSX/JS/JSX files within scope via TypeScript AST
  const frozenBasenames = frozenList.map((f) => path.posix.basename(f.path));
  let scannedCodeFiles = 0;
  for (const rel of collected.codeFiles) {
    const inScope = isInScope(rel);
    const ignored = !options.strictHistory && matchGlobList(rel, registry.ignoredPaths);

    if (!inScope || ignored) {
      // Still collect stylesheet imports for frozenStylesheets outside scope so allowlist staleness is repo-accurate
      if (frozenPathSet.size > 0 && !ignored) {
        const text = await readFile(path.join(root, rel), "utf8");
        if (frozenBasenames.some((bn) => text.includes(bn))) {
          const astImports = scanAstFile(rel, text).imports ?? [];
          for (const imp of astImports) {
            const target = resolveStylesheetImportPath(rel, imp.specifier, frozenPathSet);
            if (target) {
              frozenImportsByPath.get(target).push({ file: rel, line: imp.line, evidence: imp.evidence });
            }
          }
        }
      }
      continue;
    }

    scannedCodeFiles += 1;
    const text = await readFile(path.join(root, rel), "utf8");
    const astResult = scanAstFile(rel, text);

    if (frozenPathSet.size > 0) {
      for (const imp of astResult.imports ?? []) {
        const target = resolveStylesheetImportPath(rel, imp.specifier, frozenPathSet);
        if (target) {
          frozenImportsByPath.get(target).push({ file: rel, line: imp.line, evidence: imp.evidence });
        }
      }
    }

    // 5.0 Tailwind CSS compile-time cascade trap detector (T1)
    if (spec.policies.checkTailwindCascade) {
      for (const cascadeFinding of detectTailwindCascadeIssues(rel, astResult)) {
        pushFinding(cascadeFinding);
      }
    }

    // 5.0a Component external visual override & layout-slot boundary guards (T3)
    if (spec.policies.checkComponentOverrides && spec.components) {
      for (const compFinding of detectComponentBoundaryIssues(rel, astResult, spec.components)) {
        pushFinding(compFinding);
      }
    }

    // 5.0b Retired token class check across all class tokens (covers non-color utilities too)
    const retiredClassReported = new Set();
    if (retiredSet.size > 0) {
      for (const tok of astResult.allClassTokens ?? []) {
        const matched = matchRetiredClassToken(tok.raw, retiredSet);
        if (!matched) continue;
        const dedup = `${tok.line}:${tok.raw}`;
        if (retiredClassReported.has(dedup)) continue;
        retiredClassReported.add(dedup);
        pushFinding({
          tier: "P0",
          ruleId: "token.retired-resurrection",
          file: rel,
          line: tok.line,
          value: tok.raw,
          evidence: tok.raw,
          clusterKey: `token.retired-resurrection:${matched}`,
          suggestion: `Remove retired class "${tok.raw}" and migrate to an active canonical utility/token`,
          reason: `Token "${matched}" is permanently retired in spec.retiredTokens and cannot be reintroduced`,
          unexemptable: true,
        });
      }
    }

    for (const ref of astResult.varReferences) {
      evaluateVarRef(ref, { isTokenDefFile: false, isVariableAssignment: false });
    }
    for (const raw of astResult.rawColors) {
      evaluateRawColor(raw);
    }

    for (const tw of astResult.tailwindClasses) {
      const baseClass = tw.value ? `${tw.prefix}-${tw.value}` : tw.prefix;
      const baseWithOpacity = tw.opacity ? `${baseClass}/${tw.opacity}` : baseClass;

      // Skip further checks if this exact class was already flagged as retired
      if (retiredClassReported.has(`${tw.line}:${tw.raw}`)) continue;
      if (retiredSet.has(tw.value)) {
        pushFinding({
          tier: "P0",
          ruleId: "token.retired-resurrection",
          file: tw.file,
          line: tw.line,
          value: tw.raw,
          evidence: tw.raw,
          clusterKey: `token.retired-resurrection:${tw.value}`,
          suggestion: `Remove retired token class "${tw.raw}"`,
          reason: `Token key "${tw.value}" is permanently retired in spec.retiredTokens`,
          unexemptable: true,
        });
        continue;
      }

      // 5a. Focus ring policy check (T0)
      if (
        spec.policies.focusRing === "suppress-on-action-controls" &&
        tw.isFocusVariant &&
        !tw.isInputElement &&
        !FOCUS_SUPPRESSION_CLASSES.has(baseClass) &&
        (tw.prefix === "ring" || tw.prefix === "ring-offset" || tw.prefix === "outline" || tw.prefix === "shadow" || tw.prefix.startsWith("border"))
      ) {
        pushFinding({
          tier: "T0",
          ruleId: "t0.forbidden-focus-ring",
          file: tw.file,
          line: tw.line,
          value: tw.raw,
          evidence: tw.raw,
          clusterKey: `t0.forbidden-focus-ring:${tw.raw}`,
          suggestion: `Remove ${tw.raw} (focus visual ring is suppressed on action controls)`,
          reason: "Project policy suppresses visual focus rings on non-input controls",
          autofixable: true,
          replacement: "",
        });
        continue;
      }

      if (isNonColorUtilityValue(tw.prefix, tw.value)) continue;
      if (tw.value.startsWith("[")) continue; // Already handled by arbitrary var/raw color extraction

      // 5b. Legacy Tailwind class check (T0)
      const legacyEntry = spec.legacyTokens[baseClass] ?? spec.legacyTokens[tw.raw] ?? spec.legacyTokens[baseWithOpacity];
      if (legacyEntry) {
        const variantPrefix = tw.variants.length ? `${tw.variants.join(":")}:` : "";
        const fullReplacement = legacyEntry.replacement
          ? `${variantPrefix}${legacyEntry.replacement}${tw.opacity && !legacyEntry.replacement.includes("/") ? `/${tw.opacity}` : ""}`
          : null;
        pushFinding({
          tier: legacyEntry.tier || "T0",
          ruleId: "t0.legacy-token",
          file: tw.file,
          line: tw.line,
          value: tw.raw,
          evidence: tw.raw,
          clusterKey: `t0.legacy-token:${baseClass}->${legacyEntry.replacement ?? "review"}`,
          suggestion: fullReplacement ? `Replace ${tw.raw} with ${fullReplacement}` : `Migrate legacy class ${tw.raw}`,
          reason: legacyEntry.reason || "Deprecated legacy Tailwind utility class",
          autofixable: Boolean(fullReplacement),
          replacement: fullReplacement,
        });
        continue;
      }

      // 5c. Tailwind default palette / white / black check (T1 / T2)
      if (spec.policies.checkTailwindPalette) {
        const palette = isTailwindPaletteColor(tw.value);
        if (palette) {
          if (palette.kind === "special") {
            pushFinding({
              tier: "T2",
              ruleId: "t2.ambiguous-bw-color",
              file: tw.file,
              line: tw.line,
              value: tw.raw,
              evidence: tw.raw,
              clusterKey: `t2.bw:${baseWithOpacity}`,
              suggestion: "Choose semantic surface/text/inverse token and record in registry.json",
              reason: `Ambiguous Tailwind ${palette.family} utility (${baseWithOpacity})`,
            });
          } else {
            pushFinding({
              tier: "T1",
              ruleId: "t1.tailwind-palette-color",
              file: tw.file,
              line: tw.line,
              value: tw.raw,
              evidence: tw.raw,
              clusterKey: `t1.tw-palette:${tw.prefix}-${palette.family}-${palette.shade}${tw.opacity ? `/${tw.opacity}` : ""}`,
              suggestion: `Map Tailwind ${palette.family} palette color to semantic functional/action/neutral token`,
              reason: "Uses raw Tailwind default color palette instead of semantic token",
            });
          }
          continue;
        }
      }

      // 5d. Scoped & global Tailwind config resolution (Route A + Route B)
      const usageProp = mapCssPropToSemanticProperty(tw.prefix);
      const resolved = twConfig.hasConfig
        ? twConfig.resolveForProperty(tw.value, usageProp)
        : { existsInScope: false, existsInOtherScope: false, scope: null, boundVar: null };

      // Route A: key exists in another property bucket (e.g. textColor only) but NOT in current property bucket -> P0/T0
      if (twConfig.hasConfig && !resolved.existsInScope && resolved.existsInOtherScope) {
        pushFinding({
          tier: "P0",
          ruleId: "p0.unknown-tailwind-token",
          file: tw.file,
          line: tw.line,
          value: tw.raw,
          evidence: tw.raw,
          clusterKey: `p0.unknown-tailwind-token:${baseClass}`,
          suggestion: `Class ${tw.raw} is not defined for "${usageProp}" utilities in Tailwind config (exists only in another property scope)`,
          reason: `Tailwind key "${tw.value}" is not registered under "${usageProp}" color utilities`,
        });
        continue;
      }

      // Unknown prefixed Tailwind token class check (P0)
      const tokenPrefix = spec.policies.tailwindTokenPrefix;
      if (
        spec.policies.checkUnknownTailwindTokens &&
        tokenPrefix &&
        tw.value.startsWith(tokenPrefix) &&
        twConfig.hasConfig &&
        !resolved.existsInScope
      ) {
        pushFinding({
          tier: "P0",
          ruleId: "p0.unknown-tailwind-token",
          file: tw.file,
          line: tw.line,
          value: tw.raw,
          evidence: tw.raw,
          clusterKey: `p0.unknown-tailwind-token:${baseClass}`,
          suggestion: `Fix invalid Tailwind class ${tw.raw} (key "${tw.value}" is not in Tailwind config)`,
          reason: `Tailwind color key "${tw.value}" does not exist in parsed Tailwind config/presets`,
        });
        continue;
      }

      // 5e. Inspect underlying CSS variable bound to this valid Tailwind token class
      if (resolved.existsInScope && resolved.boundVar) {
        const boundVar = resolved.boundVar;

        // Retired CSS variable bound via Tailwind config (P0, unexemptable)
        if (retiredSet.has(boundVar)) {
          pushFinding({
            tier: "P0",
            ruleId: "token.retired-resurrection",
            file: tw.file,
            line: tw.line,
            value: tw.raw,
            evidence: `${tw.raw} -> ${boundVar}`,
            clusterKey: `token.retired-resurrection:${boundVar}`,
            suggestion: `Remove ${tw.raw} (binds retired token ${boundVar}) and migrate to an active canonical token`,
            reason: `Tailwind class ${tw.raw} binds permanently retired token ${boundVar}`,
            unexemptable: true,
          });
          continue;
        }

        // Direct primitive exposed through Tailwind config (T0)
        if (spec.primitives.has(boundVar)) {
          pushFinding({
            tier: "T0",
            ruleId: "t0.direct-primitive",
            file: tw.file,
            line: tw.line,
            value: tw.raw,
            evidence: `${tw.raw} -> ${boundVar}`,
            clusterKey: `t0.direct-primitive:${baseClass}->${boundVar}`,
            suggestion: `Replace Tailwind primitive class ${tw.raw} (${boundVar}) with a semantic token`,
            reason: `Tailwind class ${tw.raw} maps directly to primitive token ${boundVar}`,
          });
          continue;
        }

        // Cross-property check on valid Tailwind token classes
        const canonical = spec.canonicalTokens[boundVar];
        if (spec.policies.enforceCrossProperty && canonical) {
          if (!isPropertyCompatible(canonical.property, usageProp)) {
            pushFinding({
              tier: "T0",
              ruleId: "t0.cross-property-misuse",
              file: tw.file,
              line: tw.line,
              value: tw.raw,
              evidence: `${tw.raw} -> ${boundVar}`,
              clusterKey: `t0.cross-property-misuse:${baseClass}@${usageProp}`,
              suggestion: `Use a ${usageProp} token utility instead of ${tw.raw} (${canonical.property})`,
              reason: `Class ${tw.raw} maps to ${boundVar} (${canonical.property}) but is used with "${tw.prefix}-"`,
            });
            continue;
          }
        }

        // Scoped business domain reverse boundary check via Tailwind binding (T0)
        const twScopedDomain = findScopedDomainForToken(boundVar, scopedDomains);
        if (twScopedDomain) {
          const inAllowed =
            matchGlobList(tw.file, twScopedDomain.allowedPaths) ||
            matchGlobList(tw.file, twScopedDomain.tokenDefinitionFiles);
          if (!inAllowed) {
            pushFinding({
              tier: "T0",
              ruleId: "token.scoped-domain-leak",
              file: tw.file,
              line: tw.line,
              value: tw.raw,
              evidence: `${tw.raw} -> ${boundVar}`,
              clusterKey: `token.scoped-domain-leak:${twScopedDomain.name}:${boundVar}`,
              suggestion: `Replace scoped "${twScopedDomain.name}" class "${tw.raw}" (${boundVar}) with a global canonical token utility`,
              reason: `Tailwind class "${tw.raw}" binds scoped domain "${twScopedDomain.name}" token "${boundVar}" outside its allowedPaths`,
            });
            continue;
          }
          // Valid scoped-domain Tailwind utility inside allowedPaths: skip strictCanonicalTailwind warning
          continue;
        }

        // Strict canonical Tailwind whitelist check (catches legacy shadcn/HSL keys like bg-card, border-border, text-color-text-primary -> --legacy-*)
        if (
          spec.policies.strictCanonicalTailwind &&
          Object.keys(spec.canonicalTokens).length > 0 &&
          !canonical
        ) {
          pushFinding({
            tier: "T1",
            ruleId: "t1.non-canonical-tailwind-token",
            file: tw.file,
            line: tw.line,
            value: tw.raw,
            evidence: `${tw.raw} -> ${boundVar}`,
            clusterKey: `t1.non-canonical-tw:${baseClass}->${boundVar}`,
            suggestion: `Migrate ${tw.raw} (binds ${boundVar}) to an approved canonical semantic token`,
            reason: `Tailwind class ${tw.raw} binds non-canonical variable ${boundVar}`,
          });
        }
      }
    }
  }

  // 6. Evaluate frozenStylesheets monotonic-shrink governance locks
  const frozenSummaries = [];
  for (const frozen of frozenList) {
    const cssEntry = cssScanByRel.get(frozen.path) ?? null;
    const rawImports = frozenImportsByPath.get(frozen.path) ?? [];
    const allowedSet = new Set(frozen.allowedImporters);
    const actualImporterFiles = [...new Set(rawImports.map((i) => i.file))].sort();
    const actualImporterSet = new Set(actualImporterFiles);
    const unauthorizedImporters = [];
    const staleAllowedImporters = [];

    for (const imp of rawImports) {
      if (!allowedSet.has(imp.file)) {
        unauthorizedImporters.push(imp.file);
        if (isInScope(imp.file) || isInScope(frozen.path)) {
          pushFinding({
            tier: "P0",
            ruleId: "stylesheet.frozen-unauthorized-import",
            file: imp.file,
            line: imp.line,
            value: frozen.path,
            evidence: `${imp.evidence} (frozen: ${frozen.path})`,
            clusterKey: `stylesheet.frozen-unauthorized-import:${frozen.path}`,
            suggestion: `Remove import of frozen stylesheet "${frozen.path}" from "${imp.file}" and use canonical tokens/components instead`,
            reason: `Frozen stylesheet "${frozen.path}" is locked to its allowlist; new importers are forbidden`,
            unexemptable: true,
          });
        }
      }
    }

    for (const allowedFile of frozen.allowedImporters) {
      if (!actualImporterSet.has(allowedFile)) {
        staleAllowedImporters.push(allowedFile);
        if (isInScope(frozen.path) || isInScope(allowedFile)) {
          pushFinding({
            tier: "T0",
            ruleId: "stylesheet.frozen-stale-allowlist",
            file: frozen.path,
            line: 1,
            value: allowedFile,
            evidence: `allowedImporters contains "${allowedFile}" which no longer imports "${frozen.path}"`,
            clusterKey: `stylesheet.frozen-stale-allowlist:${frozen.path}`,
            suggestion: `Remove "${allowedFile}" from frozenStylesheets["${frozen.path}"].allowedImporters in spec.json`,
            reason: "Frozen stylesheet allowlist must shrink monotonically as imports are removed",
          });
        }
      }
    }

    const lineCount = cssEntry ? cssEntry.scanned.lineCount : 0;
    if (cssEntry && frozen.maxLines != null && lineCount > frozen.maxLines && isInScope(frozen.path)) {
      pushFinding({
        tier: "P0",
        ruleId: "stylesheet.frozen-max-lines-exceeded",
        file: frozen.path,
        line: frozen.maxLines + 1,
        value: `${lineCount}/${frozen.maxLines} lines`,
        evidence: `${frozen.path} has ${lineCount} lines (maxLines: ${frozen.maxLines})`,
        clusterKey: `stylesheet.frozen-max-lines-exceeded:${frozen.path}`,
        suggestion: `Reduce "${frozen.path}" to at most ${frozen.maxLines} lines; frozen stylesheets may only shrink`,
        reason: `Frozen stylesheet "${frozen.path}" exceeded maxLines (${lineCount} > ${frozen.maxLines})`,
      });
    }

    const controlSelectors = cssEntry ? (cssEntry.scanned.controlSelectors ?? []) : [];
    const controlSelectorFingerprints = [...new Set(controlSelectors.map((cs) => cs.fingerprint))].sort();
    if (cssEntry && frozen.forbidNewControlSelectors && isInScope(frozen.path)) {
      const allowedCtrlSet = frozen.allowedControlSelectors ? new Set(frozen.allowedControlSelectors) : null;
      for (const cs of controlSelectors) {
        if (allowedCtrlSet && (allowedCtrlSet.has(cs.fingerprint) || allowedCtrlSet.has(cs.selector))) {
          continue;
        }
        pushFinding({
          tier: "P0",
          ruleId: "stylesheet.frozen-control-selector",
          file: frozen.path,
          line: cs.line,
          value: cs.fingerprint,
          evidence: cs.evidence,
          clusterKey: `stylesheet.frozen-control-selector:${frozen.path}`,
          suggestion: `Remove control visual override "${cs.selector} { ${cs.cssProperty}: ... }" from frozen stylesheet "${frozen.path}"`,
          reason: `Frozen stylesheet "${frozen.path}" forbids control visual override selectors`,
        });
      }
    }

    frozenSummaries.push({
      path: frozen.path,
      exists: Boolean(cssEntry),
      lineCount,
      maxLines: frozen.maxLines,
      forbidNewControlSelectors: frozen.forbidNewControlSelectors,
      allowedImporters: [...frozen.allowedImporters].sort(),
      allowedImportersCount: frozen.allowedImporters.length,
      actualImporters: actualImporterFiles,
      actualImportersCount: actualImporterFiles.length,
      unauthorizedImporters: [...new Set(unauthorizedImporters)].sort(),
      staleAllowedImporters: [...new Set(staleAllowedImporters)].sort(),
      controlSelectorCount: controlSelectorFingerprints.length,
      controlSelectorFingerprints,
    });
  }

  const findings = stableSort(
    rawFindings,
    (f) => `${["P0", "T0", "T1", "T2"].indexOf(f.tier)}:${f.module}:${f.file}:${String(f.line).padStart(6, "0")}:${f.ruleId}`
  );

  // 7. Evaluate compliant transitional gaps (registry.gaps) — isolated from completed and exceptions
  const allRepoFiles = [...new Set([...collected.codeFiles, ...collected.cssFiles])].sort();
  const gapItems = (registry.gaps ?? []).map((gap) => {
    const matchedFiles = allRepoFiles.filter((rel) => matchGlobList(rel, gap.fallbackPaths));
    const relatedFindings = findings.filter((f) => matchGlobList(f.file, gap.fallbackPaths));
    const byTier = {
      p0: relatedFindings.filter((f) => f.tier === "P0").length,
      t0: relatedFindings.filter((f) => f.tier === "T0").length,
      t1: relatedFindings.filter((f) => f.tier === "T1").length,
      t2: relatedFindings.filter((f) => f.tier === "T2").length,
    };
    const gapModules = [
      ...new Set([
        ...matchedFiles.map((f) => resolveModuleName(f, spec.modules)),
        ...(matchedFiles.length === 0 && gap.location ? [resolveModuleName(gap.location, spec.modules)] : []),
      ]),
    ].sort();
    return {
      ...gap,
      matchedFiles,
      modules: gapModules,
      redlineViolations: relatedFindings.length,
      violationsByTier: byTier,
      compliant: relatedFindings.length === 0,
      backfillBatch: {
        gapId: gap.id,
        status: gap.status,
        targetCapability: gap.resolvedBy ?? gap.missingCapability,
        fallbackType: gap.fallbackType,
        files: matchedFiles,
        readyForBackfill: gap.status === "open" && matchedFiles.length > 0,
      },
    };
  });

  const gapsSummary = {
    total: gapItems.length,
    open: gapItems.filter((g) => g.status === "open").length,
    resolved: gapItems.filter((g) => g.status === "resolved").length,
    wontFix: gapItems.filter((g) => g.status === "wont-fix").length,
    compliantOpen: gapItems.filter((g) => g.status === "open" && g.compliant).length,
    violatingOpen: gapItems.filter((g) => g.status === "open" && !g.compliant).length,
    items: gapItems,
  };

  // Build module scoreboard (keep openGaps separate so transitional gaps never pollute completed/clean counts)
  const moduleMap = new Map();
  for (const mod of spec.modules) {
    moduleMap.set(mod.name, { module: mod.name, p0: 0, t0: 0, t1: 0, t2: 0, total: 0, openGaps: 0 });
  }
  for (const f of findings) {
    if (!moduleMap.has(f.module)) {
      moduleMap.set(f.module, { module: f.module, p0: 0, t0: 0, t1: 0, t2: 0, total: 0, openGaps: 0 });
    }
    const row = moduleMap.get(f.module);
    row[f.tier.toLowerCase()] += 1;
    row.total += 1;
  }
  for (const g of gapItems) {
    if (g.status !== "open") continue;
    for (const modName of g.modules) {
      if (!moduleMap.has(modName)) {
        moduleMap.set(modName, { module: modName, p0: 0, t0: 0, t1: 0, t2: 0, total: 0, openGaps: 0 });
      }
      moduleMap.get(modName).openGaps += 1;
    }
  }
  const modules = [...moduleMap.values()].sort((a, b) => b.total - a.total || b.openGaps - a.openGaps || a.module.localeCompare(b.module));

  // Build clusters grouped by tier & clusterKey
  const clusterMap = new Map();
  for (const f of findings) {
    const key = `${f.tier}::${f.clusterKey}`;
    if (!clusterMap.has(key)) {
      clusterMap.set(key, {
        tier: f.tier,
        clusterKey: f.clusterKey,
        ruleId: f.ruleId,
        count: 0,
        autofixable: f.autofixable,
        replacement: f.replacement,
        suggestion: f.suggestion,
        reason: f.reason,
        modules: new Set(),
        samples: [],
      });
    }
    const c = clusterMap.get(key);
    c.count += 1;
    c.modules.add(f.module);
    if (c.samples.length < 5) {
      c.samples.push({ file: f.file, line: f.line, value: f.value, evidence: f.evidence });
    }
  }
  const clusters = [...clusterMap.values()]
    .map((c) => ({ ...c, modules: [...c.modules].sort() }))
    .sort((a, b) => ["P0", "T0", "T1", "T2"].indexOf(a.tier) - ["P0", "T0", "T1", "T2"].indexOf(b.tier) || b.count - a.count);

  const totals = {
    p0: findings.filter((f) => f.tier === "P0").length,
    t0: findings.filter((f) => f.tier === "T0").length,
    t1: findings.filter((f) => f.tier === "T1").length,
    t2: findings.filter((f) => f.tier === "T2").length,
    total: findings.length,
    suppressed: suppressedByRegistry.length,
  };

  const scopedDomainSummaries = scopedDomains.map((d) => {
    const definedTokens = [...allCssDefs.keys()].filter((name) => name.startsWith(d.prefix)).sort();
    const missingDarkCount = findings.filter(
      (f) => f.ruleId === "p0.missing-dark-theme" && f.value.startsWith(d.prefix)
    ).length;
    const leakCount = findings.filter(
      (f) => f.ruleId === "token.scoped-domain-leak" && f.clusterKey.startsWith(`token.scoped-domain-leak:${d.name}:`)
    ).length;
    return {
      name: d.name,
      prefix: d.prefix,
      allowedPaths: d.allowedPaths,
      requireDark: d.requireDark,
      definedTokensCount: definedTokens.length,
      missingDarkCount,
      leakCount,
    };
  });

  const governance = {
    retiredTokensCount: retiredSet.size,
    retiredTokenResurrections: findings.filter((f) => f.ruleId === "token.retired-resurrection").length,
    frozenStylesheets: frozenSummaries,
    frozenStylesheetsCount: frozenSummaries.length,
    totalFrozenRemainingImporters: frozenSummaries.reduce((sum, f) => sum + f.actualImportersCount, 0),
    scopedDomains: scopedDomainSummaries,
    scopedDomainsCount: scopedDomainSummaries.length,
  };

  return {
    schema: "uitokenforge.sweep-report/2",
    generatedAt: generatedAt(),
    project: spec.project,
    specVersion: spec.version,
    repoRoot: root,
    scope: scopePrefix || ".",
    stats: {
      cssFilesScanned: cssScans.filter((c) => isInScope(c.rel)).length,
      codeFilesScanned: scannedCodeFiles,
      tailwindConfigFiles: twConfig.parsedFiles,
      tailwindColorKeysLoaded: twConfig.keys.size,
      cssVariablesDefined: allCssDefs.size,
    },
    governance,
    gaps: gapsSummary,
    totals,
    modules,
    clusters,
    findings,
    suppressedByRegistry,
  };
}

export async function inspectSweepGaps(repoRoot, options = {}) {
  const report = await sweepRepository(repoRoot, options);
  const filterId = options.gapId ? String(options.gapId).trim() : null;
  const filterStatus = options.status && options.status !== "all" ? String(options.status).trim() : null;

  const filtered = (report.gaps?.items ?? []).filter((g) => {
    if (filterId && g.id !== filterId) return false;
    if (filterStatus && g.status !== filterStatus) return false;
    return true;
  });

  return {
    schema: "uitokenforge.sweep-gaps/1",
    generatedAt: report.generatedAt,
    project: report.project,
    repoRoot: report.repoRoot,
    filters: { gapId: filterId, status: filterStatus ?? "all" },
    summary: {
      total: filtered.length,
      open: filtered.filter((g) => g.status === "open").length,
      resolved: filtered.filter((g) => g.status === "resolved").length,
      wontFix: filtered.filter((g) => g.status === "wont-fix").length,
      compliant: filtered.filter((g) => g.compliant).length,
      withRedlineViolations: filtered.filter((g) => !g.compliant).length,
      totalBackfillFiles: [...new Set(filtered.flatMap((g) => g.matchedFiles))].length,
    },
    gaps: filtered,
  };
}
