import ts from "typescript";
import path from "node:path";
import { parseTailwindUtility } from "./sweep/tailwind-config.mjs";

function owner(n) {
  for (let p = n; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p)) {
      if (ts.isSourceFile(p.parent)) return p.name?.text ?? "default";
    }
    if (ts.isExportAssignment(p)) return "default";
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && ts.isSourceFile(p.parent.parent.parent))
      return p.name.text;
  }
}
function literal(n) {
  if (!n) return;
  if (ts.isJsxExpression(n)) return literal(n.expression);
  if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return n.text;
  if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(n.kind)) return n.getText();
}

// Capture only static JSX identity, never execute a component, configuration or adapter.
export function tokenIndex() {
  const sources = new Map(),
    elements = new Map(),
    classes = new Map(),
    factories = new Map(),
    strings = [],
    adapters = [],
    gaps = [];
  let excluded = 0;
  const key = (file, offset) => file + "#" + offset;
  function inspect(file, sf, line) {
    const constants = new Map(),
      modules = new Map();
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt) && stmt.declarationList.flags & ts.NodeFlags.Const)
        for (const d of stmt.declarationList.declarations)
          if (ts.isIdentifier(d.name) && d.initializer) constants.set(d.name.text, d.initializer);
      if (
        ts.isImportDeclaration(stmt) &&
        stmt.importClause?.name &&
        /\.module\.css$/.test(stmt.moduleSpecifier.text)
      )
        modules.set(
          stmt.importClause.name.text,
          path.posix.join(path.posix.dirname(file), stmt.moduleSpecifier.text),
        );
    }
    // Follow return expressions of local class factories, never arbitrary
    // calls inside the component or a similarly named imported helper.
    const returns = new Map();
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body)
        returns.set(
          stmt.name.text,
          stmt.body.statements.filter(ts.isReturnStatement).map((s) => s.expression),
        );
    }
    for (const [name, init] of constants)
      if (ts.isArrowFunction(init) && !ts.isBlock(init.body)) returns.set(name, [init.body]);
    function jsx(n) {
      const tag = n.tagName.getText(sf),
        offset = n.getStart(sf),
        props = Object.create(null),
        states = [];
      const item = { file, offset, line: line(n), tag, owner: owner(n), props, states };
      for (let parent = n.parent; parent && !ts.isFunctionLike(parent); parent = parent.parent) {
        if (ts.isJsxElement(parent) && parent.openingElement !== n) {
          item.parent = elements.get(key(file, parent.openingElement.getStart(sf)));
          break;
        }
      }
      elements.set(key(file, offset), item);
      function addClass(name, module) {
        if (!name) return;
        if (!classes.has(name)) classes.set(name, []);
        classes.get(name).push({ item, module });
      }
      if (/^[a-z]/.test(tag)) addClass("@" + tag);
      let budget = 64;
      function tokens(expr) {
        if (!expr || --budget < 0) return;
        if (ts.isJsxExpression(expr)) return tokens(expr.expression);
        if (ts.isStringLiteralLike(expr)) for (const name of expr.text.split(/\s+/)) addClass(name);
        else if (ts.isIdentifier(expr) && constants.has(expr.text)) tokens(constants.get(expr.text));
        else if (
          ts.isPropertyAccessExpression(expr) &&
          ts.isIdentifier(expr.expression) &&
          modules.has(expr.expression.text)
        )
          addClass(expr.name.text, modules.get(expr.expression.text));
        else if (ts.isConditionalExpression(expr)) {
          tokens(expr.whenTrue);
          tokens(expr.whenFalse);
        } else if (
          ts.isBinaryExpression(expr) &&
          expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        )
          tokens(expr.right);
        else if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
          const id = expr.expression.text;
          if (["cn", "clsx", "classNames", "twMerge"].includes(id))
            for (const arg of expr.arguments) tokens(arg);
          else {
            const k = key(file, id);
            if (!factories.has(k)) factories.set(k, []);
            factories.get(k).push(item);
            for (const expression of returns.get(id) ?? []) tokens(expression);
          }
        }
      }
      for (const attr of n.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) {
          item.spread = true;
          continue;
        }
        const name = attr.name.getText(sf),
          init = attr.initializer;
        if (name === "className") {
          tokens(init);
          continue;
        }
        if (["aria-label", "title", "label"].includes(name)) item.label = literal(init)?.slice(0, 100);
        if (/^on[A-Z]/.test(name)) item.event ??= name;
        if (name === "id" && (item.id = literal(init))) addClass("#" + item.id);
        if (["disabled", "aria-disabled", "open", "loading", "aria-busy"].includes(name)) states.push(name);
        if (!/^(?:on[A-Z]|style|children)/.test(name)) props[name] = init ? (literal(init) ?? null) : "true";
      }
      if (ts.isJsxOpeningElement(n))
        item.label ??= n.parent.children
          .filter(ts.isJsxText)
          .map((c) => c.text.trim())
          .join(" ")
          .trim()
          .slice(0, 100);
      if (!item.label && ts.isJsxOpeningElement(n)) {
        for (const child of n.parent.children) {
          if (!ts.isJsxExpression(child) || !child.expression || !ts.isCallExpression(child.expression))
            continue;
          const expr = child.expression;
          if (
            /(?:^|\.)t$/.test(expr.expression.getText(sf)) &&
            expr.arguments[0] &&
            ts.isStringLiteralLike(expr.arguments[0])
          )
            item.label = expr.arguments[0].text.slice(0, 100);
        }
      }
      for (let p = n.parent; p && !ts.isFunctionLike(p); p = p.parent)
        if (
          ts.isConditionalExpression(p) ||
          (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
        )
          states.push("conditional");
    }
    function visit(n) {
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) jsx(n);
      if (ts.isStringLiteralLike(n) && n.text.includes("--")) {
        for (const match of n.text.matchAll(/--[\w-]+/g)) {
          const row = { file, line: line(n), offset: n.getStart(sf), name: match[0] };
          if (/(?:^|\/)tailwind\.(?:config|preset)\.[cm]?[jt]s$/.test(file)) {
            const parts = [];
            for (let p = n.parent; p; p = p.parent)
              if (ts.isPropertyAssignment(p)) {
                const k = p.name.text;
                if (["colors", "textColor", "backgroundColor", "borderColor"].includes(k) && parts.length) {
                  adapters.push({ ...row, section: k, utility: parts.join("-") });
                  break;
                }
                if (k && k !== "DEFAULT") parts.unshift(k);
              }
          }
          strings.push(row);
        }
      }
      if (
        (ts.isTemplateExpression(n) && /var\(|--/.test(n.head.text)) ||
        (ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ["getPropertyValue", "setProperty"].includes(n.expression.name.text) &&
          !literal(n.arguments[0]))
      )
        gaps.push({ file, line: line(n), reason: "dynamic-token" });
      ts.forEachChild(n, visit);
    }
    visit(sf);
  }
  function targets(style) {
    if (style.element != null) return [elements.get(key(style.file, style.element))].filter(Boolean);
    if (style.component) return factories.get(key(style.file, style.component)) ?? [];
    const matches = new Set();
    // A tag alone is insufficient for a qualified selector. Keep unknown
    // combinators and runtime-only ancestors unassigned instead of expanding
    // them to every element of that type in the project.
    function candidates(part) {
      const attrs = [];
      const simple = part
        .replace(/\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([\w-]+)))?\]/g, (_, name, a, b, c) => {
          attrs.push([name, a ?? b ?? c]);
          return "";
        })
        .replace(/:(?:hover|focus-visible|focus|active|enabled|disabled|checked|selected)\b/g, "");
      if (!/^(?:[a-z][\w-]*)?(?:[.#][\w-]+)*$/.test(simple)) return new Set();
      const names = [...simple.matchAll(/([.#])([\w-]+)/g)].map((m) => (m[1] === "#" ? m[0] : m[2]));
      const tag = simple.match(/^[a-z][\w-]*/)?.[0];
      if (!names.length && tag) names.push("@" + tag);
      if (!names.length) return new Set();
      const pool = (name) =>
        (classes.get(name) ?? [])
          .filter((c) => (c.module ? c.module === style.file : !style.file.endsWith(".module.css")))
          .map((c) => c.item);
      const more = names.slice(1).map((n) => new Set(pool(n)));
      return new Set(
        pool(names[0]).filter(
          (el) =>
            (!tag || tag === el.tag) &&
            more.every((set) => set.has(el)) &&
            attrs.every(([k, v]) => Object.hasOwn(el.props, k) && (v === undefined || el.props[k] === v)),
        ),
      );
    }
    for (const selector of style.selector?.split(",") ?? []) {
      const parts = selector
        .trim()
        .replace(/^(?:\.(?:light|dark)|:root|html|\[data-theme=["']?(?:dark|light)["']?\])\s+/, "")
        .split(/\s+/);
      const leaves = candidates(parts.pop());
      const ancestors = parts.reverse().map(candidates);
      for (const el of leaves) {
        let current = el;
        if (
          ancestors.every((set) => {
            current = current.parent;
            while (current && !set.has(current)) current = current.parent;
            return !!current;
          })
        )
          matches.add(el);
      }
    }
    return [...matches];
  }
  function utilityRef(style) {
    const u = style.kind === "utility" && parseTailwindUtility(style.value);
    if (!u) return [];
    return adapters.filter(
      (a) =>
        a.utility === u.value &&
        (a.section === "colors" ||
          { textColor: "text", backgroundColor: "bg", borderColor: "border" }[a.section] === u.prefix),
    );
  }
  return {
    sources,
    inspect,
    scanText(file, text) {
      for (const [i, line] of text.split("\n").entries()) {
        for (const m of line.matchAll(/var\(\s*(--[\w-]+)/g))
          strings.push({ file, line: i + 1, name: m[1], kind: "external" });
      }
    },
    targets,
    utilityRef,
    strings,
    adapters,
    gaps,
    at: (file, offset) => elements.get(key(file, offset)),
    exclude() {
      excluded++;
    },
    get excluded() {
      return excluded;
    },
  };
}
