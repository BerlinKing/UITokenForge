import path from "node:path";
import ts from "typescript";
import postcss from "postcss";

function elementAt(source, line) {
  const matches = [];
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const start = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const end = source.getLineAndCharacterOfPosition(node.end - 1).line + 1;
      if (start <= line && line <= end) matches.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (matches.length !== 1) return undefined;
  const node = matches[0];
  const attributes = node.attributes.properties;
  if (!/^[a-z][\w-]*$/.test(node.tagName.getText()) ||
      attributes.some(a => ts.isJsxSpreadAttribute(a) || a.name.getText() === "style")) return null;
  const names = attributes.filter(a => a.name.getText() === "className");
  if (names.length !== 1 || !names[0].initializer || !ts.isStringLiteral(names[0].initializer)) return null;
  return new Set(names[0].initializer.text.split(/\s+/));
}

function priority(a, b) {
  return Number(b.important) - Number(a.important) || b.weight - a.weight || b.order - a.order;
}

export async function traceColor({ scope, line, property }, read) {
  const result = {
    status: "partial", location: `${scope}:${line}`, impact: "仅限该调用点，其他消费者未知",
    conclusion: `无法静态确定 ${property}`, evidence: [],
    limitations: ["仅比较直接导入 CSS 的顶层简单类选择器，未验证外部样式、运行时主题和计算样式"],
  };
  function incomplete(reason) {
    result.limitations.push(reason);
    return result;
  }
  const source = ts.createSourceFile(scope, await read(scope), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const classes = elementAt(source, line);
  if (classes === undefined) {
    result.needsLocation = true;
    return incomplete("该行没有唯一的 JSX 元素，请指定元素所在的文件和起始行");
  }
  if (!classes || source.parseDiagnostics.length) return incomplete("需要唯一的原生元素和静态 className，动态属性或内联样式需另查");

  const candidates = [];
  const variables = [];
  let order = 0;
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const specifier = stmt.moduleSpecifier.text;
    if (!/^\.\.?\/.*\.css$/i.test(specifier)) continue;
    const file = path.join(path.dirname(scope), specifier);
    let css;
    try {
      css = postcss.parse(await read(file), { from: file, map: false });
    } catch {
      return incomplete(`无法读取或解析项目内样式 ${file}`);
    }
    css.walkDecls(d => {
      const rule = d.parent;
      if (rule.type !== "rule") return;
      const prop = d.prop.startsWith("--") ? d.prop : d.prop.toLowerCase();
      if (!prop.startsWith("--") && ![property, "all", property.split("-")[0]].includes(prop)) return;
      const entry = { file, line: d.source.start.line, prop, value: d.value, important: d.important === true, order: order++ };
      for (const selector of rule.selectors) {
        if (rule.parent !== css) {
          result.limitations.push(`${file}:${entry.line} 嵌套规则需另查`);
          continue;
        }
        if (prop.startsWith("--")) {
          variables.push({ ...entry, selector });
          continue;
        }
        if (!/^(?:\.[\w-]+)+$/.test(selector) || prop !== property) {
          result.limitations.push(`${file}:${entry.line} 复杂选择器或简写需另查`);
          continue;
        }
        const names = selector.slice(1).split(".");
        if (names.every(name => classes.has(name))) candidates.push({ ...entry, selector, weight: names.length });
      }
    });
  }
  candidates.sort(priority);
  if (!candidates.length) return incomplete("未找到匹配的局部声明");
  const [winner] = candidates;
  result.conclusion = `局部静态匹配中 ${winner.selector} 的 ${property} 为 ${winner.value}`;
  for (const item of candidates) {
    const relation = item === winner ? "优先" : "被覆盖";
    result.evidence.push({ ...item, relation,
      description: `${item.file}:${item.line} ${item.selector} ${property}: ${item.value}${item.important ? " !important" : ""}（类数 ${item.weight}，${relation}）` });
  }
  const incompleteCoverage = result.limitations.length > 1;
  const token = /^var\(\s*(--[\w-]+)\s*\)$/.exec(winner.value)?.[1];
  if (token) {
    const bindings = variables.filter(d => d.prop === token);
    if (!bindings.length) return incomplete(`未找到 ${token} 的定义`);
    for (const item of bindings) {
      result.evidence.push({ ...item, relation: "变量候选",
        description: `${item.file}:${item.line} ${item.selector} ${token}: ${item.value}` });
    }
    result.limitations.push("变量取值取决于主题及继承范围");
  }
  result.status = incompleteCoverage ? "partial" : "static";
  return result;
}
