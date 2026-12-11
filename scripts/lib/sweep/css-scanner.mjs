export const RAW_COLOR_REGEX =
  /(?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|(?:rgba?|hsla?|oklch|oklab|color-mix)\(\s*[^)]+\))/gi;

const VAR_REF_REGEX = /var\(\s*(--[A-Za-z0-9_-]+)/g;
const FOCUS_SELECTOR_REGEX = /:(?:focus|focus-visible)\b/i;
const INPUT_SELECTOR_REGEX = /\b(?:input|textarea|select|contenteditable)\b/i;
const FOCUS_VISUAL_PROP_REGEX = /^(?:outline|outline-color|outline-width|outline-style|outline-offset|box-shadow|border|border-color)$/i;

function stripCssCommentsPreserveLines(text) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (!inSingle && !inDouble && ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble && text[i - 1] !== "\\") inSingle = !inSingle;
    else if (ch === '"' && !inSingle && text[i - 1] !== "\\") inDouble = !inDouble;
    out += ch;
  }
  return out;
}

function classifyScope(selectorStack) {
  const joined = selectorStack.join(" ");
  if (
    /(?:^|[\s,>~+])\.dark(?:\b|[\s,>~+.:[])/i.test(joined) ||
    /\[data-theme\s*=\s*["']?dark["']?\]/i.test(joined) ||
    /prefers-color-scheme\s*:\s*dark/i.test(joined)
  ) {
    return "dark";
  }
  if (
    /(?:^|[\s,>~+]):root(?:\b|[\s,>~+.:[])/i.test(joined) ||
    /\[data-theme\s*=\s*["']?light["']?\]/i.test(joined) ||
    /(?:^|[\s,>~+])html(?:\b|[\s,>~+.:[])/i.test(joined)
  ) {
    return "root";
  }
  return "other";
}

export function extractColorLiterals(value) {
  if (!value || /data:image\//i.test(value) || /url\(/i.test(value)) return [];
  // Skip pure token-based color-mix(...) expressions (e.g. color-mix(in srgb, var(--color-...) 20%, transparent))
  const withoutTokenColorMix = value.replace(
    /color-mix\(\s*[^;{}]*var\(\s*--[A-Za-z0-9_-]+\s*\)[^;{}]*\)/gi,
    (match) => (/#[0-9a-f]{3,8}\b/i.test(match) ? match : "")
  );
  const matches = [];
  RAW_COLOR_REGEX.lastIndex = 0;
  let m;
  while ((m = RAW_COLOR_REGEX.exec(withoutTokenColorMix)) !== null) {
    const raw = m[0];
    if (/^color-mix\(/i.test(raw) && /var\(--/.test(raw) && !/#[0-9a-f]{3,8}/i.test(raw)) {
      continue;
    }
    matches.push(raw);
  }
  return matches;
}

export function scanCssFile(relPath, text, { isTokenDefFile = false } = {}) {
  const clean = stripCssCommentsPreserveLines(text);
  const definitions = [];
  const references = [];
  const rawColors = [];
  const focusRules = [];

  const selectorStack = [];
  let buffer = "";
  let line = 1;
  let declStartLine = 1;

  const flushDeclaration = (declText, declLine) => {
    const trimmed = declText.trim();
    if (!trimmed || trimmed.startsWith("@")) return;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) return;
    const prop = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (!prop || !val) return;

    const scope = classifyScope(selectorStack);
    const selector = selectorStack.join(" > ");

    if (prop.startsWith("--")) {
      definitions.push({
        name: prop,
        value: val,
        file: relPath,
        line: declLine,
        scope,
        selector,
        isTokenDefFile,
      });
    }

    // Track var(--...) references
    VAR_REF_REGEX.lastIndex = 0;
    let vm;
    while ((vm = VAR_REF_REGEX.exec(val)) !== null) {
      references.push({
        name: vm[1],
        cssProperty: prop,
        file: relPath,
        line: declLine,
        scope,
        selector,
        evidence: `${prop}: ${val}`,
        isTokenDefFile,
        isVariableAssignment: prop.startsWith("--"),
      });
    }

    // Track raw colors in non-token-definition declarations
    const isColorProp =
      !prop.startsWith("--") &&
      /(?:color|background|border|outline|fill|stroke|shadow|caret|accent|column-rule)/i.test(prop);
    if (isColorProp || (prop.startsWith("--") && !isTokenDefFile)) {
      for (const literal of extractColorLiterals(val)) {
        rawColors.push({
          value: literal,
          cssProperty: prop,
          file: relPath,
          line: declLine,
          scope,
          selector,
          evidence: `${prop}: ${val}`,
        });
      }
    }

    // Track focus visual styles on non-input selectors
    if (
      FOCUS_SELECTOR_REGEX.test(selector) &&
      !INPUT_SELECTOR_REGEX.test(selector) &&
      FOCUS_VISUAL_PROP_REGEX.test(prop) &&
      !/^(?:none|0|0px|transparent)$/i.test(val.replace(/!important/i, "").trim())
    ) {
      focusRules.push({
        file: relPath,
        line: declLine,
        selector,
        cssProperty: prop,
        value: val,
        evidence: `${selector} { ${prop}: ${val} }`,
      });
    }
  };

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "\n") {
      line += 1;
      buffer += ch;
      continue;
    }
    if (ch === "{") {
      const sel = buffer.replace(/\s+/g, " ").trim();
      selectorStack.push(sel);
      buffer = "";
      declStartLine = line;
      continue;
    }
    if (ch === "}") {
      flushDeclaration(buffer, declStartLine);
      selectorStack.pop();
      buffer = "";
      declStartLine = line;
      continue;
    }
    if (ch === ";") {
      flushDeclaration(buffer, declStartLine);
      buffer = "";
      declStartLine = line;
      continue;
    }
    if (!buffer.trim() && !/\s/.test(ch)) {
      declStartLine = line;
    }
    buffer += ch;
  }

  return { definitions, references, rawColors, focusRules };
}
