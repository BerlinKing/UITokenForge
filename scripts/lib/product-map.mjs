import path from "node:path";
import { lstat, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import ts from "typescript";
import postcss from "postcss";
import { detectModules, inventoryFiles } from "./sweep/init.mjs";
import { reconRepository } from "./element-recon.mjs";
import { scanCssFile } from "./sweep/css-scanner.mjs";
import { scanAstFile } from "./sweep/ast-scanner.mjs";
import { sha } from "./utils.mjs";

export const sourceLimit = 2 * 1024 * 1024;
export const isStyle = file => /\.css$/i.test(file);
export const inScope = (file, scope) => scope === "." || file === scope || file.startsWith(scope + "/");

export function scopePath(scope = ".") {
  const normalized = path.posix.normalize(scope).replace(/\/$/, "");
  if (!normalized || path.isAbsolute(scope) || normalized === ".." || normalized.startsWith("../") || scope.includes("\\")) {
    throw new Error("Expected a project-relative scope");
  }
  return normalized;
}

export async function readSource(root, file) {
  const absolute = path.join(root, file);
  if (await realpath(absolute) !== absolute) throw new Error("symlink");
  const info = await lstat(absolute);
  if (!info.isFile() || info.size > sourceLimit) throw new Error("unsupported file or size");
  const text = await readFile(absolute, "utf8");
  if (text.includes("\0") || text.includes("\ufffd")) throw new Error("binary or invalid UTF-8");
  return text;
}

const extensions = [".tsx", ".ts", ".jsx", ".js", ".mts", ".mjs", ".css"];
function resolveImport(file, name, files) {
  const base = path.posix.join(path.posix.dirname(file), name);
  const stem = base.replace(/\.jsx?$/, "");
  return [base, ...extensions.flatMap(ext => [stem + ext, base + "/index" + ext])].find(f => files.has(f));
}

// Resolve only files already present in the source inventory. Never execute
// project configuration, follow links, or consult external package trees.
function aliasResolver(root) {
  const cache = new Map();
  async function config(dir) {
    if (!cache.has(dir)) cache.set(dir, (async () => {
      const file = path.posix.join(dir, "tsconfig.json");
      try {
        const parsed = ts.parseConfigFileTextToJson(file, await readSource(root, file));
        const opts = parsed.config?.compilerOptions;
        if (opts?.paths && typeof opts.paths === "object") {
          const base = path.posix.join(dir, typeof opts.baseUrl === "string" ? opts.baseUrl : ".");
          return Object.entries(opts.paths).sort(([a],[b]) => b.length - a.length)
            .map(([key, targets]) => ({key, targets, base}));
        }
      } catch { /* A directory need not contain a tsconfig. */ }
      return dir === "." ? [] : config(path.posix.dirname(dir));
    })());
    return cache.get(dir);
  }
  return file => config(path.posix.dirname(file));
}

function inspect(file, text, files, aliases = []) {
  const imports = [], calls = [], routes = [], gaps = [];
  const bindings = new Map(), router = new Map();
  const imported = new Map(), forwarded = new Map();
  const routeIds = [], interactions = [];
  function dependency(name, line) {
    if (!name.startsWith(".")) {
      for (const {key, targets, base} of aliases) {
        if (!Array.isArray(targets)) continue;
        const match = key.endsWith("*") ? name.startsWith(key.slice(0,-1)) : name === key;
        if (!match) continue;
        for (const pattern of targets) {
          if (typeof pattern !== "string" || path.isAbsolute(pattern)) continue;
          const rel = pattern.replace("*", () => name.slice(key.length - 1));
          const target = resolveImport(path.posix.join(base, "tsconfig.json"), rel, files);
          if (target) {
            imports.push({target, line});
            return target;
          }
        }
        gaps.push({line, reason: "alias"});
        return;
      }
      if (/^(@\/|~\/|#)/.test(name)) gaps.push({ line, reason: "alias" });
      return;
    }
    const target = resolveImport(file, name, files);
    if (target) imports.push({ target, line });
    else gaps.push({ line, reason: "unresolved-import" });
    return target;
  }
  if (isStyle(file)) {
    try {
      const css = postcss.parse(text, { map: false });
      css.walkAtRules("import", rule => {
        const name = rule.params.match(/^(?:url\(\s*)?["']([^"']+)["']/)?.[1];
        if (name) dependency(name, rule.source.start.line);
      });
    } catch {
      gaps.push({ reason: "parse" });
    }
  } else if (/\.(scss|less|sass)$/i.test(file)) {
    gaps.push({ reason: "preprocessor" });
  } else {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const line = n => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    if (sf.parseDiagnostics.length) gaps.push({ reason: "parse" });
    const localExports = [];
    for (const node of sf.statements) {
      if (ts.isExportAssignment(node) && !node.isExportEquals && ts.isIdentifier(node.expression))
        localExports.push(["default", node.expression.text]);
      if (ts.isExportDeclaration(node) && !node.isTypeOnly && !node.moduleSpecifier &&
          node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const spec of node.exportClause.elements)
          if (!spec.isTypeOnly) localExports.push([spec.name.text, (spec.propertyName ?? spec.name).text]);
      }
      if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier ||
          !ts.isStringLiteral(node.moduleSpecifier) || node.isTypeOnly || node.importClause?.isTypeOnly) continue;
      const target = dependency(node.moduleSpecifier.text, line(node));
      if (target && ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const spec of node.exportClause.elements) if (!spec.isTypeOnly)
          forwarded.set(spec.name.text, {target, symbol: (spec.propertyName ?? spec.name).text});
      }
      const clause = node.importClause;
      if (node.moduleSpecifier.text === "@react-router/dev/routes" && clause?.namedBindings &&
          ts.isNamedImports(clause.namedBindings)) {
        for (const item of clause.namedBindings.elements)
          router.set(item.name.text, (item.propertyName ?? item.name).text);
      }
      if (!clause || !target) continue;
      if (clause.name) {
        bindings.set(clause.name.text, target);
        imported.set(clause.name.text, {target, symbol:"default"});
      }
      const named = clause.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const entry of named.elements) if (!entry.isTypeOnly) {
          bindings.set(entry.name.text, target);
          imported.set(entry.name.text, {target, symbol:(entry.propertyName ?? entry.name).text});
        }
      } else if (named) bindings.set(named.name.text, target);
    }
    for (const [name, local] of localExports)
      if (imported.has(local)) forwarded.set(name, imported.get(local));
    function visit(node) {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
          (ts.isJsxElement(node.right) || ts.isJsxSelfClosingElement(node.right)) &&
          ts.isIdentifier(node.left) && /^(?:can[A-Z]|hasPermission|isAdmin|allowed)/.test(node.left.text))
        interactions.push({kind:"permission", line:line(node), tag:node.left.text});
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && router.has(node.expression.text)) {
        const kind = router.get(node.expression.text);
        if (kind === "route" || kind === "index") {
          const source = node.arguments[kind === "index" ? 0 : 1];
          const url = node.arguments[0];
          if (source && ts.isStringLiteral(source) && ts.isStringLiteral(url)) {
            const target = resolveImport(file, source.text, files);
            routes.push({path: kind === "index" ? "/" : url.text, target, line: line(node)});
            if (target) imports.push({target, line:line(node)});
            else gaps.push({line:line(node), reason:"unresolved-route"});
          } else gaps.push({line:line(node), reason:"dynamic-route"});
        }
      }
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        const condition = ts.isIfStatement(node) ? node.expression : node.condition;
        const gate = condition.getText(sf).match(/\b(?:can(?:Access|Manage|Edit|Write|Delete)\w*|isReadOnly|hasPermission|isAdmin|isOwner|isLoggedIn)\b/);
        if (gate) interactions.push({kind:"permission", line:line(node), tag:gate[0]});
      }
      if (ts.isObjectLiteralExpression(node)) {
        const field = key => node.properties.find(p => ts.isPropertyAssignment(p) &&
          (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key)?.initializer;
        const id = field("id"), route = field("path");
        if (id && route && ts.isElementAccessExpression(route) &&
            route.argumentExpression.getText(sf) === id.getText(sf)) {
          routes.push({path: route.getText(sf), line: line(route), symbolic: true, id: id.getText(sf)});
        }
      }
      if (ts.isGetAccessorDeclaration(node) && node.name.getText(sf) === "routeId") {
        for (const stmt of node.body?.statements ?? [])
          if (ts.isReturnStatement(stmt) && stmt.expression) routeIds.push(stmt.expression.getText(sf));
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) dependency(arg.text, line(node));
        else gaps.push({ line: line(node), reason: "dynamic-import" });
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const target = bindings.get(tag.split(".")[0]);
        if (target) calls.push({ tag, target, line: line(node) });
        if (/(?:dialog|modal|popover|drawer)$/i.test(tag)) interactions.push({kind:"dialog", line:line(node), tag});
        if (/^(?:PermissionGate|RequirePermission|RoleGuard|AccessGuard)$/.test(tag))
          interactions.push({kind:"permission", line:line(node), tag});
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) continue;
          const key = attr.name.getText(sf);
          const init = attr.initializer;
          if (key === "onContextMenu") interactions.push({kind:"context", line:line(attr), tag});
          if (/^(?:permission|allowedRoles|requiredRole|hasPermission)$/.test(key))
            interactions.push({kind:"permission", line:line(attr), tag});
          if (tag === "Route" && key === "path") {
            if (init && ts.isStringLiteral(init)) {
              const element = node.attributes.properties.find(a => ts.isJsxAttribute(a) && a.name.getText(sf) === "element");
              const expr = element?.initializer;
              const jsx = expr && ts.isJsxExpression(expr) ? expr.expression : null;
              const opening = jsx && ts.isJsxElement(jsx) ? jsx.openingElement : jsx;
              const target = opening && (ts.isJsxSelfClosingElement(opening) || ts.isJsxOpeningElement(opening))
                ? bindings.get(opening.tagName.getText(sf)) : undefined;
              routes.push({ path: init.text, line: line(attr), target });
            } else gaps.push({ line: line(attr), reason: "dynamic-route" });
          }
          if (key === "className" && init && ts.isJsxExpression(init) &&
              (!init.expression || !ts.isStringLiteralLike(init.expression))) {
            gaps.push({ line: line(attr), reason: "dynamic-class" });
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
  const css = isStyle(file) ? scanCssFile(file, text, { isTokenDefFile: true }) : null;
  const definitions = (css?.definitions ?? []).map(({ name, line }) => ({ name, line }));
  const refs = css?.references ?? (text.includes("var(") ? scanAstFile(file, text).varReferences : []);
  const references = refs.map(({ name, line }) => ({ name, line }));
  return { file, imports, calls, routes, gaps, definitions, references, routeIds, interactions, imported, forwarded };
}

export function reachable(roots, graph) {
  const result = new Set(roots);
  for (const file of result) for (const target of graph.get(file) ?? []) result.add(target);
  return result;
}

function connect(nodes) {
  const forward = new Map(), reverse = new Map(), owners = new Map();
  for (const node of nodes.values()) {
    for (const { name } of node.definitions) {
      if (!owners.has(name)) owners.set(name, new Set());
      owners.get(name).add(node.file);
    }
  }
  for (const node of nodes.values()) {
    const targets = new Set(node.imports.map(i => i.target));
    const variableLinks = [];
    for (const ref of node.references) {
      for (const target of owners.get(ref.name) ?? []) {
        if (target === node.file) continue;
        targets.add(target);
        variableLinks.push({ ...ref, target });
      }
    }
    node.variableLinks = variableLinks;
    forward.set(node.file, targets);
    for (const target of targets) {
      if (!reverse.has(target)) reverse.set(target, new Set());
      reverse.get(target).add(node.file);
    }
  }
  return { nodes, forward, reverse };
}

export function sourceGraph(sources, previous) {
  const nodes = new Map();
  const stablePaths = previous && sources.size === previous.sources.size &&
    [...sources.keys()].every(file => previous.sources.has(file));
  for (const [file, text] of sources) {
    const reuse = stablePaths && previous.sources.get(file) === text;
    nodes.set(file, reuse ? { ...previous.nodes.get(file) } : inspect(file, text, sources));
  }
  return { sources, ...connect(nodes) };
}

// Keep direct import edges intact. A binding can pass through several
// barrel files before reaching the component that renders the controls.
function followExport(nodes, file, symbol) {
  const seen = new Set(), via = [];
  while (nodes.get(file)?.forwarded.has(symbol)) {
    const key = JSON.stringify([file, symbol]);
    if (seen.has(key) || via.length >= 32) return { reason: "cyclic-or-deep-export" };
    seen.add(key);
    via.push(file);
    ({target:file, symbol} = nodes.get(file).forwarded.get(symbol));
  }
  return nodes.has(file) ? {file, via} : {reason:"missing-export-source"};
}

async function mapSources(root, scope, files, gaps, cache, versions) {
  const nodes = new Map();
  const aliases = aliasResolver(root);
  const inventory = sha(JSON.stringify([...files].sort()),64);
  const next = new Map();
  const pending = new Set([...files].filter(f => inScope(f, scope)).sort());
  for (const file of pending) {
    let text;
    try {
      text = await readSource(root, file);
    } catch {
      gaps.push({ file, reason: "unreadable-or-oversize" });
      continue;
    }
    const paths = await aliases(file);
    const version = sha(JSON.stringify([sha(text,64), paths]),64);
    const key = inventory + version;
    const old = cache?.get(file);
    const node = old?.key === key ? structuredClone(old.node) : inspect(file, text, files, paths);
    // Cache the parsed facts only, before route/link resolution mutates them.
    if (cache) next.set(file, old?.key === key ? old : {key, node:structuredClone(node)});
    versions?.set(file, sha(JSON.stringify([file, version, node.imports]),64));
    nodes.set(file, node);
    for (const { target } of node.imports) pending.add(target);
  }
  if (cache) {
    cache.clear();
    for (const [file, item] of next) cache.set(file, item);
  }
  return connect(nodes);
}

export async function productMap(repository, options = {}) {
  const root = await realpath(repository);
  const scope = scopePath(options.scope);
  if (!(await lstat(root)).isDirectory()) throw new Error("Expected repository directory");
  const inventory = await inventoryFiles(root);
  const files = new Set([...inventory.codeFiles, ...inventory.cssFiles]);
  const gaps = [];
  const { nodes, reverse } = await mapSources(root, scope, files, gaps, options.parseCache, options.versions);
  const elements = new Map();
  if (options.recon) {
    const report = await reconRepository(root, options.recon, { typescript: createRequire(import.meta.url).resolve("typescript") });
    for (const e of report.elements) {
      if (!nodes.has(e.file)) throw new Error("Recon element outside mapped sources");
      if (!elements.has(e.file)) elements.set(e.file, []);
      elements.get(e.file).push({ id: e.id, nodeId: e.nodeId, tag: e.locator.tag, lines: e.sources.map(s => s.line),
        states: e.states.map(s => s.name), runtime: "unverified" });
    }
  }
  const modules = detectModules(inventory).modules.map(m => m.paths[0].replace(/\/\*\*$/, ""))
    .filter(dir => [...nodes.keys()].some(f => inScope(f, dir)));
  const auxiliaryFile = file => /(?:^|\/)(?:tooling|e2e|fixtures|__tests__|__mocks__|stories)(?:\/|$)|\.(?:fixture|test|spec|stories)\./.test(file);
  const routeTargets = new Set();
  const controllers = new Map();
  const directoryKey = (file,id) => JSON.stringify([path.posix.dirname(file),id]);
  for (const node of nodes.values()) for (const id of node.routeIds) {
    if (!/\.[jt]sx$/i.test(node.file) || auxiliaryFile(node.file)) continue;
    const key = directoryKey(node.file,id);
    controllers.set(key, controllers.has(key) ? null : node);
  }
  const registered = new Set();
  for (const node of nodes.values()) {
    if (auxiliaryFile(node.file)) continue;
    for (const route of node.routes) {
      if (route.symbolic) {
        const controller = controllers.get(directoryKey(node.file,route.id));
        if (controller) {
          const local = controller.calls.filter(c => inScope(c.target, path.posix.dirname(node.file)));
          route.target = local.length === 1 ? local[0].target : controller.file;
          route.controller = controller.file;
          registered.add(path.posix.dirname(node.file));
        } else node.gaps.push({line:route.line, reason:"unresolved-route"});
      }
      if (route.target) routeTargets.add(route.target);
    }
  }
  const entries = [...nodes.values()].map(node => {
    const { file, imports, definitions, variableLinks } = node;
    const calls = node.calls.map(call => {
      const binding = node.imported.get(call.tag);
      if (!binding) return call;
      const link = followExport(nodes, binding.target, binding.symbol);
      if (link.reason) node.gaps.push({reason: link.reason, line:call.line});
      return link.via?.length ? {...call, implementation:link.file, via:link.via} : call;
    });
    const auxiliary = auxiliaryFile(file);
    const routes = auxiliary ? [] : node.routes;
    for (const gap of node.gaps) gaps.push({ file, ...gap });
    const consumers = [...(reverse.get(file) ?? [])].sort();
    const inRegistration = registered.has(path.posix.dirname(file));
    const conventional = /(?:^|\/)(?:pages\/(?:[^/]+\/)*[^/]+|page)\.[jt]sx$/i.test(file)
      && !/(?:^|\/)(?:components|hooks|utils|services)\/.*\.[jt]sx$/i.test(file);
    const pageCandidate = !auxiliary && inScope(file, scope) &&
      (routeTargets.has(file) || (!inRegistration && conventional));
    let implementation;
    if (pageCandidate && node.forwarded.has("default")) {
      const link = followExport(nodes, file, "default");
      if (link.reason) gaps.push({file, reason:link.reason});
      else implementation = link;
    }
    return { file, pageCandidate, implementation, routes, calls, interactions: auxiliary ? [] : node.interactions, imports, definitions, variableLinks, consumers, gaps: node.gaps, elements: elements.get(file) ?? [],
      role: inScope(file, scope) ? "scope" : "dependency",
      evidence: routes.length || calls.length || imports.length || elements.has(file) ? "source" : "directory" };
  }).sort((a,b) => a.file.localeCompare(b.file));
  if (!entries.length) gaps.push({ file: scope, reason: "no-supported-sources" });
  const limitations = ["已解析的相对导入和 paths 别名为静态线索。符号路由、同名变量和目录候选仍需核对，未验证运行时状态"];
  if (scope !== ".") limitations.push("仅含指定范围及其依赖，未枚举外部调用者");
  const result = {
    schema: "governui.map/1", project: sha(root), scope, modules, entries, gaps, limitations,
    summary: { files: entries.length, pages: entries.filter(e => e.pageCandidate).length,
      routes: entries.reduce((n,e) => n + (e.role === "scope" ? e.routes.length : 0), 0), shared: entries.filter(e => e.consumers.length > 1).length,
      runtimeVerified: 0 },
  };
  if (options.previous) {
    const prev = options.previous;
    if (prev.schema !== result.schema || prev.project !== result.project || prev.scope !== scope || !Array.isArray(prev.entries)) {
      throw new Error("Incompatible previous map");
    }
    const before = new Map(prev.entries.map(e => [e.file, JSON.stringify(e)]));
    result.delta = {
      added: entries.filter(e => !before.has(e.file)).map(e => e.file),
      changed: entries.filter(e => before.has(e.file) && before.get(e.file) !== JSON.stringify(e)).map(e => e.file),
      removed: prev.entries.filter(e => !nodes.has(e.file)).map(e => e.file),
    };
  }
  return result;
}

export function formatMap(report) {
  const { files, pages, routes, shared } = report.summary;
  const lines = report.delta
    ? Object.entries(report.delta).map(([key, names]) => `${key} (${names.length}) ${names.join(", ")}`)
    : [`范围 ${report.scope} · ${files} 个文件，${pages} 个页面候选，${routes} 个路由声明，${shared} 个共享来源`,
       `目录候选 ${report.modules.join(", ")}`,
       ...report.entries.filter(e => e.pageCandidate || e.routes.length || e.consumers.length > 1 || e.elements.length)
         .map(e => [e.file, ...e.routes.map(r => r.target ? r.path + " → " + r.target : r.path), ...e.calls.map(c => c.tag), ...e.elements.map(el => el.id),
           ...(e.consumers.length > 1 ? [`调用方 ${e.consumers.join(", ")}`] : [])].join(" · "))];
  if (!report.delta) {
    lines.push(`未覆盖 ${report.gaps.length} 项`, ...report.gaps.slice(0, 10).map(g => `${g.file} ${g.reason}`));
  }
  return [...lines, ...report.limitations].join("\n");
}
