import ts from "typescript";

// Store data only, never AST parents or executable project code in the parse cache.
function unwrap(n) {
  while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)))
    n = n.expression;
  return n;
}
function expression(node, depth = 0) {
  const n = unwrap(node);
  if (!n || depth > 10) return;
  const sub = (x) => expression(x, depth + 1);
  if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return n.text;
  if (ts.isIdentifier(n)) return { ref: n.text };
  if (ts.isPropertyAccessExpression(n)) return { object: sub(n.expression), key: n.name.text };
  if (ts.isElementAccessExpression(n)) return { object: sub(n.expression), key: sub(n.argumentExpression) };
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return { parts: [sub(n.left), sub(n.right)] };
  if (ts.isTemplateExpression(n))
    return { parts: [n.head.text, ...n.templateSpans.flatMap((s) => [sub(s.expression), s.literal.text])] };
  if (ts.isObjectLiteralExpression(n) && n.properties.every((p) => ts.isPropertyAssignment(p) && p.name.text))
    return { fields: new Map(n.properties.map((p) => [p.name.text, sub(p.initializer)])) };
}
function viewName(n) {
  n = unwrap(n);
  if (n && ts.isJsxElement(n)) n = n.openingElement;
  if (n && (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n))) n = n.tagName;
  return n && ts.isIdentifier(n) ? n.text : undefined;
}
export function routeFacts(sf, line, imported, locals) {
  const values = new Map(),
    factories = new Map(),
    invocations = [],
    computed = [];
  const bodies = new Set();
  function record(name, fn) {
    if (!fn.body || !fn.parameters.every((p) => ts.isIdentifier(p.name))) return;
    let body = unwrap(fn.body);
    if (ts.isBlock(body) && body.statements.length === 1 && ts.isReturnStatement(body.statements[0]))
      body = unwrap(body.statements[0].expression);
    if (!body || !ts.isObjectLiteralExpression(body)) return;
    const get = (name) => {
      const p = body.properties.find((p) => p.name?.text === name);
      return p && (ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer);
    };
    const path = get("path"),
      view = viewName(get("Component") ?? get("element"));
    if (!path || !view) return;
    factories.set(name, {
      params: fn.parameters.map((p) => p.name.text),
      path: expression(path),
      view,
      target: imported.get(view)?.target ?? (locals.has(view) ? sf.fileName : undefined),
    });
    bodies.add(body);
  }
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) record(stmt.name.text, stmt);
    if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const d of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      if (ts.isFunctionLike(d.initializer)) record(d.name.text, d.initializer);
      else {
        const v = expression(d.initializer);
        if (v !== undefined) values.set(d.name.text, v);
      }
    }
  }
  function call(n) {
    if (!ts.isIdentifier(n.expression)) return;
    const name = n.expression.text;
    if (!factories.has(name) && !imported.has(name)) return;
    // Only consider module-level registrations, never arbitrary component calls.
    for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return;
    invocations.push({
      name,
      line: line(n),
      args: n.arguments.map((a) => {
        const id = viewName(a);
        return {
          value: expression(a),
          target: imported.get(id)?.target ?? (locals.has(id) ? sf.fileName : undefined),
        };
      }),
    });
  }
  return {
    data: { values, factories, invocations, computed },
    bodies,
    call,
    add: (n, target, at) => computed.push({ value: expression(n), target, line: at }),
  };
}

export function linkRoutes(nodes, follow) {
  function binding(node, name) {
    const ref = node.imported.get(name);
    if (!ref) return [node, name];
    const resolved = follow(nodes, ref.target, ref.symbol);
    return [nodes.get(resolved.file), resolved.component];
  }
  function evaluate(node, v, params, budget) {
    if (!node || (!v && v !== "") || --budget.left < 0) return;
    if (typeof v === "string") return v;
    if (v.fields) return { fields: v.fields, node, params };
    const sub = (x) => evaluate(node, x, params, budget);
    if (v.ref) {
      if (params.has(v.ref)) return params.get(v.ref);
      const [target, name] = binding(node, v.ref);
      return evaluate(target, target?.routeData?.values.get(name), new Map(), budget);
    }
    if (v.object) {
      const obj = sub(v.object),
        key = sub(v.key);
      if (typeof key === "string" && obj?.fields)
        return evaluate(obj.node, obj.fields.get(key), obj.params, budget);
    }
    if (v.parts) {
      const parts = v.parts.map(sub);
      if (parts.every((x) => typeof x === "string") && parts.join("").length <= 1024) return parts.join("");
    }
  }
  for (const node of nodes.values()) {
    if (!node.routeData) continue;
    const add = (path, target, line) => {
      if (typeof path === "string" && path.length <= 1024 && target) node.routes.push({ path, target, line });
      else node.gaps.push({ line, reason: target ? "dynamic-route" : "unresolved-route" });
    };
    for (const r of node.routeData.computed)
      add(evaluate(node, r.value, new Map(), { left: 64 }), r.target, r.line);
    for (const c of node.routeData.invocations) {
      const [origin, name] = binding(node, c.name);
      const factory = origin?.routeData?.factories.get(name);
      if (!factory) continue;
      const params = new Map(
        factory.params.map((p, i) => [p, evaluate(node, c.args[i]?.value, new Map(), { left: 64 })]),
      );
      const i = factory.params.indexOf(factory.view);
      add(
        evaluate(origin, factory.path, params, { left: 64 }),
        i < 0 ? factory.target : c.args[i]?.target,
        c.line,
      );
    }
  }
}
