import ts from "typescript";
import { extractColorLiterals } from "./css-scanner.mjs";
import { parseTailwindUtility } from "./tailwind-config.mjs";

const CLASS_HELPER_NAMES = new Set([
  "cn", "clsx", "cx", "twMerge", "twJoin", "classNames", "classnames", "cva", "tv",
]);

const STYLE_IDENT_PATTERN =
  /(?:class|Class|cls|Cls|className|style|Style|variant|Variant|color|Color|theme|Theme|bg|Bg|border|Border|ring|Ring|surface|Surface|badge|Badge|tone|Tone)/;

const INLINE_COLOR_PROPS = new Set([
  "color",
  "backgroundColor",
  "background",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "outlineColor",
  "fill",
  "stroke",
  "stopColor",
  "caretColor",
  "accentColor",
  "textDecorationColor",
  "boxShadow",
]);

const SVG_GEOMETRY_PROPS = new Set([
  "d", "points", "viewBox", "transform", "xmlns", "xlinkHref", "href", "src", "id", "clipPath", "mask",
]);

const INPUT_ELEMENT_TAGS = new Set([
  "input", "textarea", "select", "Input", "Textarea", "Select", "TextField", "SearchInput", "CodeEditor",
]);

const VAR_REF_REGEX = /var\(\s*(--[A-Za-z0-9_-]+)/g;

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getJsxElementTag(attrNode) {
  let curr = attrNode.parent;
  while (curr) {
    if (ts.isJsxOpeningElement(curr) || ts.isJsxSelfClosingElement(curr)) {
      return curr.tagName.getText();
    }
    curr = curr.parent;
  }
  return null;
}

function isInputContext(tagName) {
  if (!tagName) return false;
  if (INPUT_ELEMENT_TAGS.has(tagName)) return true;
  return /(?:Input|Textarea|Editor|Select|Field)$/i.test(tagName);
}

function extractStringChunksFromExpr(node, sf, out) {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push({ text: node.text, line: getLine(sf, node) });
    return;
  }
  if (ts.isTemplateExpression(node)) {
    if (node.head.text.trim()) {
      out.push({ text: node.head.text, line: getLine(sf, node.head) });
    }
    for (const span of node.templateSpans) {
      extractStringChunksFromExpr(span.expression, sf, out);
      if (span.literal.text.trim()) {
        out.push({ text: span.literal.text, line: getLine(sf, span.literal) });
      }
    }
    return;
  }
  if (ts.isConditionalExpression(node)) {
    extractStringChunksFromExpr(node.whenTrue, sf, out);
    extractStringChunksFromExpr(node.whenFalse, sf, out);
    return;
  }
  if (ts.isBinaryExpression(node)) {
    if (
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      extractStringChunksFromExpr(node.left, sf, out);
      extractStringChunksFromExpr(node.right, sf, out);
    }
    return;
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    extractStringChunksFromExpr(node.expression, sf, out);
    return;
  }
  if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) extractStringChunksFromExpr(el, sf, out);
    return;
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop)) {
        // Both keys (clsx({ "bg-red-500": cond })) and values (cva({ variants: { size: { sm: "bg-..." } } }))
        if (ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)) {
          out.push({ text: prop.name.text, line: getLine(sf, prop.name) });
        }
        extractStringChunksFromExpr(prop.initializer, sf, out);
      }
    }
    return;
  }
  if (ts.isCallExpression(node)) {
    for (const arg of node.arguments) extractStringChunksFromExpr(arg, sf, out);
  }
}

function collectClassChunk(relPath, chunkText, line, tagName, result) {
  if (!chunkText || /data:image\//i.test(chunkText)) return;
  const tokens = chunkText.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const parsed = parseTailwindUtility(token);
    if (parsed) {
      result.tailwindClasses.push({
        ...parsed,
        file: relPath,
        line,
        tagName,
        isInputElement: isInputContext(tagName),
      });
    }
    // Also capture var(--*) inside arbitrary Tailwind classes like bg-[var(--color-foo)]
    VAR_REF_REGEX.lastIndex = 0;
    let vm;
    while ((vm = VAR_REF_REGEX.exec(token)) !== null) {
      result.varReferences.push({
        name: vm[1],
        cssProperty: parsed?.prefix ?? "className",
        file: relPath,
        line,
        evidence: token,
        source: "tailwind-arbitrary",
      });
    }
    // Capture arbitrary raw hex/rgb inside Tailwind like bg-[#5144E9] or text-[rgba(0,0,0,0.5)]
    if (token.includes("[")) {
      for (const literal of extractColorLiterals(token)) {
        result.rawColors.push({
          value: literal,
          cssProperty: parsed?.prefix ?? "className",
          file: relPath,
          line,
          evidence: token,
          source: "tailwind-arbitrary",
          tagName,
        });
      }
    }
  }
}

function inspectInlineColorValue(relPath, propName, valueText, line, tagName, result) {
  if (!valueText || /data:image\//i.test(valueText) || valueText === "none" || valueText === "currentColor" || valueText === "transparent") {
    return;
  }
  VAR_REF_REGEX.lastIndex = 0;
  let vm;
  while ((vm = VAR_REF_REGEX.exec(valueText)) !== null) {
    result.varReferences.push({
      name: vm[1],
      cssProperty: propName,
      file: relPath,
      line,
      evidence: `${propName}: ${valueText}`,
      source: "inline-style",
    });
  }
  for (const literal of extractColorLiterals(valueText)) {
    result.rawColors.push({
      value: literal,
      cssProperty: propName,
      file: relPath,
      line,
      evidence: `${propName}: ${valueText}`,
      source: "inline-style",
      tagName,
    });
  }
}

export function scanAstFile(relPath, text) {
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "tsx";
  const scriptKind =
    ext === "tsx" ? ts.ScriptKind.TSX :
    ext === "jsx" ? ts.ScriptKind.JSX :
    ext === "ts" || ext === "mts" || ext === "cts" ? ts.ScriptKind.TS :
    ts.ScriptKind.JS;

  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, scriptKind);
  const result = {
    tailwindClasses: [],
    varReferences: [],
    rawColors: [],
  };

  // Track nodes already extracted via JSX className or helper calls so we don't double-count
  const visitedExprs = new Set();

  const extractAndRecordClasses = (expr, tagName) => {
    if (!expr || visitedExprs.has(expr)) return;
    visitedExprs.add(expr);
    const chunks = [];
    extractStringChunksFromExpr(expr, sf, chunks);
    for (const chunk of chunks) {
      collectClassChunk(relPath, chunk.text, chunk.line, tagName, result);
    }
  };

  const walk = (node) => {
    // 1. JSX attributes: className, style, fill, stroke, color
    if (ts.isJsxAttribute(node)) {
      const attrName = node.name.getText(sf);
      if (SVG_GEOMETRY_PROPS.has(attrName)) return;
      const tagName = getJsxElementTag(node);

      if (attrName === "className" || attrName === "class" || attrName.endsWith("ClassName")) {
        if (node.initializer) {
          if (ts.isStringLiteral(node.initializer)) {
            extractAndRecordClasses(node.initializer, tagName);
          } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
            extractAndRecordClasses(node.initializer.expression, tagName);
          }
        }
        return;
      }

      if (attrName === "style" && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const expr = node.initializer.expression;
        if (ts.isObjectLiteralExpression(expr)) {
          for (const prop of expr.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const pName = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : prop.name.getText(sf);
            if (!INLINE_COLOR_PROPS.has(pName) && !pName.startsWith("--")) continue;
            const chunks = [];
            extractStringChunksFromExpr(prop.initializer, sf, chunks);
            for (const c of chunks) {
              inspectInlineColorValue(relPath, pName, c.text, c.line, tagName, result);
            }
          }
        }
        return;
      }

      if (INLINE_COLOR_PROPS.has(attrName) && node.initializer) {
        const chunks = [];
        if (ts.isStringLiteral(node.initializer)) {
          chunks.push({ text: node.initializer.text, line: getLine(sf, node.initializer) });
        } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
          extractStringChunksFromExpr(node.initializer.expression, sf, chunks);
        }
        for (const c of chunks) {
          inspectInlineColorValue(relPath, attrName, c.text, c.line, tagName, result);
        }
        return;
      }
    }

    // 2. Class helper calls outside JSX className (e.g. const buttonVariants = cva(...), cn(...))
    if (ts.isCallExpression(node) && !visitedExprs.has(node)) {
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : null;
      if (callee && CLASS_HELPER_NAMES.has(callee)) {
        extractAndRecordClasses(node, null);
        return;
      }
    }

    // 3. Style-related variable declarations (e.g. const cardClass = 'bg-white ...', const STATUS_COLORS = { ... })
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && !visitedExprs.has(node.initializer)) {
      const varName = node.name.text;
      if (STYLE_IDENT_PATTERN.test(varName)) {
        // Check if initializer is an object with inline color props or class strings
        extractAndRecordClasses(node.initializer, null);
        // Also inspect raw color literals inside color-named constants (e.g. const COLOR_MAP = { ok: '#00D02D' })
        if (/color|Color|theme|Theme|bg|Bg|fill|Fill|stroke|Stroke|palette|Palette/i.test(varName)) {
          const chunks = [];
          extractStringChunksFromExpr(node.initializer, sf, chunks);
          for (const c of chunks) {
            if (!c.text.includes(" ")) {
              inspectInlineColorValue(relPath, varName, c.text, c.line, null, result);
            }
          }
        }
        return;
      }
    }

    ts.forEachChild(node, walk);
  };

  walk(sf);
  return result;
}
