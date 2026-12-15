import ts from "typescript";
import postcss from "postcss";

const properties = [
  ["radius", /radius/],
  ["shadow", /shadow/],
  ["color", /color|^background$|^(fill|stroke|accent-color)$/],
  ["typography", /^(font|letter-spacing|line-height|text-transform|text-decoration|word-spacing)/],
  ["spacing", /^(margin|padding|gap|column-gap|row-gap|inset|(?:min-|max-)?(?:height|width)|size)/],
  ["stroke", /^(border|outline|stroke-width)/],
  ["layer", /^z-index$/],
  ["opacity", /^opacity$/],
  ["blur", /filter/],
  ["motion", /^(animation|transition|transform)/],
];
const baseUtilities = [
  ["radius", /^rounded/],
  ["shadow", /^shadow/],
  ["typography", /^(font-|leading-|tracking-|text-(?:xs|sm|base|lg|xl|\d+xl|\[\d+(?:\.\d+)?(?:px|rem|em)))/],
  ["spacing", /^-?(?:[pm][xytrblse]?|gap|space|size|w|h|min-w|min-h|max-w|max-h)-/],
  ["opacity", /^opacity-/],
  ["stroke", /^(?:border|ring|outline)(?:-\d+)?$/],
  ["color", /^(?:bg|text|border|fill|stroke|ring|outline|from|via|to)-/],
  ["blur", /^(?:backdrop-)?blur/],
  ["motion", /^(transition|animate|duration|ease|delay)/],
  ["layer", /^z-/],
];
// Include utility families outside the original design inventory in Tailwind reports.
const tailwindExtras = [
  ["color", /^(?:caret|accent)-/],
  ["position", /^-?(?:inset(?:-[xy])?|top|right|bottom|left|start|end|translate-[xy])-/],
  ["stroke", /^\[border-style:/],
];
const tailwindUtilities = [...baseUtilities, ...tailwindExtras];
const refs = (value) => [...new Set([...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]))];
function cssContext(node) {
  const selectors = [],
    conditions = [];
  for (let n = node.parent; n; n = n.parent) {
    if (n.type === "rule") selectors.unshift(n.selector);
    if (n.type === "atrule") conditions.unshift("@" + n.name + " " + n.params);
  }
  const selector = selectors.join(" "),
    context = [...conditions, selector].join(" ");
  const state = context.match(
    /:(hover|focus-visible|focus|active|disabled|checked|selected)\b|\[(?:aria-)?(disabled|selected|checked)\b/,
  );
  const media = conditions.find((c) => /prefers-color-scheme/.test(c));
  const modes = new Set(
    selector.split(",").map((s) => {
      const key = s.trim().replace(/["']/g, "");
      if ([":root", "html", ""].includes(key))
        return media?.match(/prefers-color-scheme\s*:\s*(light|dark)/)?.[1] ?? "base";
      return (
        key
          .match(/^(?:html|:root)?(?:\.(light|dark)|\[data-theme=(light|dark)\])$/)
          ?.slice(1)
          .find(Boolean) ?? "local"
      );
    }),
  );
  const conditional = conditions.some(
    (c) =>
      !/^@(?:layer|theme)\b/.test(c) &&
      !/^@media\s*\(prefers-color-scheme\s*:\s*(?:light|dark)\s*\)$/.test(c),
  );
  const mode = !conditional && modes.size === 1 ? [...modes][0] : "local";
  return { selector, conditions, mode, state: state?.[1] ?? state?.[2] ?? "default" };
}

export function designFacts(file, text, tokenIndex, tailwind = false) {
  const utilities = tailwind ? tailwindUtilities : baseUtilities;
  const facts = [],
    gaps = [];
  function add(row) {
    if (facts.length >= 5000) {
      if (gaps.at(-1)?.reason !== "fact-limit") gaps.push({ file, reason: "fact-limit" });
      return;
    }
    if (row.value.length > 512 || /url\s*\(/i.test(row.value)) {
      gaps.push({ file, line: row.line, reason: "unsupported-value" });
      return;
    }
    facts.push({ file, ...row, refs: refs(row.value) });
  }
  function declaration(property, value, at) {
    if (property.startsWith("--")) return add({ ...at, property, value, kind: "definition" });
    const category = properties.find(([, re]) => re.test(property))?.[0];
    if (category || tokenIndex?.ownership || (tokenIndex && value.includes("var(")))
      add({ ...at, property, value, category: category ?? "other", kind: "style" });
  }
  if (file.endsWith(".css")) {
    const root = postcss.parse(text, { from: file, map: false });
    root.walkDecls((d) =>
      declaration(d.prop, d.value, {
        ...cssContext(d),
        ...(tokenIndex ? { offset: d.source.start.offset } : {}),
        line: d.source.start.line,
        important: !!d.important,
      }),
    );
    return { facts, gaps };
  }
  if (!/\.[cm]?[jt]sx?$/.test(file)) return { facts, gaps: [{ file, reason: "preprocessor" }] };
  if (!tokenIndex && !tailwind && !/className|style\s*=|\bcva\s*\(/.test(text)) return { facts, gaps };
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  if (sf.parseDiagnostics.length) return { facts, gaps: [{ file, reason: "parse" }] };
  tokenIndex?.inspect(file, sf, line);
  const constants = new Map();
  for (const stmt of sf.statements)
    if (ts.isVariableStatement(stmt) && stmt.declarationList.flags & ts.NodeFlags.Const)
      for (const d of stmt.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer) constants.set(d.name.text, d.initializer);
  function binds(pattern, name) {
    if (ts.isIdentifier(pattern)) return pattern.text === name;
    return pattern.elements.some((e) => ts.isBindingElement(e) && binds(e.name, name));
  }
  function shadowed(n) {
    for (let p = n.parent; p && p !== sf; p = p.parent) {
      if (ts.isFunctionLike(p) && p.parameters.some((param) => binds(param.name, n.text))) return true;
      if (
        ts.isBlock(p) &&
        p.statements.some(
          (stmt) =>
            ts.isVariableStatement(stmt) &&
            stmt.declarationList.declarations.some((d) => binds(d.name, n.text)),
        )
      )
        return true;
    }
    return false;
  }
  let remaining = 20000;
  function classes(n, at, depth = 0) {
    if (!n) return;
    if (--remaining < 0 || depth > 8) {
      if (remaining >= -1) gaps.push({ file, line: line(n), reason: "class-limit" });
      return;
    }
    const next = (v, more = {}) => classes(v, { ...at, ...more }, depth + 1);
    if (tailwind && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)))
      next(n.expression);
    else if (tailwind && ts.isElementAccessExpression(n) && ts.isObjectLiteralExpression(n.expression))
      classMap(n.expression, at.component, depth + 1);
    else if (ts.isTemplateExpression(n)) {
      next(n.head);
      for (const [before, span] of n.templateSpans.entries()) {
        const left = before ? n.templateSpans[before - 1].literal.text : n.head.text;
        if ((!left || /\s$/.test(left)) && (!span.literal.text || /^\s/.test(span.literal.text)))
          next(span.expression);
        else gaps.push({ file, line: line(span), reason: "dynamic-class" });
        next(span.literal);
      }
    } else if (ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n)) {
      for (const match of n.text.matchAll(/\S+/g)) {
        const value = match[0];
        if ((ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && match.index === 0) continue;
        if ((ts.isTemplateHead(n) || ts.isTemplateMiddle(n)) && match.index + value.length === n.text.length)
          continue;
        const start = n.getStart(sf) + 1 + match.index;
        if (value.length > 512) {
          gaps.push({ file, line: line(n), reason: "utility-limit" });
          continue;
        }
        const parts = value.split(/:(?![^\[]*\])/),
          utility = parts.pop();
        const category = utilities.find(([, re]) => re.test(utility.replace(/^!/, "")))?.[0];
        if (category || tokenIndex?.ownership || (tokenIndex && value.includes("var(")))
          add({
            ...at,
            line: line(n),
            kind: "utility",
            ...(tailwind && text.slice(start, start + value.length) === value
              ? { start, line: sf.getLineAndCharacterOfPosition(start).line + 1 }
              : {}),
            ...(tokenIndex ? { offset: n.getStart(sf) } : {}),
            category,
            value,
            property: utility.split("-")[0],
            state: parts.join(":") || "default",
          });
      }
    } else if (ts.isIdentifier(n) && constants.has(n.text) && !shadowed(n))
      next(constants.get(n.text), { via: line(n) });
    else if (ts.isConditionalExpression(n)) {
      next(n.whenTrue, { condition: line(n), branch: true });
      next(n.whenFalse, { condition: line(n), branch: false });
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
      next(n.right, { condition: line(n) });
    else if (
      tailwind &&
      ts.isBinaryExpression(n) &&
      [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(n.operatorToken.kind)
    ) {
      next(n.left);
      next(n.right);
    } else if (
      tailwind &&
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "join" &&
      n.arguments[0]?.text === " "
    ) {
      next(n.expression.expression);
    } else if (ts.isObjectLiteralExpression(n)) {
      for (const prop of n.properties) {
        if (ts.isPropertyAssignment(prop) && ts.isStringLiteralLike(prop.name)) next(prop.name);
        else gaps.push({ file, line: line(prop), reason: "dynamic-class" });
      }
    } else if (ts.isArrayLiteralExpression(n)) for (const v of n.elements) next(v);
    else if (
      ts.isCallExpression(n) &&
      ["cn", "clsx", "classNames", "twMerge"].includes(n.expression.getText(sf))
    )
      for (const v of n.arguments) next(v);
    else gaps.push({ file, line: line(n), reason: "dynamic-class" });
  }
  const fields = (n) =>
    n && ts.isObjectLiteralExpression(n) ? n.properties.filter(ts.isPropertyAssignment) : [];
  const field = (n, key) => fields(n).find((p) => p.name.text === key)?.initializer;
  // A class map stores utilities in its values. A clsx condition object
  // stores them in its keys. Never auto-patch a map without call-site context.
  function classMap(expr, component, depth = 0) {
    if (depth > 8) {
      gaps.push({ file, line: line(expr), reason: "class-limit" });
      return;
    }
    if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr))
      return classMap(expr.expression, component, depth + 1);
    if (!ts.isObjectLiteralExpression(expr)) return classes(expr, { component, helper: true });
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) classMap(prop.initializer, component, depth + 1);
      else gaps.push({ file, line: line(prop), reason: "dynamic-class" });
    }
  }
  function visit(n) {
    if (tailwind && ts.isPropertyAssignment(n) && /(?:Class|ClassName)$/.test(n.name.text ?? ""))
      classes(n.initializer, { component: n.name.text, helper: true });
    if (
      tailwind &&
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      /(?:Classes|ClassNames|_CLASSES|_CLASS(?:NAMES?)?)$/.test(n.name.text) &&
      !ts.isStringLiteralLike(n.initializer)
    )
      classMap(n.initializer, n.name.text);
    else if (
      tailwind &&
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      /(?:ClassNames?|Class|_CLASS(?:NAME)?)$/.test(n.name.text)
    )
      classes(n.initializer, { component: n.name.text });
    if (tailwind && ts.isReturnStatement(n) && n.expression) {
      let owner = n.parent;
      while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
      if (
        (owner?.name && /ClassNames?$/.test(owner.name.getText(sf))) ||
        (ts.isCallExpression(n.expression) &&
          ["cn", "clsx", "classNames", "twMerge"].includes(n.expression.expression.getText(sf)))
      )
        classes(n.expression, { component: owner?.name?.getText(sf) ?? "helper", helper: true });
    }
    if (ts.isCallExpression(n) && n.expression.getText(sf) === "cva") {
      const component = ts.isVariableDeclaration(n.parent) ? n.parent.name.getText(sf) : "cva";
      classes(n.arguments[0], { component, variant: "base" });
      const opts = n.arguments[1];
      for (const axis of fields(field(opts, "variants")))
        for (const option of axis.initializer && ts.isObjectLiteralExpression(axis.initializer)
          ? axis.initializer.properties
          : []) {
          if (!ts.isPropertyAssignment(option) && !ts.isShorthandPropertyAssignment(option)) {
            gaps.push({ file, line: line(option), reason: "dynamic-variant" });
            continue;
          }
          const d = field(field(opts, "defaultVariants"), axis.name.text);
          classes(ts.isShorthandPropertyAssignment(option) ? option.name : option.initializer, {
            component,
            axis: axis.name.text,
            variant: option.name.text,
            isDefault: d?.text === option.name.text,
          });
        }
      const compound = field(opts, "compoundVariants");
      if (compound && ts.isArrayLiteralExpression(compound)) {
        for (const row of compound.elements) {
          const conditions = fields(row).filter((p) => !["class", "className"].includes(p.name.text));
          const style = field(row, "class") ?? field(row, "className");
          if (
            !style ||
            !conditions.length ||
            row.properties.length !== fields(row).length ||
            conditions.some(
              (p) =>
                !p.name.text ||
                !(
                  ts.isStringLiteralLike(p.initializer) ||
                  ts.isNumericLiteral(p.initializer) ||
                  [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(p.initializer.kind)
                ),
            )
          ) {
            gaps.push({ file, line: line(row), reason: "compound-variants" });
            continue;
          }
          const variant = conditions
            .map((p) => p.name.text + "=" + (p.initializer.text ?? p.initializer.getText(sf)))
            .join(" & ");
          classes(style, { component, axis: "compound", variant });
        }
      } else if (compound) gaps.push({ file, line: line(compound), reason: "compound-variants" });
    }
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const attrs = n.attributes.properties.filter(ts.isJsxAttribute);
      const variant = attrs.find((p) => p.name.text === "variant")?.initializer;
      const at = {
        component: n.tagName.getText(sf),
        ...(tokenIndex ? { element: n.getStart(sf) } : {}),
        variant: variant && ts.isStringLiteralLike(variant) ? variant.text : undefined,
      };
      for (const attr of attrs) {
        const key = attr.name.text,
          init = attr.initializer;
        const v = init && ts.isJsxExpression(init) ? init.expression : init;
        if (key === "className") classes(v, at);
        else if (tailwind && /ClassName$/.test(key))
          classes(v, tokenIndex?.ownership ? { ...at, classProp: key } : at);
        if (key !== "style" || !v) continue;
        if (!ts.isObjectLiteralExpression(v) || v.properties.some((p) => !ts.isPropertyAssignment(p)))
          gaps.push({ file, line: line(v), reason: "dynamic-style" });
        for (const p of fields(v)) {
          const value = p.initializer;
          if (!p.name.text || (!ts.isStringLiteralLike(value) && !ts.isNumericLiteral(value))) {
            gaps.push({ file, line: line(p), reason: "dynamic-style" });
            continue;
          }
          const prop = p.name.text.startsWith("--")
            ? p.name.text
            : p.name.text.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
          declaration(prop, value.text, {
            ...at,
            line: line(p),
            mode: "local",
            state: "default",
            inline: true,
            ...(tokenIndex ? { offset: p.getStart(sf) } : {}),
          });
        }
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);
  return { facts, gaps };
}
