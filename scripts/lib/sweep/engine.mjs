import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { generatedAt, sha, stableSort } from "../utils.mjs";
import { scanAstFile } from "./ast-scanner.mjs";
import { scanCssFile } from "./css-scanner.mjs";
import { historyMatch, loadRegistry, loadSpec, matchGlobList, validateRegistry, validateSpec } from "./schema.mjs";
import {
  isNonColorUtilityValue,
  isTailwindPaletteColor,
  loadTailwindConfigKeys,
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

  for (const rel of collected.cssFiles) {
    if (!options.strictHistory && matchGlobList(rel, registry.ignoredPaths)) continue;
    const text = await readFile(path.join(root, rel), "utf8");
    const isTokenDefFile =
      matchGlobList(rel, spec.tokenDefinitionFiles) ||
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

  const pushFinding = (item) => {
    const mod = resolveModuleName(item.file, spec.modules);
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
    };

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

  // 3. Evaluate P0 missing dark theme overrides on canonical tokens
  if (spec.policies.checkDarkTheme) {
    for (const [tokenName, meta] of Object.entries(spec.canonicalTokens)) {
      if (!meta.requireDark) continue;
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
  }

  // Helper to evaluate any var(--*) reference
  const evaluateVarRef = (ref, { isTokenDefFile = false, isVariableAssignment = false } = {}) => {
    const varName = ref.name;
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

    // Undefined CSS variable check (P0)
    if (!allCssDefs.has(varName) && !spec.canonicalTokens[varName] && !spec.primitives.has(varName)) {
      if (/^--(?:color|bg|text|border|stroke|icon|surface|action|functional|brand|theme)-/i.test(varName)) {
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

  // 4. Evaluate CSS findings within scope
  for (const { rel, isTokenDefFile, scanned } of cssScans) {
    if (!isInScope(rel)) continue;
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
  }

  // 5. Scan TS/TSX/JS/JSX files within scope via TypeScript AST
  let scannedCodeFiles = 0;
  for (const rel of collected.codeFiles) {
    if (!isInScope(rel)) continue;
    if (!options.strictHistory && matchGlobList(rel, registry.ignoredPaths)) continue;
    scannedCodeFiles += 1;
    const text = await readFile(path.join(root, rel), "utf8");
    const astResult = scanAstFile(rel, text);

    for (const ref of astResult.varReferences) {
      evaluateVarRef(ref, { isTokenDefFile: false, isVariableAssignment: false });
    }
    for (const raw of astResult.rawColors) {
      evaluateRawColor(raw);
    }

    for (const tw of astResult.tailwindClasses) {
      const baseClass = tw.value ? `${tw.prefix}-${tw.value}` : tw.prefix;
      const baseWithOpacity = tw.opacity ? `${baseClass}/${tw.opacity}` : baseClass;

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

  const findings = stableSort(
    rawFindings,
    (f) => `${["P0", "T0", "T1", "T2"].indexOf(f.tier)}:${f.module}:${f.file}:${String(f.line).padStart(6, "0")}:${f.ruleId}`
  );

  // Build module scoreboard
  const moduleMap = new Map();
  for (const mod of spec.modules) {
    moduleMap.set(mod.name, { module: mod.name, p0: 0, t0: 0, t1: 0, t2: 0, total: 0 });
  }
  for (const f of findings) {
    if (!moduleMap.has(f.module)) {
      moduleMap.set(f.module, { module: f.module, p0: 0, t0: 0, t1: 0, t2: 0, total: 0 });
    }
    const row = moduleMap.get(f.module);
    row[f.tier.toLowerCase()] += 1;
    row.total += 1;
  }
  const modules = [...moduleMap.values()].sort((a, b) => b.total - a.total || a.module.localeCompare(b.module));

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
    totals,
    modules,
    clusters,
    findings,
    suppressedByRegistry,
  };
}
