import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { scanCssFile } from "./css-scanner.mjs";
import { REGISTRY_SCHEMA, SPEC_SCHEMA } from "./schema.mjs";
import { loadTailwindConfigKeys } from "./tailwind-config.mjs";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".nuxt", ".turbo", ".cache",
  "coverage", "out", "storybook-static", ".storybook-out", "__snapshots__",
]);

const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]);
const CSS_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const TAILWIND_CONFIG_REGEX = /^tailwind\.(?:config|preset)\.[cm]?[jt]s$/i;
const TEST_FILE_REGEX = /(?:^|\/)(?:__tests__|__mocks__|fixtures)\/|\.(?:test|spec|stories)\.[jt]sx?$/i;

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function readPackageJson(dir) {
  const pkgPath = path.join(dir, "package.json");
  if (!(await fileExists(pkgPath))) return null;
  try {
    return JSON.parse(await readFile(pkgPath, "utf8"));
  } catch {
    return null;
  }
}

async function walkRepo(root, current, out) {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".storybook") continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(current, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      await walkRepo(root, full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (TAILWIND_CONFIG_REGEX.test(entry.name)) out.tailwindConfigs.push(rel);
      if (TEST_FILE_REGEX.test(rel)) continue;
      if (CSS_EXTS.has(ext)) out.cssFiles.push(rel);
      else if (CODE_EXTS.has(ext)) out.codeFiles.push(rel);
      else if (/^\.(?:html?|vue|svelte|mdx?|json|ya?ml|astro)$/.test(ext)) out.extraFiles?.push(rel);
    }
  }
}

function inferTokenProperty(varName) {
  const lower = varName.toLowerCase();
  if (/-(?:bg|background|surface|scrim|overlay|backdrop|canvas-background)(?:-|$)/.test(lower)) return "background";
  if (/-(?:text|foreground|fg|font-color|placeholder)(?:-|$)/.test(lower)) return "text";
  if (/-(?:icon)(?:-|$)/.test(lower)) return "icon";
  if (/-(?:stroke|border|line|divider|outline|ring)(?:-|$)/.test(lower)) return "stroke";
  if (/-(?:action|brand|accent|primary|secondary|cta|button)(?:-|$)/.test(lower)) return "action";
  if (/-(?:functional|success|warning|error|danger|info|status)(?:-|$)/.test(lower)) return "functional";
  if (/-(?:on-media|media)(?:-|$)/.test(lower)) return "on-media";
  return "any";
}

function isLikelyPrimitive(varName, defs) {
  // Primitives do not change across light/dark and typically carry numeric palette scales
  if (defs.dark.length > 0) return false;
  return /^--color-(?:neutral|gray|grey|slate|zinc|stone|alpha|black|white|red|orange|amber|yellow|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|pink|rose)-\d+/i.test(varName);
}

function isLikelyColorVar(varName, value) {
  if (/^--(?:color|bg|background|text|fg|foreground|border|stroke|icon|surface|action|functional|brand|accent|ring|shadow-color)-/i.test(varName)) {
    return true;
  }
  if (!value) return false;
  return /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|oklch|oklab)\()/i.test(value.trim());
}

export function detectModules(allFiles) {
  const codeAndCss = [...allFiles.codeFiles, ...allFiles.cssFiles];
  const topGroups = new Map();

  // Check if monorepo layout (apps/* or packages/*)
  const monorepoRoots = new Set();
  for (const rel of codeAndCss) {
    const parts = rel.split("/");
    if ((parts[0] === "apps" || parts[0] === "packages") && parts.length >= 2) {
      monorepoRoots.add(`${parts[0]}/${parts[1]}`);
    }
  }

  if (monorepoRoots.size > 0) {
    const modules = [];
    for (const dir of [...monorepoRoots].sort()) {
      const name = dir
        .split("/")
        .map((seg) => seg.replace(/(^|[-_])([a-z])/g, (_, _s, ch) => ch.toUpperCase()))
        .join("/");
      modules.push({ name, paths: [`${dir}/**`] });
    }
    return { layout: "monorepo", modules };
  }

  // Single-app layout: group by src/pages/*, src/app/*, src/features/*, src/modules/*, src/*
  for (const rel of codeAndCss) {
    const parts = rel.split("/");
    let bucket;
    if (parts[0] === "src" && parts.length >= 3 && ["pages", "app", "features", "modules", "routes", "views"].includes(parts[1])) {
      bucket = `src/${parts[1]}/${parts[2]}`;
    } else if (parts[0] === "src" && parts.length >= 2) {
      bucket = `src/${parts[1]}`;
    } else if (parts[0] === "app" && parts.length >= 2) {
      bucket = `app/${parts[1]}`;
    } else {
      bucket = parts[0] || "root";
    }
    topGroups.set(bucket, (topGroups.get(bucket) ?? 0) + 1);
  }

  const modules = [...topGroups.keys()]
    .sort()
    .filter((dir) => !/\.[a-z0-9]+$/i.test(dir))
    .map((dir) => ({
      name: dir,
      paths: [`${dir}/**`],
    }));

  return { layout: "single-app", modules };
}

export async function inventoryFiles(root, extraFiles) {
  const files = { cssFiles: [], codeFiles: [], tailwindConfigs: [] };
  await walkRepo(root, root, extraFiles ? {...files,extraFiles} : files);
  return files;
}

const KNOWN_SCOPED_DOMAIN_NAMES = [
  "commerce", "marketing", "pricing", "billing", "promo", "campaign", "enterprise", "vip", "membership", "checkout",
];

function detectScopedDomainCandidates(files, allCssDefs) {
  const allPaths = [...files.codeFiles, ...files.cssFiles];
  const candidates = [];

  for (const domainName of KNOWN_SCOPED_DOMAIN_NAMES) {
    const prefix = `--${domainName}-`;
    const matchedVars = [...allCssDefs.entries()].filter(([name]) => name.startsWith(prefix));
    const dirPattern = new RegExp(`(^|.*/)(${domainName})/`, "i");
    const allowedDirs = new Set();
    for (const rel of allPaths) {
      const m = rel.match(dirPattern);
      if (m) {
        allowedDirs.add(`${m[1]}${m[2]}/**`);
      }
    }

    if (matchedVars.length === 0 && allowedDirs.size === 0) continue;

    const defFiles = new Set();
    let hasDark = false;
    for (const [, defs] of matchedVars) {
      for (const d of [...defs.root, ...defs.dark, ...defs.other]) {
        defFiles.add(d.file);
      }
      if (defs.dark.length > 0) hasDark = true;
    }

    const allowedPaths = [...allowedDirs].sort();
    candidates.push({
      name: domainName,
      prefix,
      tokenDefinitionFiles: [...defFiles].sort(),
      allowedPaths: allowedPaths.length > 0 ? allowedPaths : [`**/${domainName}/**`],
      requireDark: hasDark || matchedVars.length > 0,
      detectedTokenCount: matchedVars.length,
      detectedDirectoryCount: allowedPaths.length,
    });
  }

  return candidates;
}

export async function discoverProject(repoRoot, { inventoryOnly = false } = {}) {
  const root = path.resolve(repoRoot);
  const pkg = inventoryOnly ? null : await readPackageJson(root);
  const rawName = pkg?.name ? String(pkg.name).replace(/^@[^/]+\//, "") : path.basename(root);

  const files = await inventoryFiles(root);

  const { layout, modules } = detectModules(files);

  // Filter out tooling/docs configs from primary tailwind configs unless no other exist
  const primaryTwConfigs = files.tailwindConfigs.filter((f) => !/^(?:tooling|docs)\//.test(f));
  const selectedTwConfigs = primaryTwConfigs.length > 0 ? primaryTwConfigs : files.tailwindConfigs;
  const twConfig = await loadTailwindConfigKeys(root, inventoryOnly ? [] : selectedTwConfigs, []);

  // Inspect CSS files for token definitions, dark theme selectors, and Tailwind v4 @theme
  const allCssDefs = new Map();
  const cssFileStats = [];
  let hasTailwindV4 = false;
  let hasDarkClass = false;
  let hasDataThemeDark = false;
  let hasMediaPrefersDark = false;

  for (const rel of files.cssFiles) {
    if (/^(?:tooling|docs)\//.test(rel)) continue;
    const text = await readFile(path.join(root, rel), "utf8");
    if (/@import\s+["']tailwindcss["']|@theme\b/.test(text)) hasTailwindV4 = true;
    if (/\.dark\b/.test(text)) hasDarkClass = true;
    if (/\[data-theme\s*=\s*["']?dark["']?\]/.test(text)) hasDataThemeDark = true;
    if (/prefers-color-scheme\s*:\s*dark/.test(text)) hasMediaPrefersDark = true;

    const scanned = scanCssFile(rel, text, { isTokenDefFile: true });
    cssFileStats.push({ file: rel, defCount: scanned.definitions.length });
    for (const def of scanned.definitions) {
      if (!allCssDefs.has(def.name)) allCssDefs.set(def.name, { root: [], dark: [], other: [] });
      allCssDefs.get(def.name)[def.scope].push(def);
    }
  }

  const tokenDefinitionFiles = cssFileStats
    .filter((s) => s.defCount >= 5 || /(?:tokens?|theme|variables|primitives)\.(?:css|scss)$/i.test(s.file))
    .sort((a, b) => b.defCount - a.defCount)
    .map((s) => s.file);

  const suggestedScopedDomains = detectScopedDomainCandidates(files, allCssDefs);
  const autoScopedDomains = suggestedScopedDomains
    .filter((d) => d.detectedTokenCount > 0)
    .map(({ name, prefix, tokenDefinitionFiles: tdf, allowedPaths, requireDark }) => ({
      name,
      prefix,
      tokenDefinitionFiles: tdf,
      allowedPaths,
      requireDark,
    }));
  const scopedDomainPrefixes = autoScopedDomains.map((d) => d.prefix);

  const canonicalTokens = {};
  const primitives = [];

  for (const [varName, defs] of [...allCssDefs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (scopedDomainPrefixes.some((p) => varName.startsWith(p))) continue;
    const sampleVal = defs.root[0]?.value ?? defs.dark[0]?.value ?? defs.other[0]?.value ?? "";
    if (!isLikelyColorVar(varName, sampleVal)) continue;
    if (isLikelyPrimitive(varName, defs)) {
      primitives.push(varName);
    } else if (defs.root.length > 0 || defs.dark.length > 0) {
      canonicalTokens[varName] = {
        property: inferTokenProperty(varName),
        requireDark: defs.dark.length > 0,
      };
    }
  }

  // Infer Tailwind token prefix (e.g. "color-" if many keys start with it)
  const colorPrefixedCount = [...twConfig.keys].filter((k) => k.startsWith("color-")).length;
  const tailwindTokenPrefix = colorPrefixedCount >= 3 ? "color-" : "";

  // Detect optional ignored directories that actually exist in this repo
  const ignoredPaths = [];
  for (const candidate of ["tooling", "docs", "scripts", "e2e", "storybook"]) {
    if (await fileExists(path.join(root, candidate))) {
      ignoredPaths.push(`${candidate}/**`);
    }
  }

  const hasDarkTheme = hasDarkClass || hasDataThemeDark || hasMediaPrefersDark;
  const tailwindStyle = twConfig.hasScopedConfig
    ? "route-a-scoped"
    : twConfig.hasConfig
      ? "route-b-global"
      : hasTailwindV4
        ? "tailwind-v4-css"
        : "none";

  const profile = {
    project: rawName,
    repoRoot: root,
    layout,
    codeFileCount: files.codeFiles.length,
    cssFileCount: files.cssFiles.length,
    moduleCount: modules.length,
    tailwind: {
      style: tailwindStyle,
      configFiles: selectedTwConfigs,
      colorKeyCount: twConfig.keys.size,
      hasTailwindV4,
    },
    themes: {
      hasDarkTheme,
      mechanisms: [
        ...(hasDarkClass ? [".dark"] : []),
        ...(hasDataThemeDark ? ['[data-theme="dark"]'] : []),
        ...(hasMediaPrefersDark ? ["prefers-color-scheme: dark"] : []),
      ],
    },
    tokenDefinitionFiles,
    detectedCanonicalColorTokens: Object.keys(canonicalTokens).length,
    detectedPrimitiveColorTokens: primitives.length,
    suggestedScopedDomains,
    governanceLocks: {
      retiredTokensGuarded: 0,
      frozenStylesheetsTracked: 0,
      frozenRemainingImporters: 0,
    },
  };

  const spec = {
    schema: SPEC_SCHEMA,
    project: rawName,
    version: "1.0",
    tokenDefinitionFiles,
    tailwindConfigFiles: selectedTwConfigs,
    modules,
    canonicalTokens,
    primitives,
    legacyTokens: {},
    retiredTokens: [],
    frozenStylesheets: [],
    scopedDomains: autoScopedDomains,
    scales: {},
    policies: {
      focusRing: "none",
      enforceCrossProperty: true,
      checkDarkTheme: hasDarkTheme,
      checkTailwindPalette: twConfig.hasConfig || hasTailwindV4,
      checkUnknownTailwindTokens: Boolean(tailwindTokenPrefix),
      checkTailwindCascade: true,
      strictCanonicalTailwind: Object.keys(canonicalTokens).length > 0 && twConfig.hasConfig,
      tailwindTokenPrefix,
      t1ColorPatterns: [],
    },
  };

  const registry = {
    schema: REGISTRY_SCHEMA,
    project: rawName,
    ignoredPaths,
    exceptions: [],
    decisions: [],
    gaps: [],
  };

  return { profile, spec, registry };
}

export async function writeInitArtifacts(discovery, outDir, { force = false } = {}) {
  const absDir = path.resolve(outDir);
  const specFile = path.join(absDir, "spec.json");
  const registryFile = path.join(absDir, "registry.json");

  if (!force) {
    if (await fileExists(specFile)) throw new Error(`Refusing to overwrite existing ${specFile} (pass --force to overwrite)`);
    if (await fileExists(registryFile)) throw new Error(`Refusing to overwrite existing ${registryFile} (pass --force to overwrite)`);
  }

  await mkdir(absDir, { recursive: true });
  await writeFile(specFile, `${JSON.stringify(discovery.spec, null, 2)}\n`, "utf8");
  await writeFile(registryFile, `${JSON.stringify(discovery.registry, null, 2)}\n`, "utf8");
  return { specFile, registryFile };
}

export function formatInitTerminal(discovery, written = null) {
  const p = discovery.profile;
  const lines = [];
  lines.push(`UITokenForge v2 Init — ${p.project}`);
  lines.push(`Layout: ${p.layout} (${p.moduleCount} modules) | Files: ${p.codeFileCount} code, ${p.cssFileCount} CSS`);
  lines.push(
    `Tailwind: ${p.tailwind.style} (${p.tailwind.colorKeyCount} color keys from ${p.tailwind.configFiles.length} config files)`
  );
  lines.push(
    `Themes: ${p.themes.hasDarkTheme ? p.themes.mechanisms.join(", ") : "single-theme (no dark mode detected)"}`
  );
  lines.push(
    `Tokens detected: ${p.detectedCanonicalColorTokens} canonical color tokens, ${p.detectedPrimitiveColorTokens} primitives`
  );
  const locks = p.governanceLocks ?? {
    retiredTokensGuarded: discovery.spec.retiredTokens?.length ?? 0,
    frozenStylesheetsTracked: discovery.spec.frozenStylesheets?.length ?? 0,
    frozenRemainingImporters: (discovery.spec.frozenStylesheets ?? []).reduce(
      (sum, f) => sum + (f.allowedImporters?.length ?? 0),
      0
    ),
  };
  lines.push(
    `Retirement locks: ${locks.retiredTokensGuarded} retired tokens guarded | ` +
    `${locks.frozenStylesheetsTracked} frozen stylesheets (${locks.frozenRemainingImporters} remaining importers)`
  );
  if (p.tokenDefinitionFiles.length > 0) {
    lines.push(`Token definition files: ${p.tokenDefinitionFiles.slice(0, 5).join(", ")}`);
  }
  if (p.suggestedScopedDomains?.length > 0) {
    lines.push("");
    lines.push("Suggested Scoped Domains:");
    for (const d of p.suggestedScopedDomains) {
      lines.push(
        `  - ${d.name} (prefix: ${d.prefix}, tokens: ${d.detectedTokenCount}, allowedPaths: ${d.allowedPaths.join(", ")})`
      );
    }
  }
  lines.push("");
  lines.push("Detected Modules:");
  for (const m of discovery.spec.modules.slice(0, 12)) {
    lines.push(`  - ${m.name} (${m.paths.join(", ")})`);
  }
  if (discovery.spec.modules.length > 12) {
    lines.push(`  ... and ${discovery.spec.modules.length - 12} more`);
  }
  if (written) {
    lines.push("");
    lines.push(`Written:\n  - ${written.specFile}\n  - ${written.registryFile}`);
  } else {
    lines.push("");
    lines.push("Dry-run preview only. Re-run with --out <directory> to write spec.json and registry.json.");
  }
  return lines.join("\n");
}
