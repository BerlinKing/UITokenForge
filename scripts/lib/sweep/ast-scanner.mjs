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
const STYLESHEET_SPECIFIER_REGEX = /\.(?:css|scss|sass|less)(?:\?[^"'`]*)?$/i;

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function unwrapExpr(node) {
  let curr = node;
  while (
    curr &&
    (ts.isParenthesizedExpression(curr) || ts.isAsExpression(curr) || ts.isSatisfiesExpression(curr))
  ) {
    curr = curr.expression;
  }
  return curr;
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

function extractStringChunksFromExpr(node, sf, out, branchStack = [], branchCounter = { id: 0 }, options = {}) {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push({ text: node.text, line: getLine(sf, node), branches: [...branchStack] });
    return;
  }
  if (ts.isTemplateExpression(node)) {
    if (node.head.text.trim()) {
      // Drop incomplete trailing token glued to ${...} (e.g. `bg-${color}`)
      const headText = /\s$/.test(node.head.text)
        ? node.head.text
        : node.head.text.replace(/\S+$/, "");
      if (headText.trim()) {
        out.push({ text: headText, line: getLine(sf, node.head), branches: [...branchStack] });
      }
    }
    for (const span of node.templateSpans) {
      extractStringChunksFromExpr(span.expression, sf, out, branchStack, branchCounter, options);
      if (span.literal.text.trim()) {
        // Drop incomplete leading/trailing tokens glued to ${...}
        let lit = span.literal.text;
        if (!/^\s/.test(lit)) lit = lit.replace(/^\S+/, "");
        const isLast = span === node.templateSpans[node.templateSpans.length - 1];
        if (!isLast && !/\s$/.test(lit)) lit = lit.replace(/\S+$/, "");
        if (lit.trim()) {
          out.push({ text: lit, line: getLine(sf, span.literal), branches: [...branchStack] });
        }
      }
    }
    return;
  }
  if (ts.isConditionalExpression(node)) {
    const id = ++branchCounter.id;
    extractStringChunksFromExpr(node.whenTrue, sf, out, [...branchStack, `${id}:T`], branchCounter, options);
    extractStringChunksFromExpr(node.whenFalse, sf, out, [...branchStack, `${id}:F`], branchCounter, options);
    return;
  }
  if (ts.isBinaryExpression(node)) {
    if (
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      extractStringChunksFromExpr(node.left, sf, out, branchStack, branchCounter, options);
      extractStringChunksFromExpr(node.right, sf, out, branchStack, branchCounter, options);
    }
    return;
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    extractStringChunksFromExpr(node.expression, sf, out, branchStack, branchCounter, options);
    return;
  }
  if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) {
      extractStringChunksFromExpr(el, sf, out, branchStack, branchCounter, options);
    }
    return;
  }
  if (ts.isObjectLiteralExpression(node)) {
    if (options.isVariantOptionsMap) {
      const id = ++branchCounter.id;
      let optIdx = 0;
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const nextBranch = [...branchStack, `${id}:${optIdx++}`];
          extractStringChunksFromExpr(prop.initializer, sf, out, nextBranch, branchCounter, {});
        }
      }
      return;
    }
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const propKey =
          ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)
            ? prop.name.text
            : null;
        if (options.isCvaConfig && propKey === "variants") {
          const variantsObj = unwrapExpr(prop.initializer);
          if (variantsObj && ts.isObjectLiteralExpression(variantsObj)) {
            for (const axisProp of variantsObj.properties) {
              if (ts.isPropertyAssignment(axisProp)) {
                extractStringChunksFromExpr(axisProp.initializer, sf, out, branchStack, branchCounter, {
                  isVariantOptionsMap: true,
                });
              }
            }
          }
          continue;
        }
        // Both keys (clsx({ "bg-red-500": cond })) and values (cva({ variants: { size: { sm: "bg-..." } } }))
        if (ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)) {
          out.push({ text: prop.name.text, line: getLine(sf, prop.name), branches: [...branchStack] });
        }
        extractStringChunksFromExpr(prop.initializer, sf, out, branchStack, branchCounter, {});
      }
    }
    return;
  }
  if (ts.isCallExpression(node)) {
    const callee = ts.isIdentifier(node.expression)
      ? node.expression.text
      : ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : null;
    const isCvaCall = callee === "cva" || callee === "tv";
    for (let i = 0; i < node.arguments.length; i += 1) {
      extractStringChunksFromExpr(node.arguments[i], sf, out, branchStack, branchCounter, {
        isCvaConfig: isCvaCall && i === 1,
      });
    }
  }
}

function collectClassChunk(relPath, chunkText, line, tagName, result, groupTokens = null, branches = []) {
  if (!chunkText || /data:image\//i.test(chunkText)) return;
  const tokens = chunkText.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    result.allClassTokens.push({ raw: token, line, tagName, file: relPath });
    if (groupTokens) {
      groupTokens.push({ raw: token, line, branches });
    }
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

function exprReferencesClassNameProp(node) {
  if (!node) return false;
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === "className") {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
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
    allClassTokens: [],
    varReferences: [],
    rawColors: [],
    imports: [],
    importBindings: {},
    jsxUsages: [],
    elementClassGroups: [],
    localComponentInlineVars: {},
  };

  // Pre-collect top-level ES import bindings for accurate component identity resolution
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const source = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) {
      result.importBindings[clause.name.text] = { source, importedName: "default", isNamespace: false };
    }
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        result.importBindings[clause.namedBindings.name.text] = { source, importedName: "*", isNamespace: true };
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const localName = el.name.text;
          const importedName = el.propertyName ? el.propertyName.text : localName;
          result.importBindings[localName] = { source, importedName, isNamespace: false };
        }
      }
    }
  }

  // Track nodes already extracted via JSX className or helper calls so we don't double-count
  const visitedExprs = new Set();
  const branchCounter = { id: 0 };
  const ancestorJsxStack = [];
  const componentStack = [];

  const extractAndRecordClasses = (expr, tagName, groupTokens = null) => {
    if (!expr || visitedExprs.has(expr)) return;
    visitedExprs.add(expr);
    const chunks = [];
    extractStringChunksFromExpr(expr, sf, chunks, [], branchCounter);
    for (const chunk of chunks) {
      collectClassChunk(relPath, chunk.text, chunk.line, tagName, result, groupTokens, chunk.branches);
    }
  };

  const inspectJsxElementHead = (headNode) => {
    const tagName = headNode.tagName.getText(sf);
    const elemLine = getLine(sf, headNode);
    const group = {
      file: relPath,
      line: elemLine,
      tagName,
      isJsxElement: true,
      tokens: [],
      inlineCssVars: [],
      descendantInlineCssVars: [],
    };

    let forwardsClassName = false;
    let hasSpreadProps = false;

    // Resolve component import identity (supports Button, DSButton, UI.Button)
    const rootIdent = tagName.split(".")[0];
    const binding = result.importBindings[rootIdent] ?? null;
    const usageProps = [];
    const usage = {
      file: relPath,
      line: elemLine,
      tagName,
      isNativeElement: /^[a-z]/.test(tagName) && !tagName.includes("."),
      importSource: binding?.source ?? null,
      importedName: binding
        ? (binding.isNamespace && tagName.includes(".") ? tagName.slice(rootIdent.length + 1) : binding.importedName)
        : null,
      props: usageProps,
    };

    for (const attr of headNode.attributes.properties) {
      if (ts.isJsxSpreadAttribute(attr)) {
        hasSpreadProps = true;
        usageProps.push({
          name: null,
          isSpread: true,
          line: getLine(sf, attr),
          rawText: attr.getText(sf).trim(),
          tokens: [],
        });
        continue;
      }
      if (!ts.isJsxAttribute(attr)) continue;
      const attrName = attr.name.getText(sf);
      const attrLine = getLine(sf, attr);
      const attrTokens = [];
      const attrRecord = {
        name: attrName,
        isSpread: false,
        line: attrLine,
        rawText: attr.getText(sf).trim(),
        tokens: attrTokens,
      };
      usageProps.push(attrRecord);

      if (SVG_GEOMETRY_PROPS.has(attrName)) continue;

      if (attrName === "className" || attrName === "class") {
        if (attr.initializer) {
          if (ts.isStringLiteral(attr.initializer)) {
            extractAndRecordClasses(attr.initializer, tagName, group.tokens);
          } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            if (exprReferencesClassNameProp(attr.initializer.expression)) {
              forwardsClassName = true;
            }
            extractAndRecordClasses(attr.initializer.expression, tagName, group.tokens);
          }
          for (const t of group.tokens) attrTokens.push(t);
        }
        continue;
      }

      if (attrName.endsWith("ClassName")) {
        const subTokens = [];
        if (attr.initializer) {
          if (ts.isStringLiteral(attr.initializer)) {
            extractAndRecordClasses(attr.initializer, tagName, subTokens);
          } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            extractAndRecordClasses(attr.initializer.expression, tagName, subTokens);
          }
        }
        for (const t of subTokens) attrTokens.push(t);
        if (subTokens.length > 0) {
          result.elementClassGroups.push({
            file: relPath,
            line: attrLine,
            tagName,
            attrName,
            isJsxElement: false,
            tokens: subTokens,
            inlineCssVars: [],
            descendantInlineCssVars: [],
          });
        }
        continue;
      }

      if (attrName.toLowerCase().includes("class") && attr.initializer) {
        const chunks = [];
        if (ts.isStringLiteral(attr.initializer)) {
          chunks.push({ text: attr.initializer.text, line: attrLine, branches: [] });
        } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          extractStringChunksFromExpr(attr.initializer.expression, sf, chunks, [], branchCounter);
        }
        for (const chunk of chunks) {
          for (const rawTok of chunk.text.split(/\s+/).filter(Boolean)) {
            attrTokens.push({ raw: rawTok, line: chunk.line, branches: chunk.branches });
          }
        }
      }

      if (attrName === "style" && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        const expr = unwrapExpr(attr.initializer.expression);
        if (expr && ts.isObjectLiteralExpression(expr)) {
          for (const prop of expr.properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const pName =
              ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)
                ? prop.name.text
                : prop.name.getText(sf).replace(/^['"`]|['"`]$/g, "");
            if (pName.startsWith("--")) {
              const propLine = getLine(sf, prop);
              const valText = prop.initializer.getText(sf);
              group.inlineCssVars.push({ name: pName, value: valText, line: propLine });
            }
            if (!INLINE_COLOR_PROPS.has(pName) && !pName.startsWith("--")) continue;
            const chunks = [];
            extractStringChunksFromExpr(prop.initializer, sf, chunks, [], branchCounter);
            for (const c of chunks) {
              inspectInlineColorValue(relPath, pName, c.text, c.line, tagName, result);
            }
          }
        }
        continue;
      }

      if (INLINE_COLOR_PROPS.has(attrName) && attr.initializer) {
        const chunks = [];
        if (ts.isStringLiteral(attr.initializer)) {
          chunks.push({ text: attr.initializer.text, line: getLine(sf, attr.initializer) });
        } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          extractStringChunksFromExpr(attr.initializer.expression, sf, chunks, [], branchCounter);
        }
        for (const c of chunks) {
          inspectInlineColorValue(relPath, attrName, c.text, c.line, tagName, result);
        }
      }
    }

    // Propagate inline CSS vars up to enclosing JSX ancestors
    if (group.inlineCssVars.length > 0) {
      for (const ancestor of ancestorJsxStack) {
        for (const v of group.inlineCssVars) {
          ancestor.descendantInlineCssVars.push({
            ...v,
            childTagName: tagName,
          });
        }
      }
      const enclosingComp = componentStack[componentStack.length - 1];
      if (enclosingComp && (forwardsClassName || hasSpreadProps)) {
        if (!result.localComponentInlineVars[enclosingComp]) {
          result.localComponentInlineVars[enclosingComp] = [];
        }
        for (const v of group.inlineCssVars) {
          result.localComponentInlineVars[enclosingComp].push({
            ...v,
            targetTagName: tagName,
          });
        }
      }
    }

    result.jsxUsages.push(usage);

    if (group.tokens.length > 0 || group.inlineCssVars.length > 0) {
      result.elementClassGroups.push(group);
    }
    return group;
  };

  const walk = (node) => {
    // Track stylesheet imports: import "./x.css"
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      if (STYLESHEET_SPECIFIER_REGEX.test(specifier)) {
        result.imports.push({
          specifier,
          file: relPath,
          line: getLine(sf, node),
          evidence: node.getText(sf).split("\n")[0].trim(),
        });
      }
    }

    // Track dynamic import("./x.css") and require("./x.css")
    if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynamicImport) {
        const specifier = node.arguments[0].text;
        if (STYLESHEET_SPECIFIER_REGEX.test(specifier)) {
          result.imports.push({
            specifier,
            file: relPath,
            line: getLine(sf, node),
            evidence: node.getText(sf).split("\n")[0].trim(),
          });
        }
      }
    }

    // Track React component scope (PascalCase functions / const arrow functions)
    if (ts.isFunctionDeclaration(node) && node.name && /^[A-Z]/.test(node.name.text)) {
      componentStack.push(node.name.text);
      ts.forEachChild(node, walk);
      componentStack.pop();
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /^[A-Z]/.test(node.name.text) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      componentStack.push(node.name.text);
      ts.forEachChild(node, walk);
      componentStack.pop();
      return;
    }

    // 1. JSX elements: inspect opening + self-closing elements as cohesive groups
    if (ts.isJsxElement(node)) {
      const group = inspectJsxElementHead(node.openingElement);
      ancestorJsxStack.push(group);
      // Walk attribute expressions (for nested JSX inside props) & children
      for (const attr of node.openingElement.attributes.properties) {
        if (ts.isJsxAttribute(attr) && attr.initializer && ts.isJsxExpression(attr.initializer)) {
          const name = attr.name.getText(sf);
          if (name !== "className" && name !== "class" && !name.endsWith("ClassName") && name !== "style" && !INLINE_COLOR_PROPS.has(name)) {
            ts.forEachChild(attr.initializer, walk);
          }
        }
      }
      for (const child of node.children) {
        walk(child);
      }
      ancestorJsxStack.pop();
      return;
    }

    if (ts.isJsxSelfClosingElement(node)) {
      inspectJsxElementHead(node);
      for (const attr of node.attributes.properties) {
        if (ts.isJsxAttribute(attr) && attr.initializer && ts.isJsxExpression(attr.initializer)) {
          const name = attr.name.getText(sf);
          if (name !== "className" && name !== "class" && !name.endsWith("ClassName") && name !== "style" && !INLINE_COLOR_PROPS.has(name)) {
            ts.forEachChild(attr.initializer, walk);
          }
        }
      }
      return;
    }

    // 2. Class helper calls outside JSX className (e.g. const buttonVariants = cva(...), cn(...))
    if (ts.isCallExpression(node) && !visitedExprs.has(node)) {
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : null;
      if (callee && CLASS_HELPER_NAMES.has(callee)) {
        const groupTokens = [];
        extractAndRecordClasses(node, null, groupTokens);
        if (groupTokens.length > 0) {
          result.elementClassGroups.push({
            file: relPath,
            line: getLine(sf, node),
            tagName: null,
            isJsxElement: false,
            tokens: groupTokens,
            inlineCssVars: [],
            descendantInlineCssVars: [],
          });
        }
        return;
      }
    }

    // 3. Style-related variable declarations (e.g. const cardClass = 'bg-white ...', const STATUS_COLORS = { ... })
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && !visitedExprs.has(node.initializer)) {
      const varName = node.name.text;
      if (STYLE_IDENT_PATTERN.test(varName)) {
        const groupTokens = [];
        extractAndRecordClasses(node.initializer, null, groupTokens);
        if (groupTokens.length > 0) {
          result.elementClassGroups.push({
            file: relPath,
            line: getLine(sf, node),
            tagName: null,
            isJsxElement: false,
            tokens: groupTokens,
            inlineCssVars: [],
            descendantInlineCssVars: [],
          });
        }
        // Also inspect raw color literals inside color-named constants (e.g. const COLOR_MAP = { ok: '#00D02D' })
        if (/color|Color|theme|Theme|bg|Bg|fill|Fill|stroke|Stroke|palette|Palette/i.test(varName)) {
          const chunks = [];
          extractStringChunksFromExpr(node.initializer, sf, chunks, [], branchCounter);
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
