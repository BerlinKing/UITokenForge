import ts from "typescript";
import { sha } from "./utils.mjs";

// Bound local call chains and link state by declaration, not setter naming.
export function componentFacts(sf, line, member, imported) {
  const cache = new WeakMap();
  function identifiers(pattern) {
    if (ts.isIdentifier(pattern)) return [pattern.text];
    return pattern.elements.flatMap((e) => (ts.isBindingElement(e) ? identifiers(e.name) : []));
  }
  function lookup(expr) {
    if (!ts.isIdentifier(expr)) return;
    for (let scope = expr.parent; scope; scope = scope.parent) {
      if (ts.isFunctionLike(scope) && scope.parameters.some((p) => identifiers(p.name).includes(expr.text)))
        return;
      if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
      if (!cache.has(scope)) {
        const names = new Map();
        for (const stmt of scope.statements) {
          if (ts.isFunctionDeclaration(stmt) && stmt.name) names.set(stmt.name.text, stmt);
          if (ts.isVariableStatement(stmt))
            for (const d of stmt.declarationList.declarations) {
              for (const id of identifiers(d.name))
                names.set(id, ts.isIdentifier(d.name) ? d.initializer : d);
            }
        }
        cache.set(scope, names);
      }
      if (cache.get(scope).has(expr.text)) return cache.get(scope).get(expr.text);
    }
  }
  function state(expr, index) {
    const d = lookup(expr);
    if (
      !d ||
      !ts.isVariableDeclaration(d) ||
      !ts.isArrayBindingPattern(d.name) ||
      !d.initializer ||
      !ts.isCallExpression(d.initializer) ||
      !["useState", "React.useState"].includes(member(d.initializer.expression))
    )
      return;
    const [value, setter] = d.name.elements;
    if (
      !value?.name ||
      !setter?.name ||
      !ts.isIdentifier(value.name) ||
      !ts.isIdentifier(setter.name) ||
      d.name.elements[index].name.text !== expr.text
    )
      return;
    return { name: value.name.text, line: line(d), offset: d.pos };
  }
  function openState(expr) {
    if (!expr) return;
    if (ts.isIdentifier(expr)) return state(expr, 0);
    if (ts.isPrefixUnaryExpression(expr) || ts.isParenthesizedExpression(expr))
      return openState(ts.isPrefixUnaryExpression(expr) ? expr.operand : expr.expression);
    if (ts.isBinaryExpression(expr)) return openState(expr.left);
    if (ts.isCallExpression(expr) && member(expr.expression) === "Boolean")
      return openState(expr.arguments[0]);
  }
  // Resolve props against the nearest lexical binding. The caller is
  // supplied later by the page traversal, never by matching event names globally.
  function callback(expr) {
    const name = member(expr);
    if (!name) return;
    const [base, key, ...tail] = name.split(".");
    if (tail.length) return;
    for (let scope = expr.parent; scope; scope = scope.parent) {
      if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
        for (const stmt of scope.statements) {
          if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === base) return;
          if (
            ts.isVariableStatement(stmt) &&
            stmt.declarationList.declarations.some((d) => identifiers(d.name).includes(base))
          )
            return;
        }
      }
      if (!ts.isFunctionLike(scope)) continue;
      for (const param of scope.parameters) {
        if (!identifiers(param.name).includes(base)) continue;
        if (ts.isIdentifier(param.name)) return key;
        if (!key && ts.isObjectBindingPattern(param.name)) {
          const item = param.name.elements.find((e) => ts.isIdentifier(e.name) && e.name.text === base);
          return item && (item.propertyName ?? item.name).text;
        }
        return;
      }
    }
  }
  function external(expr, arg) {
    const base = ts.isPropertyAccessExpression(expr) ? expr.expression : expr;
    if (!ts.isIdentifier(base)) return;
    const binding = lookup(base);
    const declaration = binding && ts.isVariableDeclaration(binding) ? binding : undefined;
    const init = declaration?.initializer ?? binding;
    if (!init || !ts.isCallExpression(init)) return;
    const hook = member(init.expression);
    if (!/(?:^|\.)use\w*(?:Store|Dispatch)$/.test(hook)) return;
    let action = ts.isPropertyAccessExpression(expr) ? expr.name.text : base.text;
    if (hook.endsWith("Dispatch") && arg && ts.isCallExpression(arg))
      action = member(arg.expression) || action;
    const select = init.arguments[0];
    if (select && ts.isArrowFunction(select) && ts.isPropertyAccessExpression(select.body))
      action = select.body.name.text;
    if (declaration && ts.isObjectBindingPattern(declaration.name)) {
      const field = declaration.name.elements.find((e) => e.name.getText(sf) === base.text);
      action = field?.propertyName?.getText(sf) ?? action;
    }
    return { name: hook + "." + action, line: line(init), external: true };
  }
  function reference(expr, depth, arg) {
    const name = member(expr);
    if (!name) return;
    const prop = callback(expr);
    const ref = !prop && ts.isIdentifier(expr) && !lookup(expr) ? imported.get(name) : undefined;
    const update = external(expr, arg);
    if (prop || ref || update) return { name, line: line(expr), depth, prop, ref, update };
  }
  function handler(expr) {
    if (!expr) return;
    const seen = new Set(),
      calls = [],
      digests = [];
    function trace(ref, depth) {
      let fn = ts.isIdentifier(ref) ? lookup(ref) : ref;
      if (
        fn &&
        ts.isCallExpression(fn) &&
        ["useCallback", "React.useCallback"].includes(member(fn.expression))
      )
        fn = fn.arguments[0];
      if (!fn || !ts.isFunctionLike(fn) || !fn.body || seen.has(fn) || seen.size >= 8) return;
      seen.add(fn);
      digests.push(sha(fn.getText(sf), 64));
      function visit(n) {
        if (calls.length >= 24 || ts.isFunctionLike(n)) return;
        if (ts.isCallExpression(n)) {
          const name = member(n.expression);
          if (name) {
            const arg = n.arguments[0];
            const literal =
              arg &&
              [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(
                arg.kind,
              );
            const update = state(n.expression, 1);
            calls.push(
              (!update && reference(n.expression, depth, arg)) || {
                name,
                line: line(n),
                depth,
                update,
                value: literal ? arg.getText(sf) : undefined,
              },
            );
            if (!update && depth < 3 && ts.isIdentifier(n.expression)) trace(n.expression, depth + 1);
          }
        }
        ts.forEachChild(n, visit);
      }
      visit(fn.body);
      return line(fn);
    }
    const start = trace(expr, 0);
    if (start) return { line: start, calls, digest: sha(JSON.stringify(digests), 64) };
    const ref = reference(expr, 0);
    if (ref) return { line: line(expr), calls: [ref], digest: sha(JSON.stringify(ref), 64) };
  }
  function styles(attr) {
    const key = attr.name.getText(sf);
    if (key !== "style" && key !== "className") return [];
    const rows = [];
    function visit(n, when) {
      if (!n || rows.length >= 16) return;
      if (ts.isConditionalExpression(n)) {
        const guard = member(n.condition) || "?";
        visit(n.whenTrue, [...when, guard]);
        visit(n.whenFalse, [...when, "!" + guard]);
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        visit(n.right, [...when, member(n.left) || "?"]);
      } else if (ts.isStringLiteralLike(n)) {
        const values =
          key === "className"
            ? n.text.split(/\s+/)
            : [...n.text.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]);
        for (const value of values.filter(Boolean).slice(0, 16 - rows.length))
          rows.push({ value: value.slice(0, 100), when, line: line(n) });
      } else if (ts.isJsxExpression(n)) visit(n.expression, when);
      else if (ts.isObjectLiteralExpression(n)) {
        for (const p of n.properties) if (ts.isPropertyAssignment(p)) visit(p.initializer, when);
      } else if (ts.isCallExpression(n) && /^(?:cn|clsx|classNames)$/.test(member(n.expression))) {
        for (const arg of n.arguments) visit(arg, when);
      }
    }
    visit(attr.initializer, []);
    return rows;
  }
  return { handler, styles, openState };
}
