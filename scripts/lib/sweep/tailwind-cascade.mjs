import { access, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import postcss from "postcss";
import { scanAstFile } from "./ast-scanner.mjs";
import { splitVariants } from "./tailwind-config.mjs";

const PSEUDO_ELEMENTS = new Set([
  "before", "after", "placeholder", "file", "marker", "selection", "first-line", "first-letter", "backdrop",
]);

const INTERACTIVE_PSEUDO_VARIANTS = new Set([
  "hover", "focus", "focus-visible", "focus-within", "active", "checked", "disabled",
]);

const STANDARD_MEDIA_BREAKPOINTS = {
  sm: { minPx: 640, maxPx: Infinity, minInc: true, maxInc: true, rawMin: 640, unit: "px" },
  md: { minPx: 768, maxPx: Infinity, minInc: true, maxInc: true, rawMin: 768, unit: "px" },
  lg: { minPx: 1024, maxPx: Infinity, minInc: true, maxInc: true, rawMin: 1024, unit: "px" },
  xl: { minPx: 1280, maxPx: Infinity, minInc: true, maxInc: true, rawMin: 1280, unit: "px" },
  "2xl": { minPx: 1536, maxPx: Infinity, minInc: true, maxInc: true, rawMin: 1536, unit: "px" },
  "max-sm": { minPx: 0, maxPx: 640, minInc: true, maxInc: false, rawMax: 640, unit: "px" },
  "max-md": { minPx: 0, maxPx: 768, minInc: true, maxInc: false, rawMax: 768, unit: "px" },
  "max-lg": { minPx: 0, maxPx: 1024, minInc: true, maxInc: false, rawMax: 1024, unit: "px" },
  "max-xl": { minPx: 0, maxPx: 1280, minInc: true, maxInc: false, rawMax: 1280, unit: "px" },
  "max-2xl": { minPx: 0, maxPx: 1536, minInc: true, maxInc: false, rawMax: 1536, unit: "px" },
};

const SHORTHAND_LONGHANDS = {
  mask: new Set([
    "mask-image", "mask-mode", "mask-repeat", "mask-position",
    "mask-clip", "mask-origin", "mask-size", "mask-composite",
    "-webkit-mask-image", "-webkit-mask-repeat", "-webkit-mask-position",
    "-webkit-mask-clip", "-webkit-mask-origin", "-webkit-mask-size", "-webkit-mask-composite",
  ]),
  "-webkit-mask": new Set([
    "-webkit-mask-image", "-webkit-mask-repeat", "-webkit-mask-position",
    "-webkit-mask-clip", "-webkit-mask-origin", "-webkit-mask-size", "-webkit-mask-composite",
    "mask-image", "mask-mode", "mask-repeat", "mask-position",
    "mask-clip", "mask-origin", "mask-size", "mask-composite",
  ]),
  background: new Set([
    "background-image", "background-size", "background-position",
    "background-position-x", "background-position-y", "background-repeat",
    "background-origin", "background-clip", "background-attachment", "background-color",
  ]),
  animation: new Set([
    "animation-name", "animation-duration", "animation-timing-function",
    "animation-delay", "animation-iteration-count", "animation-direction",
    "animation-fill-mode", "animation-play-state",
  ]),
  border: new Set([
    "border-width", "border-style", "border-color",
    "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
    "border-top-style", "border-right-style", "border-bottom-style", "border-left-style",
    "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  ]),
  "border-top": new Set(["border-top-width", "border-top-style", "border-top-color"]),
  "border-right": new Set(["border-right-width", "border-right-style", "border-right-color"]),
  "border-bottom": new Set(["border-bottom-width", "border-bottom-style", "border-bottom-color"]),
  "border-left": new Set(["border-left-width", "border-left-style", "border-left-color"]),
  outline: new Set(["outline-width", "outline-style", "outline-color", "outline-offset"]),
  transition: new Set([
    "transition-property", "transition-duration", "transition-timing-function", "transition-delay",
  ]),
};

const SHORTHAND_SPLIT_HINTS = {
  mask: "[mask-image:...], [mask-clip:...], [mask-origin:...], [mask-repeat:...]",
  "-webkit-mask": "[-webkit-mask-image:...], [-webkit-mask-clip:...], [-webkit-mask-origin:...]",
  background: "[background-image:...], [background-color:...], bg-cover / bg-center",
  animation: "[animation-name:...], [animation-duration:...], [animation-timing-function:...]",
  border: "[border-width:...], [border-style:...], [border-color:...] (or standard border-* utilities)",
  "border-top": "[border-top-width:...], [border-top-style:...], [border-top-color:...]",
  "border-right": "[border-right-width:...], [border-right-style:...], [border-right-color:...]",
  "border-bottom": "[border-bottom-width:...], [border-bottom-style:...], [border-bottom-color:...]",
  "border-left": "[border-left-width:...], [border-left-style:...], [border-left-color:...]",
  outline: "[outline-width:...], [outline-style:...], [outline-color:...], [outline-offset:...]",
  transition: "[transition-property:...], [transition-duration:...], [transition-timing-function:...]",
};

const BG_SIZE_VALUES = new Set(["auto", "cover", "contain"]);
const BG_POSITION_VALUES = new Set([
  "bottom", "center", "left", "left-bottom", "left-top",
  "right", "right-bottom", "right-top", "top",
]);
const BG_REPEAT_VALUES = new Set([
  "repeat", "no-repeat", "repeat-x", "repeat-y", "repeat-round", "repeat-space",
]);
const BG_ATTACHMENT_VALUES = new Set(["fixed", "local", "scroll"]);
const BORDER_WIDTH_VALUES = new Set(["0", "2", "4", "8"]);
const BORDER_STYLE_VALUES = new Set(["solid", "dashed", "dotted", "double", "hidden", "none"]);
const TEXT_SIZE_VALUES = new Set([
  "xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl",
]);
const DISPLAY_UTILITIES = new Set([
  "block", "inline-block", "inline", "flex", "inline-flex", "grid", "inline-grid", "hidden", "contents",
]);
const FLEX_DIRECTION_UTILITIES = new Set([
  "flex-row", "flex-col", "flex-row-reverse", "flex-col-reverse",
]);

function canCoexist(branchesA = [], branchesB = []) {
  if (branchesA.length === 0 || branchesB.length === 0) return true;
  const mapA = new Map();
  for (const tag of branchesA) {
    const idx = tag.indexOf(":");
    if (idx > 0) mapA.set(tag.slice(0, idx), tag.slice(idx + 1));
  }
  for (const tag of branchesB) {
    const idx = tag.indexOf(":");
    if (idx <= 0) continue;
    const id = tag.slice(0, idx);
    const choice = tag.slice(idx + 1);
    if (mapA.has(id) && mapA.get(id) !== choice) {
      return false;
    }
  }
  return true;
}

function toPx(num, unit) {
  const n = Number(num);
  if (!Number.isFinite(n)) return NaN;
  const u = (unit || "px").toLowerCase();
  if (u === "rem" || u === "em") return n * 16;
  return n;
}

function parseWidthBounds(normalizedQuery) {
  let minPx = 0;
  let maxPx = Infinity;
  let minInc = true;
  let maxInc = true;
  let hasMin = false;
  let hasMax = false;
  let rawMin = null;
  let rawMinUnit = "px";
  let rawMax = null;
  let rawMaxUnit = "px";

  // min-width: 768px / min-inline-size: 48rem
  const minRegex = /\bmin-(?:width|inline-size)\s*:\s*([0-9.]+)(px|rem|em)\b/gi;
  let m;
  while ((m = minRegex.exec(normalizedQuery)) !== null) {
    const px = toPx(m[1], m[2]);
    if (px >= minPx) {
      minPx = px;
      minInc = true;
      hasMin = true;
      rawMin = Number(m[1]);
      rawMinUnit = m[2].toLowerCase();
    }
  }

  // max-width: 1439.98px / max-inline-size: 89.99rem
  const maxRegex = /\bmax-(?:width|inline-size)\s*:\s*([0-9.]+)(px|rem|em)\b/gi;
  while ((m = maxRegex.exec(normalizedQuery)) !== null) {
    const px = toPx(m[1], m[2]);
    if (px <= maxPx) {
      maxPx = px;
      maxInc = true;
      hasMax = true;
      rawMax = Number(m[1]);
      rawMaxUnit = m[2].toLowerCase();
    }
  }

  // Range syntax: 768px <= width <= 1439.98px
  const doubleRangeRegex = /([0-9.]+)(px|rem|em)\s*(<=|<)\s*(?:width|inline-size)\s*(<=|<)\s*([0-9.]+)(px|rem|em)/gi;
  while ((m = doubleRangeRegex.exec(normalizedQuery)) !== null) {
    const lo = toPx(m[1], m[2]);
    const hi = toPx(m[5], m[6]);
    if (lo >= minPx) {
      minPx = lo;
      minInc = m[3] === "<=";
      hasMin = true;
      rawMin = Number(m[1]);
      rawMinUnit = m[2].toLowerCase();
    }
    if (hi <= maxPx) {
      maxPx = hi;
      maxInc = m[4] === "<=";
      hasMax = true;
      rawMax = Number(m[5]);
      rawMaxUnit = m[6].toLowerCase();
    }
  }

  // Single range syntax: width >= 768px, width < 1440px
  const rightRangeRegex = /\b(?:width|inline-size)\s*(>=|>|<=|<)\s*([0-9.]+)(px|rem|em)\b/gi;
  while ((m = rightRangeRegex.exec(normalizedQuery)) !== null) {
    const op = m[1];
    const px = toPx(m[2], m[3]);
    if (op === ">=" || op === ">") {
      if (px >= minPx) {
        minPx = px;
        minInc = op === ">=";
        hasMin = true;
        rawMin = Number(m[2]);
        rawMinUnit = m[3].toLowerCase();
      }
    } else if (px <= maxPx) {
      maxPx = px;
      maxInc = op === "<=";
      hasMax = true;
      rawMax = Number(m[2]);
      rawMaxUnit = m[3].toLowerCase();
    }
  }

  if (!hasMin && !hasMax) return null;
  return { minPx, maxPx, minInc, maxInc, hasMin, hasMax, rawMin, rawMinUnit, rawMax, rawMaxUnit };
}

function intervalsOverlap(a, b) {
  if (!a || !b) return true;
  if (a.maxPx < b.minPx) return false;
  if (b.maxPx < a.minPx) return false;
  if (a.maxPx === b.minPx && (!a.maxInc || !b.minInc)) return false;
  if (b.maxPx === a.minPx && (!b.maxInc || !a.minInc)) return false;
  return true;
}

function parseQueryVariant(variant) {
  if (!variant) return null;

  // Arbitrary @container variant: [@container_x_(min-width:768px)]
  if (/^\[@container(?:_|\s|\()/i.test(variant) && variant.endsWith("]")) {
    const inner = variant.slice(1, -1).replace(/_/g, " ").trim();
    const nameMatch = inner.match(/^@container\s+([A-Za-z0-9_-]+)\s*\(/i);
    const containerName = nameMatch ? nameMatch[1] : "";
    const bounds = parseWidthBounds(inner);
    return { kind: "container", raw: variant, normalized: inner, containerName, bounds };
  }

  // Arbitrary @media variant: [@media(min-width:768px)] or [@media_(min-width:768px)]
  if (/^\[@media(?:_|\s|\()/i.test(variant) && variant.endsWith("]")) {
    const inner = variant.slice(1, -1).replace(/_/g, " ").trim();
    const bounds = parseWidthBounds(inner);
    return { kind: "media", raw: variant, normalized: inner, containerName: null, bounds };
  }

  // Standard Tailwind responsive variants: sm, md, lg, xl, 2xl, max-md, min-[...], max-[...]
  if (STANDARD_MEDIA_BREAKPOINTS[variant]) {
    const b = STANDARD_MEDIA_BREAKPOINTS[variant];
    return {
      kind: "media",
      raw: variant,
      normalized: variant,
      containerName: null,
      bounds: {
        minPx: b.minPx,
        maxPx: b.maxPx,
        minInc: b.minInc,
        maxInc: b.maxInc,
        hasMin: b.minPx > 0,
        hasMax: Number.isFinite(b.maxPx),
        rawMin: b.rawMin ?? null,
        rawMinUnit: b.unit,
        rawMax: b.rawMax ?? null,
        rawMaxUnit: b.unit,
      },
    };
  }

  const minArb = variant.match(/^min-\[([0-9.]+)(px|rem|em)\]$/i);
  if (minArb) {
    const px = toPx(minArb[1], minArb[2]);
    return {
      kind: "media",
      raw: variant,
      normalized: variant,
      containerName: null,
      bounds: {
        minPx: px, maxPx: Infinity, minInc: true, maxInc: true,
        hasMin: true, hasMax: false, rawMin: Number(minArb[1]), rawMinUnit: minArb[2].toLowerCase(),
      },
    };
  }

  const maxArb = variant.match(/^max-\[([0-9.]+)(px|rem|em)\]$/i);
  if (maxArb) {
    const px = toPx(maxArb[1], maxArb[2]);
    return {
      kind: "media",
      raw: variant,
      normalized: variant,
      containerName: null,
      bounds: {
        minPx: 0, maxPx: px, minInc: true, maxInc: false,
        hasMin: false, hasMax: true, rawMax: Number(maxArb[1]), rawMaxUnit: maxArb[2].toLowerCase(),
      },
    };
  }

  return null;
}

function isDescendantArbitraryVariant(variant) {
  if (!variant || !variant.startsWith("[") || !variant.endsWith("]")) return false;
  const inner = variant.slice(1, -1).trim();
  if (!inner.startsWith("&")) return false;
  // Descendant / child / sibling combinator after &: &_..., &>..., &+..., &~...
  // Do NOT match self-state like [&:hover], [&[data-open]], [&.active]
  return /^&(?:_|>|~|\+|\s)/.test(inner);
}

function inferStandardCssProperty(base) {
  if (!base) return null;

  // Strip opacity modifier outside brackets (e.g. bg-red-500/50 -> bg-red-500)
  let clean = base;
  let depth = 0;
  for (let i = 0; i < clean.length; i += 1) {
    if (clean[i] === "[") depth += 1;
    else if (clean[i] === "]") depth = Math.max(0, depth - 1);
    else if (clean[i] === "/" && depth === 0) {
      clean = clean.slice(0, i);
      break;
    }
  }

  if (DISPLAY_UTILITIES.has(clean)) return "display";
  if (FLEX_DIRECTION_UTILITIES.has(clean)) return "flex-direction";
  if (clean === "border") return "border-width";
  if (clean === "rounded") return "border-radius";

  if (clean.startsWith("bg-")) {
    const val = clean.slice(3);
    if (BG_SIZE_VALUES.has(val) || /^\[(?:length|size):/.test(val)) return "background-size";
    if (BG_POSITION_VALUES.has(val) || /^\[position:/.test(val)) return "background-position";
    if (BG_REPEAT_VALUES.has(val)) return "background-repeat";
    if (BG_ATTACHMENT_VALUES.has(val)) return "background-attachment";
    if (val.startsWith("clip-")) return "background-clip";
    if (val.startsWith("origin-")) return "background-origin";
    if (
      val === "none" ||
      val.startsWith("gradient-to-") ||
      /^\[(?:image:|url\(|(?:linear|radial|conic)-gradient\()/i.test(val)
    ) {
      return "background-image";
    }
    if (val.startsWith("blend-") || val.startsWith("opacity-")) return null;
    return "background-color";
  }

  if (clean.startsWith("border-")) {
    const val = clean.slice(7);
    if (BORDER_WIDTH_VALUES.has(val) || /^\[length:/.test(val) || /^\[\d/.test(val)) return "border-width";
    if (BORDER_STYLE_VALUES.has(val)) return "border-style";
    if (/^(?:t|r|b|l|x|y)(?:-(?:0|2|4|8))?$/.test(val)) {
      const side = { t: "top", r: "right", b: "bottom", l: "left" }[val[0]];
      return side ? `border-${side}-width` : "border-width";
    }
    if (/^(?:t|r|b|l)-/.test(val)) {
      const side = { t: "top", r: "right", b: "bottom", l: "left" }[val[0]];
      return side ? `border-${side}-color` : "border-color";
    }
    if (val === "collapse" || val === "separate" || val.startsWith("spacing")) return null;
    return "border-color";
  }

  if (clean.startsWith("outline-")) {
    const val = clean.slice(8);
    if (val.startsWith("offset-")) return "outline-offset";
    if (/^(?:0|1|2|4|8)$/.test(val)) return "outline-width";
    if (/^(?:none|dashed|dotted|double|solid)$/.test(val)) return "outline-style";
    return "outline-color";
  }

  if (clean.startsWith("duration-")) return "transition-duration";
  if (clean.startsWith("delay-")) return "transition-delay";
  if (clean.startsWith("ease-")) return "transition-timing-function";

  if (clean.startsWith("grid-cols-")) return "grid-template-columns";
  if (clean.startsWith("grid-rows-")) return "grid-template-rows";
  if (clean.startsWith("col-span-")) return "grid-column";
  if (clean.startsWith("row-span-")) return "grid-row";
  if (clean.startsWith("columns-")) return "columns";
  if (clean.startsWith("gap-x-")) return "column-gap";
  if (clean.startsWith("gap-y-")) return "row-gap";
  if (clean.startsWith("gap-")) return "gap";
  if (clean.startsWith("px-")) return "padding-inline";
  if (clean.startsWith("py-")) return "padding-block";
  if (clean.startsWith("pt-")) return "padding-top";
  if (clean.startsWith("pr-")) return "padding-right";
  if (clean.startsWith("pb-")) return "padding-bottom";
  if (clean.startsWith("pl-")) return "padding-left";
  if (clean.startsWith("p-")) return "padding";
  if (clean.startsWith("mx-")) return "margin-inline";
  if (clean.startsWith("my-")) return "margin-block";
  if (clean.startsWith("mt-")) return "margin-top";
  if (clean.startsWith("mr-")) return "margin-right";
  if (clean.startsWith("mb-")) return "margin-bottom";
  if (clean.startsWith("ml-")) return "margin-left";
  if (clean.startsWith("m-")) return "margin";
  if (clean.startsWith("min-w-")) return "min-width";
  if (clean.startsWith("max-w-")) return "max-width";
  if (clean.startsWith("w-")) return "width";
  if (clean.startsWith("min-h-")) return "min-height";
  if (clean.startsWith("max-h-")) return "max-height";
  if (clean.startsWith("h-")) return "height";
  if (clean.startsWith("rounded-")) return "border-radius";
  if (clean.startsWith("opacity-")) return "opacity";
  if (clean.startsWith("z-")) return "z-index";
  if (clean.startsWith("text-")) {
    const val = clean.slice(5);
    if (TEXT_SIZE_VALUES.has(val) || /^\[\d+(?:\.\d+)?(?:px|rem|em)\]$/i.test(val) || /^\[length:/.test(val)) {
      return "font-size";
    }
    if (/^(?:left|center|right|justify|start|end)$/.test(val)) return "text-align";
    if (/^(?:wrap|nowrap|balance|pretty|ellipsis|clip)$/.test(val)) return null;
    return "color";
  }

  return null;
}

export function parseCascadeToken(rawToken, line = 1, branches = []) {
  const raw = String(rawToken || "").trim();
  if (!raw || raw.includes("${")) return null;

  const { variants, base: rawBase } = splitVariants(raw);
  let base = rawBase;
  let important = false;
  if (base.startsWith("!")) {
    important = true;
    base = base.slice(1);
  }
  if (base.endsWith("!")) {
    important = true;
    base = base.slice(0, -1);
  }
  if (!base) return null;

  let isArbitraryProperty = false;
  let isCssVar = false;
  let cssProperty = null;
  let arbitraryValue = null;

  if (base.startsWith("[") && base.endsWith("]")) {
    const inner = base.slice(1, -1);
    const colonIdx = inner.indexOf(":");
    if (colonIdx > 0) {
      const propCandidate = inner.slice(0, colonIdx).trim();
      const valCandidate = inner.slice(colonIdx + 1).trim();
      if (/^--[A-Za-z0-9_-]+$/.test(propCandidate)) {
        isArbitraryProperty = true;
        isCssVar = true;
        cssProperty = propCandidate;
        arbitraryValue = valCandidate;
      } else if (/^-?[a-z][a-z0-9-]*$/i.test(propCandidate)) {
        isArbitraryProperty = true;
        cssProperty = propCandidate.toLowerCase();
        arbitraryValue = valCandidate;
      }
    }
  } else {
    cssProperty = inferStandardCssProperty(base);
  }

  const queries = [];
  const nonQueryVariants = [];
  let pseudoElement = null;
  let hasDescendantSelector = false;

  for (const v of variants) {
    const q = parseQueryVariant(v);
    if (q) {
      queries.push(q);
    } else {
      nonQueryVariants.push(v);
    }
    if (PSEUDO_ELEMENTS.has(v)) pseudoElement = v;
    if (isDescendantArbitraryVariant(v)) hasDescendantSelector = true;
  }

  const nonQueryKey = [...nonQueryVariants].sort().join(":");
  const variantKey = [...variants].sort().join(":");

  return {
    raw,
    line,
    branches,
    variants,
    base,
    important,
    isArbitraryProperty,
    isCssVar,
    cssProperty,
    arbitraryValue,
    queries,
    nonQueryKey,
    variantKey,
    pseudoElement,
    hasDescendantSelector,
  };
}

function buildMutuallyExclusiveSuggestion(tokA, qA, tokB, qB) {
  const bA = qA.bounds;
  const bB = qB.bounds;
  if (bA?.hasMin && bB?.hasMin && (!bA.hasMax || !bB.hasMax)) {
    const [lowerQ, higherQ] = bA.minPx <= bB.minPx ? [qA, qB] : [qB, qA];
    if (higherQ.bounds.rawMin != null && lowerQ.bounds.rawMin != null) {
      const unit = higherQ.bounds.rawMinUnit || "px";
      const epsilon = unit === "px" ? 0.02 : 0.001;
      const maxVal = Number((higherQ.bounds.rawMin - epsilon).toFixed(unit === "px" ? 2 : 3));
      const cName = lowerQ.containerName ? `${lowerQ.containerName} ` : "";
      return `Use mutually exclusive @container ranges, e.g. @container ${cName}(min-width:${lowerQ.bounds.rawMin}${lowerQ.bounds.rawMinUnit} and max-width:${maxVal}${unit}) so Tailwind output order cannot invert breakpoints`;
    }
  }
  return `Make ${qA.raw} and ${qB.raw} mutually exclusive (e.g. min-width:768px and max-width:1439.98px) so Tailwind arbitrary variant ordering cannot invert the cascade`;
}

function buildDescendantPseudoFix(rawToken, variants, base, descIdx, pseudoIdx) {
  const descVar = variants[descIdx];
  const pseudo = variants[pseudoIdx];
  const inner = descVar.slice(1, -1);
  const rewrittenInner = inner
    .split(",")
    .map((part) => `${part.trim()}:${pseudo}`)
    .join(",");
  const nextVariants = variants
    .map((v, idx) => (idx === descIdx ? `[${rewrittenInner}]` : v))
    .filter((_, idx) => idx !== pseudoIdx);
  return `${nextVariants.join(":")}:${base}`;
}

export function detectTailwindCascadeIssues(relPath, astResult) {
  const findings = [];
  const groups = astResult.elementClassGroups ?? [];
  const localComponentInlineVars = astResult.localComponentInlineVars ?? {};

  for (const group of groups) {
    const parsedTokens = [];
    for (const t of group.tokens ?? []) {
      const parsed = parseCascadeToken(t.raw, t.line, t.branches);
      if (parsed) parsedTokens.push(parsed);
    }

    // Rule 3: tailwind.descendant-pseudo-leak (T0)
    for (const tok of parsedTokens) {
      for (let i = 0; i < tok.variants.length; i += 1) {
        if (!isDescendantArbitraryVariant(tok.variants[i])) continue;
        for (let j = i + 1; j < tok.variants.length; j += 1) {
          if (!INTERACTIVE_PSEUDO_VARIANTS.has(tok.variants[j])) continue;
          const pseudo = tok.variants[j];
          const fixed = buildDescendantPseudoFix(
            tok.raw,
            tok.variants,
            tok.important ? `!${tok.base}` : tok.base,
            i,
            j
          );
          findings.push({
            tier: "T0",
            ruleId: "tailwind.descendant-pseudo-leak",
            file: relPath,
            line: tok.line,
            value: tok.raw,
            evidence: tok.raw,
            clusterKey: `tailwind.descendant-pseudo-leak:${tok.variants[i]}:${pseudo}`,
            suggestion: `Rewrite to ${fixed} so :${pseudo} binds to the child selector instead of leaking onto the parent container`,
            reason: `Tailwind compiles "${tok.variants[i]}:${pseudo}:..." with :${pseudo} on the parent container (&:${pseudo} ...) rather than the descendant`,
            autofixable: false,
            replacement: null,
          });
          break;
        }
      }
    }

    // Rule 1: tailwind.container-media-order-inversion (P0)
    const reportedContainerPairs = new Set();
    for (let i = 0; i < parsedTokens.length; i += 1) {
      const a = parsedTokens[i];
      if (!a.cssProperty || a.queries.length === 0) continue;
      for (let j = i + 1; j < parsedTokens.length; j += 1) {
        const b = parsedTokens[j];
        if (!b.cssProperty || b.queries.length === 0) continue;
        if (a.cssProperty !== b.cssProperty) continue;
        if (a.nonQueryKey !== b.nonQueryKey) continue;
        if (!canCoexist(a.branches, b.branches)) continue;

        const qA = a.queries[a.queries.length - 1];
        const qB = b.queries[b.queries.length - 1];

        // Case A: Both arbitrary @container with overlapping intervals
        if (qA.kind === "container" && qB.kind === "container") {
          if (qA.raw === qB.raw) continue;
          if (qA.containerName && qB.containerName && qA.containerName !== qB.containerName) continue;
          if (!qA.bounds || !qB.bounds) continue;
          if (!intervalsOverlap(qA.bounds, qB.bounds)) continue;

          const pairKey = [a.raw, b.raw].sort().join(" || ");
          if (reportedContainerPairs.has(pairKey)) continue;
          reportedContainerPairs.add(pairKey);

          findings.push({
            tier: "P0",
            ruleId: "tailwind.container-media-order-inversion",
            file: relPath,
            line: Math.min(a.line, b.line),
            value: `${a.raw} + ${b.raw}`,
            evidence: `${a.raw} | ${b.raw}`,
            clusterKey: `tailwind.container-media-order-inversion:${a.cssProperty}`,
            suggestion: buildMutuallyExclusiveSuggestion(a, qA, b, qB),
            reason: `Overlapping arbitrary @container variants override "${a.cssProperty}" on the same element; Tailwind 3 may emit them in inverted order`,
            autofixable: false,
            replacement: null,
          });
        } else if (
          (qA.kind === "container" && qB.kind === "media") ||
          (qA.kind === "media" && qB.kind === "container")
        ) {
          // Case B: Arbitrary @container mixed with @media on the same property
          const pairKey = [a.raw, b.raw].sort().join(" || ");
          if (reportedContainerPairs.has(pairKey)) continue;
          reportedContainerPairs.add(pairKey);

          findings.push({
            tier: "P0",
            ruleId: "tailwind.container-media-order-inversion",
            file: relPath,
            line: Math.min(a.line, b.line),
            value: `${a.raw} + ${b.raw}`,
            evidence: `${a.raw} | ${b.raw}`,
            clusterKey: `tailwind.container-media-order-inversion:${a.cssProperty}:mixed-query`,
            suggestion: `Unify "${a.cssProperty}" overrides onto either mutually exclusive @container ranges or @media queries instead of mixing ${qA.raw} with ${qB.raw}`,
            reason: `Mixing arbitrary @container (${qA.kind === "container" ? qA.raw : qB.raw}) and @media (${qA.kind === "media" ? qA.raw : qB.raw}) on "${a.cssProperty}" is vulnerable to Tailwind 3 cascade order inversion`,
            autofixable: false,
            replacement: null,
          });
        }
      }
    }

    // Rule 2: tailwind.shorthand-resets-longhand (P0)
    const reportedShorthandKeys = new Set();
    for (let i = 0; i < parsedTokens.length; i += 1) {
      const sh = parsedTokens[i];
      if (!sh.isArbitraryProperty || !sh.cssProperty) continue;
      const longhandSet = SHORTHAND_LONGHANDS[sh.cssProperty];
      if (!longhandSet) continue;

      const collidingLonghands = [];
      for (let j = 0; j < parsedTokens.length; j += 1) {
        if (i === j) continue;
        const lh = parsedTokens[j];
        if (!lh.cssProperty || !longhandSet.has(lh.cssProperty)) continue;
        if (sh.variantKey !== lh.variantKey) continue;
        if (!canCoexist(sh.branches, lh.branches)) continue;
        collidingLonghands.push(lh);
      }

      if (collidingLonghands.length > 0) {
        const dedupKey = `${sh.variantKey}:${sh.cssProperty}:${sh.raw}`;
        if (reportedShorthandKeys.has(dedupKey)) continue;
        reportedShorthandKeys.add(dedupKey);

        const longhandRaws = [...new Set(collidingLonghands.map((l) => l.raw))];
        const splitHint = SHORTHAND_SPLIT_HINTS[sh.cssProperty] || `explicit longhand properties instead of [${sh.cssProperty}:...]`;
        findings.push({
          tier: "P0",
          ruleId: "tailwind.shorthand-resets-longhand",
          file: relPath,
          line: sh.line,
          value: `${sh.raw} + ${longhandRaws.join(", ")}`,
          evidence: `${sh.raw} | ${longhandRaws.join(" | ")}`,
          clusterKey: `tailwind.shorthand-resets-longhand:${sh.cssProperty}`,
          suggestion: `Split shorthand ${sh.raw} into independent longhands (${splitHint}) so Tailwind 3 output order cannot reset ${longhandRaws.join(", ")}`,
          reason: `Arbitrary shorthand "${sh.cssProperty}" combined with longhand(s) on the same element/pseudo-element can silently reset longhands depending on Tailwind CSS output order`,
          autofixable: false,
          replacement: null,
        });
      }
    }

    // Rule 4: tailwind.inline-var-shadowing (T1)
    const selfInlineVars = new Map((group.inlineCssVars ?? []).map((v) => [v.name, v]));
    const descInlineVars = new Map((group.descendantInlineCssVars ?? []).map((v) => [v.name, v]));
    const compInlineVars = new Map(
      (group.tagName && localComponentInlineVars[group.tagName] ? localComponentInlineVars[group.tagName] : []).map(
        (v) => [v.name, v]
      )
    );

    const reportedShadowVars = new Set();
    for (const tok of parsedTokens) {
      if (!tok.isCssVar || tok.important) continue;
      const varName = tok.cssProperty;

      let matchedInline = null;
      let relation = null;
      if (!tok.hasDescendantSelector && selfInlineVars.has(varName)) {
        matchedInline = selfInlineVars.get(varName);
        relation = "same-element";
      } else if (tok.hasDescendantSelector && descInlineVars.has(varName)) {
        matchedInline = descInlineVars.get(varName);
        relation = "descendant-element";
      } else if (!tok.hasDescendantSelector && compInlineVars.has(varName)) {
        matchedInline = compInlineVars.get(varName);
        relation = "component-target";
      }

      if (!matchedInline) continue;
      const key = `${tok.raw}:${relation}`;
      if (reportedShadowVars.has(key)) continue;
      reportedShadowVars.add(key);

      const importantExample = tok.variants.length
        ? `${tok.variants.join(":")}:!${tok.base}`
        : `!${tok.base}`;

      findings.push({
        tier: "T1",
        ruleId: "tailwind.inline-var-shadowing",
        file: relPath,
        line: tok.line,
        value: tok.raw,
        evidence: `${tok.raw} vs style={{ "${varName}": ${matchedInline.value} }} (line ${matchedInline.line})`,
        clusterKey: `tailwind.inline-var-shadowing:${varName}`,
        suggestion: `Use ${importantExample} or move "${varName}" out of inline style={{ ... }} into a Tailwind class so the override is not shadowed`,
        reason: `Inline style "${varName}" (${relation}) has higher specificity than non-!important arbitrary variable class ${tok.raw}`,
        autofixable: false,
        replacement: null,
      });
    }
  }

  return findings;
}

async function resolveHostTailwind(startDirs) {
  for (const dir of startDirs) {
    let curr = path.resolve(dir);
    while (true) {
      const pkgPath = path.join(curr, "package.json");
      try {
        await access(pkgPath);
        const req = createRequire(pkgPath);
        const twPath = req.resolve("tailwindcss");
        const twMod = req(twPath);
        return { plugin: twMod.default ?? twMod, resolvedFrom: twPath };
      } catch {
        // continue walking upward
      }
      const parent = path.dirname(curr);
      if (parent === curr) break;
      curr = parent;
    }
  }
  return null;
}

function extractPseudoFromCompiledSelector(selector) {
  const m = selector.match(/::?(before|after|placeholder|marker|selection|backdrop)\b/i);
  return m ? m[1].toLowerCase() : "base";
}

function analyzeCompiledCssOrder(cssText) {
  const root = postcss.parse(cssText);
  const inversions = [];

  // Track declarations emitted in order:
  // 1) container/media breakpoints per property+pseudo
  // 2) longhands followed later by their shorthand on the same pseudo
  const queryDecls = [];
  const propDecls = [];
  let order = 0;

  root.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    const rule = decl.parent;
    if (!rule || rule.type !== "rule") return;
    const selector = rule.selector || "";
    const pseudo = extractPseudoFromCompiledSelector(selector);

    const atRules = [];
    let curr = rule.parent;
    while (curr && curr.type === "atrule") {
      atRules.push({ name: curr.name.toLowerCase(), params: curr.params });
      curr = curr.parent;
    }

    order += 1;
    propDecls.push({ order, prop, value: decl.value, selector, pseudo, atRules });

    for (const ar of atRules) {
      if (ar.name === "container" || ar.name === "media") {
        const bounds = parseWidthBounds(ar.params);
        queryDecls.push({
          order,
          kind: ar.name,
          params: ar.params,
          bounds,
          prop,
          value: decl.value,
          selector,
          pseudo,
        });
      }
    }
  });

  // Check compiled breakpoint inversions: wider min-width emitted BEFORE narrower min-width
  for (let i = 0; i < queryDecls.length; i += 1) {
    const first = queryDecls[i];
    for (let j = i + 1; j < queryDecls.length; j += 1) {
      const second = queryDecls[j];
      if (first.prop !== second.prop || first.pseudo !== second.pseudo) continue;
      if (first.kind === "container" && second.kind === "container") {
        if (first.bounds && second.bounds && intervalsOverlap(first.bounds, second.bounds)) {
          if (first.bounds.hasMin && second.bounds.hasMin && first.bounds.minPx > second.bounds.minPx) {
            inversions.push({
              ruleId: "tailwind.container-media-order-inversion",
              property: first.prop,
              earlier: `@container ${first.params} { ${first.prop}: ${first.value} }`,
              later: `@container ${second.params} { ${second.prop}: ${second.value} }`,
              reason: `Compiled CSS emits wider @container (${first.params}) before narrower overlapping @container (${second.params}), causing the narrower rule to win on wide screens`,
            });
          }
        }
      }
    }
  }

  // Check compiled shorthand resetting an earlier longhand on the same pseudo-element
  for (let i = 0; i < propDecls.length; i += 1) {
    const first = propDecls[i];
    for (let j = i + 1; j < propDecls.length; j += 1) {
      const second = propDecls[j];
      if (first.pseudo !== second.pseudo) continue;
      if (first.atRules.length !== second.atRules.length) continue;
      const longhands = SHORTHAND_LONGHANDS[second.prop];
      if (longhands && longhands.has(first.prop)) {
        inversions.push({
          ruleId: "tailwind.shorthand-resets-longhand",
          property: second.prop,
          earlier: `${first.selector} { ${first.prop}: ${first.value} }`,
          later: `${second.selector} { ${second.prop}: ${second.value} }`,
          reason: `Compiled CSS emits shorthand "${second.prop}" after longhand "${first.prop}", resetting the longhand at runtime`,
        });
      }
    }
  }

  return inversions;
}

export async function verifyCascadeForFile(filePath, { cwd = process.cwd(), repoRoot = null } = {}) {
  const absFile = path.resolve(filePath);
  const relFile = repoRoot ? path.relative(path.resolve(repoRoot), absFile).replace(/\\/g, "/") : path.basename(absFile);
  const sourceText = await readFile(absFile, "utf8");
  const astResult = scanAstFile(relFile, sourceText);
  const staticFindings = detectTailwindCascadeIssues(relFile, astResult);

  const searchDirs = [path.dirname(absFile), ...(repoRoot ? [repoRoot] : []), cwd];
  const hostTw = await resolveHostTailwind(searchDirs);

  if (!hostTw) {
    return {
      schema: "uitokenforge.verify-cascade/1",
      file: absFile,
      passed: staticFindings.filter((f) => f.tier === "P0").length === 0,
      staticFindings,
      compiled: {
        available: false,
        reason: "tailwindcss package not found in host project; ran static cascade verification only",
        verifiedInversions: [],
      },
    };
  }

  try {
    const ext = path.extname(absFile).replace(/^\./, "") || "tsx";
    const config = {
      content: [{ raw: sourceText, extension: ext }],
      corePlugins: { preflight: false },
    };
    const processed = await postcss([hostTw.plugin(config)]).process("@tailwind utilities;", { from: undefined });
    const verifiedInversions = analyzeCompiledCssOrder(processed.css);
    return {
      schema: "uitokenforge.verify-cascade/1",
      file: absFile,
      passed: staticFindings.filter((f) => f.tier === "P0").length === 0 && verifiedInversions.length === 0,
      staticFindings,
      compiled: {
        available: true,
        resolvedFrom: hostTw.resolvedFrom,
        cssBytes: Buffer.byteLength(processed.css, "utf8"),
        verifiedInversions,
      },
    };
  } catch (error) {
    return {
      schema: "uitokenforge.verify-cascade/1",
      file: absFile,
      passed: staticFindings.filter((f) => f.tier === "P0").length === 0,
      staticFindings,
      compiled: {
        available: false,
        resolvedFrom: hostTw.resolvedFrom,
        reason: `Failed to compile with host tailwindcss: ${error.message}`,
        verifiedInversions: [],
      },
    };
  }
}

export function formatVerifyCascadeTerminal(result) {
  const lines = [];
  const status = result.passed ? "PASS" : "FAIL";
  lines.push(`Tailwind Cascade Verify [${status}] — ${result.file}`);
  lines.push(
    `Static findings: ${result.staticFindings.length} | ` +
    `Compiled CSS verification: ${result.compiled.available ? `active (${result.compiled.verifiedInversions.length} order inversions)` : `unavailable (${result.compiled.reason})`}`
  );
  for (const f of result.staticFindings) {
    lines.push(`  - [${f.tier}] ${f.ruleId} (line ${f.line}): ${f.value}`);
    if (f.suggestion) lines.push(`      -> ${f.suggestion}`);
  }
  for (const inv of result.compiled.verifiedInversions ?? []) {
    lines.push(`  - [COMPILED ${inv.ruleId}] ${inv.reason}`);
    lines.push(`      earlier: ${inv.earlier}`);
    lines.push(`      later:   ${inv.later}`);
  }
  return lines.join("\n");
}
