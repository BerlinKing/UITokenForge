import { access, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export const TAILWIND_PALETTE_FAMILIES = new Set([
  "slate", "gray", "zinc", "neutral", "stone",
  "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal",
  "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose",
]);

export const TAILWIND_PALETTE_SHADES = new Set([
  "50", "100", "200", "300", "400", "500", "600", "700", "800", "900", "950",
]);

export const TAILWIND_SPECIAL_COLORS = new Set(["white", "black"]);
export const TAILWIND_NEUTRAL_KEYWORDS = new Set(["transparent", "current", "inherit", "none"]);

export const COLOR_UTILITY_PREFIXES = new Set([
  "bg", "text", "border", "border-t", "border-r", "border-b", "border-l", "border-x", "border-y",
  "ring", "ring-offset", "outline", "fill", "stroke", "divide", "decoration",
  "from", "via", "to", "accent", "caret", "placeholder", "shadow",
]);

const TEXT_NON_COLOR_VALUES = new Set([
  "xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl",
  "left", "center", "right", "justify", "start", "end",
  "wrap", "nowrap", "balance", "pretty", "ellipsis", "clip",
]);

const BG_NON_COLOR_VALUES = new Set([
  "none", "fixed", "local", "scroll", "auto", "cover", "contain",
  "bottom", "center", "left", "left-bottom", "left-top", "right", "right-bottom", "right-top", "top",
  "repeat", "no-repeat", "repeat-x", "repeat-y", "repeat-round", "repeat-space",
  "origin-border", "origin-padding", "origin-content",
  "clip-border", "clip-padding", "clip-content", "clip-text",
  "gradient-to-t", "gradient-to-tr", "gradient-to-r", "gradient-to-br",
  "gradient-to-b", "gradient-to-bl", "gradient-to-l", "gradient-to-tl",
  "blend-normal", "blend-multiply", "blend-screen", "blend-overlay",
]);

const BORDER_NON_COLOR_VALUES = new Set([
  "0", "2", "4", "8", "solid", "dashed", "dotted", "double", "hidden", "none",
  "collapse", "separate", "spacing",
]);

const RING_NON_COLOR_VALUES = new Set(["0", "1", "2", "4", "8", "inset"]);
const OUTLINE_NON_COLOR_VALUES = new Set(["0", "1", "2", "4", "8", "none", "dashed", "dotted", "double", "offset-0", "offset-1", "offset-2", "offset-4", "offset-8"]);
const SHADOW_NON_COLOR_VALUES = new Set(["none", "sm", "md", "lg", "xl", "2xl", "inner", "subtle", "popover", "dialog", "panel", "floating", "canvas-floating", "focus-ring", "inner-highlight", "1"]);
const STROKE_NON_COLOR_VALUES = new Set(["0", "1", "2"]);

export function isNonColorUtilityValue(prefix, value) {
  if (!value) return true;
  if (TAILWIND_NEUTRAL_KEYWORDS.has(value)) return true;
  if (prefix === "text" && TEXT_NON_COLOR_VALUES.has(value)) return true;
  if (prefix === "bg" && (BG_NON_COLOR_VALUES.has(value) || value.startsWith("gradient-"))) return true;
  if (prefix.startsWith("border") && BORDER_NON_COLOR_VALUES.has(value)) return true;
  if ((prefix === "ring" || prefix === "ring-offset") && RING_NON_COLOR_VALUES.has(value)) return true;
  if (prefix === "outline" && OUTLINE_NON_COLOR_VALUES.has(value)) return true;
  if (prefix === "shadow" && SHADOW_NON_COLOR_VALUES.has(value)) return true;
  if (prefix === "stroke" && STROKE_NON_COLOR_VALUES.has(value)) return true;
  if (/^\[\d+(?:px|rem|em|%|vw|vh)\]$/.test(value)) return true;
  return false;
}

export function splitVariants(rawClass) {
  const variants = [];
  let current = "";
  let bracketDepth = 0;
  for (let i = 0; i < rawClass.length; i += 1) {
    const ch = rawClass[i];
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    if (ch === ":" && bracketDepth === 0) {
      variants.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  return { variants, base: current };
}

export function parseTailwindUtility(rawToken) {
  const token = rawToken.trim();
  if (!token || token.includes("${")) return null;
  const { variants, base: rawBase } = splitVariants(token);
  let base = rawBase;
  let important = false;
  if (base.startsWith("!")) {
    important = true;
    base = base.slice(1);
  }
  if (!base) return null;

  // Separate opacity modifier outside brackets (e.g. bg-amber-500/12 or bg-black/[0.08])
  let opacity = null;
  let bracketDepth = 0;
  let slashIndex = -1;
  for (let i = 0; i < base.length; i += 1) {
    const ch = base[i];
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "/" && bracketDepth === 0) {
      slashIndex = i;
      break;
    }
  }
  if (slashIndex > 0) {
    opacity = base.slice(slashIndex + 1);
    base = base.slice(0, slashIndex);
  }

  // Match longest color utility prefix first (e.g. ring-offset-, border-t-, bg-, text-)
  const sortedPrefixes = [...COLOR_UTILITY_PREFIXES].sort((a, b) => b.length - a.length);
  for (const prefix of sortedPrefixes) {
    if (base.startsWith(`${prefix}-`)) {
      const value = base.slice(prefix.length + 1);
      return {
        raw: token,
        variants,
        important,
        prefix,
        value,
        opacity,
        isFocusVariant: variants.some((v) => v === "focus" || v === "focus-visible" || v === "focus-within"),
        isDarkVariant: variants.includes("dark"),
      };
    }
  }

  // Bare ring / outline classes (e.g. focus-visible:ring, focus:outline-none)
  if (base === "ring" || base === "outline") {
    return {
      raw: token,
      variants,
      important,
      prefix: base,
      value: "",
      opacity,
      isFocusVariant: variants.some((v) => v === "focus" || v === "focus-visible" || v === "focus-within"),
      isDarkVariant: variants.includes("dark"),
    };
  }

  return null;
}

export function isTailwindPaletteColor(value) {
  if (!value) return false;
  if (TAILWIND_SPECIAL_COLORS.has(value)) return { kind: "special", family: value, shade: null };
  const match = value.match(/^([a-z]+)-(\d{2,3})$/);
  if (match && TAILWIND_PALETTE_FAMILIES.has(match[1]) && TAILWIND_PALETTE_SHADES.has(match[2])) {
    return { kind: "palette", family: match[1], shade: match[2] };
  }
  return false;
}

function propNameText(node, sf) {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) {
    return node.text;
  }
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return node.getText(sf).replace(/^['"`]|['"`]$/g, "");
}

function collectObjectColorKeys(node, sf, prefix, outKeys, outVarBindings, symbolMap) {
  if (!node) return;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    collectObjectColorKeys(node.expression, sf, prefix, outKeys, outVarBindings, symbolMap);
    return;
  }
  if (ts.isIdentifier(node)) {
    const resolved = symbolMap.get(node.text);
    if (resolved && resolved !== node) {
      collectObjectColorKeys(resolved, sf, prefix, outKeys, outVarBindings, symbolMap);
    }
    return;
  }
  if (!ts.isObjectLiteralExpression(node)) return;

  for (const prop of node.properties) {
    if (ts.isSpreadAssignment(prop)) {
      collectObjectColorKeys(prop.expression, sf, prefix, outKeys, outVarBindings, symbolMap);
      continue;
    }
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = propNameText(prop.name, sf);
    if (!key) continue;
    const nextKey = key === "DEFAULT" ? prefix : (prefix ? `${prefix}-${key}` : key);
    const init = prop.initializer;
    if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
      if (nextKey) {
        outKeys.add(nextKey);
        const varMatch = init.text.match(/var\(\s*(--[A-Za-z0-9_-]+)/);
        if (varMatch) outVarBindings.set(nextKey, varMatch[1]);
      }
    } else if (ts.isObjectLiteralExpression(init) || ts.isIdentifier(init) || ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) {
      collectObjectColorKeys(init, sf, nextKey, outKeys, outVarBindings, symbolMap);
    } else if (nextKey) {
      outKeys.add(nextKey);
    }
  }
}

const COLOR_THEME_SECTION_MAP = {
  colors: "global",
  backgroundColor: "background",
  textColor: "text",
  placeholderColor: "text",
  caretColor: "text",
  borderColor: "stroke",
  outlineColor: "stroke",
  ringColor: "stroke",
  divideColor: "stroke",
  stroke: "stroke",
  fill: "icon",
  accentColor: "action",
};

async function resolveRelativeImport(baseDir, specifier) {
  const candidates = [
    specifier,
    `${specifier}.ts`,
    `${specifier}.js`,
    `${specifier}.mjs`,
    `${specifier}.cjs`,
    path.join(specifier, "index.ts"),
    path.join(specifier, "index.js"),
    path.join(specifier, "index.mjs"),
  ];
  for (const cand of candidates) {
    const full = path.resolve(baseDir, cand);
    if (await exists(full)) return full;
  }
  return null;
}

async function parseSingleTailwindFile(filePath, visited, buckets, parsedFiles) {
  const abs = path.resolve(filePath);
  if (buckets.root && !abs.startsWith(buckets.root + path.sep)) throw new Error("Config outside project");
  if (visited.has(abs) || !(await exists(abs))) return;
  if (buckets.root && await realpath(abs) !== abs) throw new Error("Config symlink refused");
  visited.add(abs);
  parsedFiles.push(abs);

  const text = await readFile(abs, "utf8");
  const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const symbolMap = new Map();
  const importedFiles = [];

  const collectSymbols = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      symbolMap.set(node.name.text, node.initializer);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith(".")) importedFiles.push(spec);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.startsWith(".")
    ) {
      importedFiles.push(node.arguments[0].text);
    }
    ts.forEachChild(node, collectSymbols);
  };
  collectSymbols(sf);

  const visit = (node) => {
    if (ts.isPropertyAssignment(node)) {
      const name = propNameText(node.name, sf);
      const bucketName = COLOR_THEME_SECTION_MAP[name];
      if (bucketName) {
        if (!buckets.scopedKeys.has(bucketName)) buckets.scopedKeys.set(bucketName, new Set());
        if (!buckets.scopedBindings.has(bucketName)) buckets.scopedBindings.set(bucketName, new Map());
        const keySet = buckets.scopedKeys.get(bucketName);
        const bindMap = buckets.scopedBindings.get(bucketName);
        collectObjectColorKeys(node.initializer, sf, "", keySet, bindMap, symbolMap);
        for (const k of keySet) buckets.keys.add(k);
        for (const [k, v] of bindMap.entries()) {
          if (!buckets.varBindings.has(k) || bucketName === "global") {
            buckets.varBindings.set(k, v);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const baseDir = path.dirname(abs);
  for (const relSpec of importedFiles) {
    const target = await resolveRelativeImport(baseDir, relSpec);
    if (target) {
      await parseSingleTailwindFile(target, visited, buckets, parsedFiles);
    }
  }
}

export async function loadTailwindConfigKeys(repoRoot, candidateRelPaths = [], extraAllowedKeys = [], confined = false) {
  const buckets = {
    root: confined ? await realpath(repoRoot) : null,
    keys: new Set(extraAllowedKeys),
    varBindings: new Map(),
    scopedKeys: new Map([["global", new Set(extraAllowedKeys)]]),
    scopedBindings: new Map([["global", new Map()]]),
  };
  const parsedFiles = [];
  const visited = new Set();

  for (const rel of candidateRelPaths) {
    const abs = path.resolve(repoRoot, rel);
    await parseSingleTailwindFile(abs, visited, buckets, parsedFiles);
  }

  const hasScopedConfig = [...buckets.scopedKeys.entries()].some(
    ([name, set]) => name !== "global" && set.size > 0
  );

  return {
    keys: buckets.keys,
    varBindings: buckets.varBindings,
    scopedKeys: buckets.scopedKeys,
    scopedBindings: buckets.scopedBindings,
    hasScopedConfig,
    parsedFiles: parsedFiles.map((f) => path.relative(repoRoot, f).replace(/\\/g, "/")),
    hasConfig: parsedFiles.length > 0 || extraAllowedKeys.length > 0,
    resolveForProperty(key, usageProp) {
      const scopedSet = buckets.scopedKeys.get(usageProp);
      if (scopedSet && scopedSet.has(key)) {
        return {
          existsInScope: true,
          scope: usageProp,
          boundVar: buckets.scopedBindings.get(usageProp)?.get(key) ?? null,
        };
      }
      const globalSet = buckets.scopedKeys.get("global");
      if (globalSet && globalSet.has(key)) {
        return {
          existsInScope: true,
          scope: "global",
          boundVar: buckets.scopedBindings.get("global")?.get(key) ?? null,
        };
      }
      return {
        existsInScope: false,
        existsInOtherScope: buckets.keys.has(key),
        scope: null,
        boundVar: buckets.varBindings.get(key) ?? null,
      };
    },
  };
}
