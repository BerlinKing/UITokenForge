import path from "node:path";
import { readdir, lstat, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { RE2JS } from "re2js";
import ts from "typescript";
import postcss from "postcss";
import { detectModules, inventoryFiles } from "./sweep/init.mjs";
import { reconRepository } from "./element-recon.mjs";
import { scanCssFile } from "./sweep/css-scanner.mjs";
import { scanAstFile } from "./sweep/ast-scanner.mjs";
import { routeFacts, linkRoutes } from "./route-facts.mjs";
import { componentFacts } from "./component-facts.mjs";
import { scanFragileSourceTests } from "./fragile-tests.mjs";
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
export function aliasResolver(root, configs = new Map()) {
  const cache = new Map(),
    matchers = new Map();
  // Resolve package extends only inside real workspace folders. Never run
  // package scripts or follow node_modules links.
  let packages;
  async function workspacePackages() {
    const names = new Map();
    for (const base of ["packages", "apps", "configs"]) {
      const parent = path.join(root, base);
      if ((await realpath(parent).catch(() => null)) !== parent) continue;
      for (const child of (await readdir(parent, { withFileTypes: true })).slice(0, 512)) {
        if (!child.isDirectory() || child.name.startsWith(".")) continue;
        const dir = base + "/" + child.name;
        try {
          const { name, tsconfig } = JSON.parse(await readSource(root, dir + "/package.json"));
          if (typeof name === "string") names.set(name, names.has(name) ? null : { dir, tsconfig });
        } catch {
          /* Non-package folder. */
        }
      }
    }
    return names;
  }
  async function parentFile(dir, name) {
    if (/^\.{1,2}\//.test(name)) return path.posix.join(dir, name);
    const match = name.match(/^((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:\/(.+))?$/);
    if (!match) return;
    packages ??= workspacePackages();
    const pkg = (await packages).get(match[1]);
    if (!pkg) return;
    const sub = match[2] ?? pkg.tsconfig ?? "tsconfig.json";
    if (typeof sub !== "string" || path.isAbsolute(sub) || sub.split("/").includes("..")) return;
    return path.posix.join(pkg.dir, sub);
  }
  async function read(file, seen = new Set(), budget = { left: 32 }) {
    if (--budget.left < 0 || seen.size >= 16 || seen.has(file)) return {};
    if (!configs.has(file)) {
      try {
        const raw = await readSource(root, file);
        configs.set(file, ts.parseConfigFileTextToJson(file, raw).config ?? {});
      } catch {
        configs.set(file, null);
      }
    }
    const data = configs.get(file);
    if (!data) return;
    const dir = path.posix.dirname(file);
    let result = {};
    for (const name of [data.extends].flat().slice(0, 16)) {
      if (typeof name !== "string") continue;
      const resolved = await parentFile(dir, name);
      if (!resolved) continue;
      const parent = resolved.endsWith(".json") ? resolved : resolved + ".json";
      if (parent.split("/").some((part) => part.startsWith(".") || part === "node_modules")) continue;
      result = { ...result, ...(await read(parent, new Set(seen).add(file), budget)) };
    }
    const opts = data.compilerOptions;
    if (typeof opts?.baseUrl === "string") result.base = path.posix.join(dir, opts.baseUrl);
    if (opts?.paths && typeof opts.paths === "object") {
      result.paths = opts.paths;
      result.owner = dir;
    }
    return result;
  }
  async function config(dir) {
    if (!cache.has(dir))
      cache.set(
        dir,
        (async () => {
          const file = path.posix.join(dir, "tsconfig.json");
          const opts = await read(file);
          if (!opts) return dir === "." ? { defaults: [] } : config(path.posix.dirname(dir));
          const paths = (options) =>
            Object.entries(options.paths ?? {})
              .sort(([a], [b]) => b.length - a.length)
              .map(([key, targets]) => ({ key, targets, base: options.base ?? options.owner }));
          const projects = [];
          const refs = configs.get(file)?.references;
          for (const ref of Array.isArray(refs) ? refs.slice(0, 32) : []) {
            if (typeof ref?.path !== "string" || !/^(?:\.\/)?tsconfig[.\w-]*\.json$/.test(ref.path)) continue;
            const target = path.posix.join(dir, ref.path);
            const child = await read(target);
            const data = configs.get(target);
            if (!child || !data) continue;
            projects.push({
              files: data.files,
              include: data.include ?? (data.files ? [] : ["**/*"]),
              exclude: data.exclude,
              aliases: paths(child),
            });
          }
          return { dir, defaults: paths(opts), projects };
        })(),
      );
    return cache.get(dir);
  }
  return async (file) => {
    const { dir, defaults, projects } = await config(path.posix.dirname(file));
    if (!projects?.length) return defaults ?? [];
    const relative = path.posix.relative(dir, file);
    const matches = (patterns) =>
      Array.isArray(patterns) &&
      patterns.some((p) => {
        if (typeof p !== "string") return false;
        const pattern = p.replace(/^\.\//, "");
        if (!pattern.includes("*") && !pattern.includes("?"))
          return pattern === relative || relative.startsWith(pattern + "/");
        if (pattern.length > 512) return false;
        if (matchers.has(pattern)) return matchers.get(pattern).test(relative);
        const source = pattern
          .match(/\*\*\/|\*\*|\*|\?|./gu)
          ?.map((t) =>
            t === "**/"
              ? "(?:.*/)?"
              : t === "**"
                ? ".*"
                : t === "*"
                  ? "[^/]*"
                  : t === "?"
                    ? "[^/]"
                    : RE2JS.quote(t),
          )
          .join("");
        const re = RE2JS.compile("^" + source + "$");
        matchers.set(pattern, re);
        return re.test(relative);
      });
    const eligible = projects.filter((p) => matches(p.files) || (matches(p.include) && !matches(p.exclude)));
    if (eligible.length <= 1) return eligible[0]?.aliases ?? defaults;
    // Agreement is per alias. Never silently pick the root fallback on conflict.
    const keys = new Set(eligible.flatMap((p) => p.aliases.map((a) => a.key)));
    return [...keys]
      .sort((a, b) => b.length - a.length)
      .map((key) => {
        const entries = eligible.map((p) => p.aliases.find((a) => a.key === key));
        return new Set(entries.map((a) => JSON.stringify(a))).size === 1
          ? entries[0]
          : { key, conflict: true };
      });
  };
}

function inspect(file, text, files, aliases = []) {
  const imports = [], calls = [], routes = [], gaps = [];
  let routeData;
  const procedures = new Map();
  const bindings = new Map(), router = new Map();
  const imported = new Map(), forwarded = new Map();
  const owners = new Map(), localCalls = [];
  const routeIds = [], interactions = [], features = [], stars = [], declared = new Set();
  function dependency(name, line) {
    if (!name.startsWith(".")) {
      for (const {key, targets, base, conflict} of aliases) {
        const match = key.endsWith("*") ? name.startsWith(key.slice(0,-1)) : name === key;
        if (!match) continue;
        if (conflict) { gaps.push({line,reason:"config-conflict"}); return; }
        if (!Array.isArray(targets)) continue;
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
      if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
        if (node.modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) {
          declared.add("default");
          if (node.name) owners.set("default",node.name.text);
        } else if (ts.isVariableStatement(node)) {
          for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) declared.add(d.name.text);
        } else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node))
          declared.add(node.name?.text);
      }
      if (ts.isExportAssignment(node) && !node.isExportEquals) declared.add("default");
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
      if (ts.isExportDeclaration(node) && !node.exportClause) stars.push(target);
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

    function lazyTarget(expr) {
      if (!expr) return;
      if (ts.isArrowFunction(expr)) return lazyTarget(expr.body);
      if (!ts.isCallExpression(expr)) return;
      if (expr.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = expr.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) return dependency(arg.text, line(expr));
      } else if (["lazy", "React.lazy"].includes(expr.expression.getText(sf))) return lazyTarget(expr.arguments[0]);
    }
    for (const stmt of sf.statements) if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer || !ts.isCallExpression(d.initializer) ||
            !["lazy","React.lazy"].includes(d.initializer.expression.getText(sf))) continue;
        const target = lazyTarget(d.initializer);
        if (target) {
          bindings.set(d.name.text, target);
          imported.set(d.name.text, {target, symbol:"default"});
        }
      }
    }
    for (const [name, local] of localExports) {
      if (imported.has(local)) forwarded.set(name, imported.get(local));
      else { declared.add(name); owners.set(name,local); }
    }
    const locals = new Set();
    for (const stmt of sf.statements) {
      if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) locals.add(stmt.name.text);
      if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) locals.add(d.name.text);
    }
    const routesInfo = routeFacts(sf,line,imported,locals);
    routeData = routesInfo.data;
    function routeComponent(expr) {
      if (expr && ts.isJsxElement(expr)) expr = expr.openingElement;
      if (expr && (ts.isJsxSelfClosingElement(expr) || ts.isJsxOpeningElement(expr))) expr = expr.tagName;
      return expr && ts.isIdentifier(expr) ? bindings.get(expr.text) ?? (locals.has(expr.text) ? file : undefined) : lazyTarget(expr);
    }
    function member(expr) {
      if (!expr) return "";
      if (ts.isIdentifier(expr)) return expr.text;
      if (ts.isPropertyAccessExpression(expr)) {
        const base = member(expr.expression);
        if (base) return base + "." + expr.name.text;
      }
      return "";
    }
    function binding(expr) {
      if (expr && ts.isArrowFunction(expr)) {
        expr = expr.body;
        if (ts.isVoidExpression(expr)) expr = expr.expression;
        if (ts.isCallExpression(expr)) expr = expr.expression;
      }
      return member(expr);
    }
    function caption(child) {
      if (ts.isJsxText(child)) return child.text.trim();
      if (!ts.isJsxExpression(child) || !child.expression) return "";
      const expr = child.expression;
      if (ts.isStringLiteralLike(expr)) return expr.text;
      if (!ts.isCallExpression(expr) || !/^(?:I18n\.|i18n\.)?t$/.test(member(expr.expression))) return "";
      const key = expr.arguments[0];
      return key && ts.isStringLiteralLike(key) ? key.text : "";
    }
    const facts = componentFacts(sf, line, member, imported);
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.body && (stmt.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword) || [...owners.values()].includes(stmt.name?.text)))
        procedures.set(stmt.name?.text ?? "default",facts.handler(stmt));
      if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && ts.isFunctionLike(d.initializer) && (declared.has(d.name.text) || [...owners.values()].includes(d.name.text)))
          procedures.set(d.name.text,facts.handler(d.initializer));
      }
    }
    let owner;
    function stateHints(condition) {
      if (!/\.[jt]sx$/i.test(file)) return;
      const value = condition.getText(sf);
      for (const [kind, pattern] of [
        ["loading", /\b(?:isLoading|loading|isPending|isFetching)\b/],
        ["error", /\b(?:error|isError|hasError|failed)\b/],
        ["empty", /\b(?:isEmpty|empty)\b|\.length\s*===?\s*0/],
      ]) {
        const match = value.match(pattern);
        if (match) interactions.push({owner, kind, line:line(condition), tag:match[0]});
      }
    }
    function visit(node) {
      const previous = owner;
      if (ts.isCallExpression(node)) routesInfo.call(node);
      if (ts.isSourceFile(node.parent ?? node) && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)))
        owner = node.name?.text ?? "default";
      if (ts.isExportAssignment(node)) owner = "default";
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && ts.isSourceFile(node.parent.parent.parent))
        owner = node.name.text;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
        stateHints(node.left);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
          (ts.isJsxElement(node.right) || ts.isJsxSelfClosingElement(node.right)) &&
          ts.isIdentifier(node.left) && /^(?:can[A-Z]|hasPermission|isAdmin|allowed)/.test(node.left.text))
        interactions.push({owner, kind:"permission", line:line(node), tag:node.left.text});
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && router.has(node.expression.text)) {
        const kind = router.get(node.expression.text);
        if (kind === "route" || kind === "index") {
          const source = node.arguments[kind === "index" ? 0 : 1];
          const url = node.arguments[0];
          if (source && ts.isStringLiteral(source) && url) {
            const target = resolveImport(file, source.text, files);
            if(kind==="index"||ts.isStringLiteralLike(url))routes.push({path: kind === "index" ? "/" : url.text, target, line: line(node)});
            else routesInfo.add(url,target,line(node));
            if (target) imports.push({target, line:line(node)});
            else gaps.push({line:line(node), reason:"unresolved-route"});
          } else gaps.push({line:line(node), reason:"dynamic-route"});
        }
      }
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        const condition = ts.isIfStatement(node) ? node.expression : node.condition;
        stateHints(condition);
        const gate = condition.getText(sf).match(/\b(?:can(?:Access|Manage|Edit|Write|Delete)\w*|isReadOnly|hasPermission|isAdmin|isOwner|isLoggedIn)\b/);
        if (gate) interactions.push({owner, kind:"permission", line:line(node), tag:gate[0]});
      }
      if (ts.isObjectLiteralExpression(node) && !routesInfo.bodies.has(node)) {
        const field = key => node.properties.find(p => ts.isPropertyAssignment(p) &&
          (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key)?.initializer;
        const id = field("id"), route = field("path");
        const view = field("element") ?? field("Component") ?? field("lazy");
        if (route && view) {
          const target = routeComponent(view);
          if (ts.isStringLiteralLike(route) && target) routes.push({path:route.text, target, line:line(route)});
          else routesInfo.add(route,target,line(route));
        } else if (id && route && ts.isElementAccessExpression(route) &&
            route.argumentExpression.getText(sf) === id.getText(sf)) {
          routes.push({path: route.getText(sf), line: line(route), symbolic: true, id: id.getText(sf)});
        }
      }
      if (ts.isGetAccessorDeclaration(node) && node.name.getText(sf) === "routeId") {
        for (const stmt of node.body?.statements ?? [])
          if (ts.isReturnStatement(stmt) && stmt.expression) routeIds.push(stmt.expression.getText(sf));
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        interactions.push({owner, kind:"lazy", line:line(node), tag:"import()"});
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) {
          dependency(arg.text, line(node));
        }
        else gaps.push({ line: line(node), reason: "dynamic-import" });
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const target = bindings.get(tag.split(".")[0]);
        const props = [];
        if (target) calls.push({ owner, tag, target, line: line(node), offset:node.getStart(sf), props });
        else if (locals.has(tag) && /^[A-Z]/.test(tag)) localCalls.push({owner, tag, target:file, component:tag, line:line(node), offset:node.getStart(sf), props});
        if (/(?:dialog|modal|popover|drawer)$/i.test(tag)) interactions.push({owner, kind:"dialog", line:line(node), tag});
        if (/^(?:DropdownMenu|DropdownMenuContent|Tooltip|Toast)$/.test(tag))
          interactions.push({owner, kind:tag.startsWith("Dropdown") ? "dropdown" : tag.toLowerCase(), line:line(node), tag});
        if (/^(?:PermissionGate|RequirePermission|RoleGuard|AccessGuard)$/.test(tag))
          interactions.push({owner, kind:"permission", line:line(node), tag});
        const actions = [], states = [], handlers = [];
        let label = "", open;
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) continue;
          const key = attr.name.getText(sf);
          const init = attr.initializer;
          if ((target || locals.has(tag)) && /^on[A-Z]/.test(key) && init && ts.isJsxExpression(init)) {
            const detail = facts.handler(init.expression);
            if (detail) props.push({event:key,...detail});
          }
          if (/^(onClick|onSubmit|onChange|onSelect|onContextMenu|onConfirm|href)$/.test(key)) {
            const handler = init && ts.isJsxExpression(init) ? init.expression : null;
            const detail = facts.handler(handler);
            if (detail) handlers.push({event:key, ...detail});
            const name = binding(handler);
            actions.push(name ? key + "=" + name : key);
          }
          if (/^(disabled|aria-disabled|aria-busy|open|loading)$/.test(key)) {
            const value = init && ts.isJsxExpression(init) ? init.expression : null;
            if (key === "open") open = facts.openState(value);
            const name = member(value);
            states.push(name ? key + "=" + name : key);
            if (value) stateHints(value);
            if (key === "disabled" || key === "aria-disabled") interactions.push({owner, kind:"disabled", line:line(attr), tag});
          }
          if (/^(aria-label|title|label)$/.test(key) && init && ts.isStringLiteral(init)) label = init.text;
          if (key === "onContextMenu") interactions.push({owner, kind:"context", line:line(attr), tag});
          if (/^(?:permission|allowedRoles|requiredRole|hasPermission)$/.test(key))
            interactions.push({owner, kind:"permission", line:line(attr), tag});
          if (tag === "Route" && key === "path") {
            if (init && (ts.isStringLiteral(init) || ts.isJsxExpression(init))) {
              const element = node.attributes.properties.find(a => ts.isJsxAttribute(a) && ["element","Component"].includes(a.name.getText(sf)));
              const expr = element?.initializer;
              const jsx = expr && ts.isJsxExpression(expr) ? expr.expression : null;
              const target = routeComponent(jsx);
              if (ts.isJsxExpression(init)) routesInfo.add(init.expression,target,line(attr));
              else {
                if (!target) gaps.push({line:line(attr), reason:"unresolved-route"});
                routes.push({ path: init.text, line: line(attr), target });
              }
            } else gaps.push({ line: line(attr), reason: "dynamic-route" });
          }
          if (key === "className" && init && ts.isJsxExpression(init) &&
              (!init.expression || !ts.isStringLiteralLike(init.expression))) {
            gaps.push({ line: line(attr), reason: "dynamic-class" });
          }
        }
        if (actions.length) {
          if (ts.isJsxOpeningElement(node))
            label = node.parent.children.map(caption).filter(Boolean).join(" ") || label;
          let child = node;
          for (let depth = 0; depth < 16 && child.parent; depth++) {
            const parent = child.parent;
            if (ts.isFunctionLike(parent)) break;
            if (ts.isBinaryExpression(parent) && parent.right === child &&
                parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && member(parent.left))
              states.push(member(parent.left));
            if (ts.isConditionalExpression(parent) && member(parent.condition) && parent.condition !== child)
              states.push((child === parent.whenFalse ? "!" : "") + member(parent.condition));
            child = parent;
          }
          const styles = node.attributes.properties.filter(ts.isJsxAttribute).flatMap(facts.styles);
          features.push({owner, handlers, open, styles, digest:sha(node.getText(sf),64), tag, line:line(node), label:label.replace(/\s+/g," ").slice(0,80), actions, states});
        }
      }
      ts.forEachChild(node, visit);
      owner = previous;
    }
    visit(sf);
    const dialogs = new Map();
    for (const feature of features) if (feature.open) {
      const confirm = feature.handlers.find(h => h.event === "onConfirm");
      if (!confirm) continue;
      const offset = feature.open.offset;
      if (!dialogs.has(offset)) dialogs.set(offset,[]);
      dialogs.get(offset).push({tag:feature.tag,line:feature.line,confirm,digest:feature.digest});
    }
    for (const feature of features) {
      const offsets = new Set(feature.handlers.flatMap(h => h.calls.flatMap(c => c.update ? [c.update.offset] : [])));
      feature.dialogs = [...offsets].flatMap(offset => dialogs.get(offset) ?? []).slice(0,8);
    }
  }
  const css = isStyle(file) ? scanCssFile(file, text, { isTokenDefFile: true }) : null;
  const definitions = (css?.definitions ?? []).map(({ name, line }) => ({ name, line }));
  const refs = css?.references ?? (text.includes("var(") ? scanAstFile(file, text).varReferences : []);
  const references = refs.map(({ name, line }) => ({ name, line }));
  return { file, imports: [...new Map(imports.map(i => [JSON.stringify(i),i])).values()],
    calls, routes, routeData, procedures, gaps, definitions, references, routeIds, interactions, features, imported, forwarded, declared, stars, owners, localCalls };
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
  let budget = 256;
  function resolve(file, symbol, seen) {
    const node = nodes.get(file);
    const key = JSON.stringify([file, symbol]);
    if (!node) return {reason:"missing-export-source"};
    if (seen.has(key) || seen.size >= 32 || --budget < 0) return {reason:"cyclic-or-deep-export"};
    const next = new Set(seen).add(key);
    const explicit = node.forwarded.get(symbol);
    if (explicit) return resolve(explicit.target, explicit.symbol, next);
    if (node.declared.has(symbol)) return {file, component:node.owners.get(symbol) ?? symbol, via:[...seen].map(k => JSON.parse(k)[0])};
    if (symbol === "default") return {reason:"missing-export-source"};
    const hits = new Map();
    for (const target of node.stars) {
      if (!target || !nodes.has(target)) return {reason:"unresolved-star-export"};
      const hit = resolve(target, symbol, next);
      if (hit.file) hits.set(JSON.stringify([hit.file,hit.component]), hit);
      else if (hit.reason !== "missing-export-source") return hit;
    }
    if (hits.size > 1) return {reason:"ambiguous-export"};
    return hits.values().next().value ?? {reason:"missing-export-source"};
  }
  return resolve(file, symbol, new Set());
}

async function mapSources(root, scope, files, gaps, cache, versions, snapshot, workspaceAliases = []) {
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
    if(snapshot && snapshot.get(file)!==sha(text,64)) throw Error("Source changed during token lookup");
    const paths = [...await aliases(file), ...(typeof workspaceAliases === "function" ? workspaceAliases(file) : workspaceAliases)];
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
  const files = options.snapshot ? new Set([...inventory.codeFiles,...inventory.cssFiles].filter(f=>options.snapshot.has(f))) : new Set([...inventory.codeFiles, ...inventory.cssFiles]);
  const gaps = [];
  const { nodes, reverse } = await mapSources(root, scope, files, gaps, options.parseCache, options.versions, options.snapshot, options.workspaceAliases);
  linkRoutes(nodes,followExport);
  for (const node of nodes.values()) {
    for (const h of [...node.features.flatMap(f=>f.handlers), ...[...node.calls,...node.localCalls].flatMap(c=>c.props), ...node.procedures.values()]) {
      for (const call of h?.calls ?? []) if (call.ref) {
        const link = followExport(nodes,call.ref.target,call.ref.symbol);
        if (link.file) call.ref = {target:link.file,symbol:link.component};
      }
    }
  }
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
  const auxiliaryFile = file => /(?:^|\/)(?:tooling|tools|scripts|tests?|e2e|fixtures|__tests__|__mocks__|stories|storybook|__fixtures__)(?:\/|$)|\.(?:fixture|test|spec|stories)\./.test(file);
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
      const namespace = options.workspaceAliases && call.tag.match(/^\w+\.(\w+)$/);
      const binding = node.imported.get(call.tag) ?? (namespace && !node.imported.has(call.tag.split(".")[0])
        ? {target:call.target, symbol:namespace[1]} : undefined);
      if (!binding) return call;
      const link = followExport(nodes, binding.target, binding.symbol);
      if (link.reason) node.gaps.push({reason: link.reason, line:call.line});
      return link.via?.length ? {...call, component:link.component, implementation:link.file, via:link.via}
        : {...call, component:link.component};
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
    let component = node.declared.has("default") ? node.owners.get("default") ?? "default" : undefined;
    if (pageCandidate && node.forwarded.has("default")) {
      const link = followExport(nodes, file, "default");
      if (link.reason) gaps.push({file, reason:link.reason});
      else {
        component = link.component;
        implementation = {file:link.file, via:link.via};
      }
    }
    return { file, procedures:node.procedures, pageCandidate, implementation, component, localCalls:node.localCalls, routes, calls, features: auxiliary ? [] : node.features, references: node.references, interactions: auxiliary ? [] : node.interactions, imports, definitions, variableLinks, consumers, gaps: node.gaps, elements: elements.get(file) ?? [],
      role: inScope(file, scope) ? "scope" : "dependency",
      evidence: routes.length || calls.length || imports.length || elements.has(file) ? "source" : "directory" };
  }).sort((a,b) => a.file.localeCompare(b.file));
  if (!entries.length) gaps.push({ file: scope, reason: "no-supported-sources" });
  const targetCssFiles = entries.filter(e => isStyle(e.file)).map(e => e.file);
  const fragileSourceTests = await scanFragileSourceTests(root, { targetCssFiles });
  const limitations = ["已解析的相对导入和 paths 别名为静态线索。符号路由、同名变量和目录候选仍需核对，未验证运行时状态"];
  if (scope !== ".") limitations.push("仅含指定范围及其依赖，未枚举外部调用者");
  const result = {
    schema: "governui.map/1", project: sha(root), scope, modules, entries, gaps, fragileSourceTests, limitations,
    summary: { files: entries.length, pages: entries.filter(e => e.pageCandidate).length,
      routes: entries.reduce((n,e) => n + (e.role === "scope" ? e.routes.length : 0), 0), shared: entries.filter(e => e.consumers.length > 1).length,
      fragileSourceTests: fragileSourceTests.length,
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
    if (report.fragileSourceTests?.length) {
      lines.push(
        `脆弱源码测试预警 ${report.fragileSourceTests.length} 项（fragile-source-test）`,
        ...report.fragileSourceTests.slice(0, 10).map(w => `${w.file}:${w.line} ${w.signals.join(", ")}`)
      );
    }
  }
  return [...lines, ...report.limitations].join("\n");
}
