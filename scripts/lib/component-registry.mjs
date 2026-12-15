import path from "node:path";
import { realpath, lstat } from "node:fs/promises";
import ts from "typescript";
import { inventoryFiles } from "./sweep/init.mjs";
import { safeDesignFile } from "./design.mjs";
import { designFacts } from "./design-facts.mjs";
import { readSource, scopePath, productMap } from "./product-map.mjs";
import { sha } from "./utils.mjs";

const strings = (v) =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);
export function validateContract(c) {
  if (
    c?.schema !== "governui.component/1" ||
    !Number.isInteger(c.version) ||
    c.version < 1 ||
    !/^L[1-5]$/.test(c.layer) ||
    !strings([c.id, c.source, c.origin, c.name]) ||
    !strings(c.parts) ||
    !c.parts.includes("root") ||
    !strings(c.states) ||
    !strings(c.styles) ||
    !Array.isArray(c.claims) ||
    !Array.isArray(c.combinations) ||
    !c.axes ||
    typeof c.axes !== "object" ||
    Array.isArray(c.axes) ||
    !Object.values(c.axes).every(strings)
  )
    throw Error("Invalid component contract");
  for (const row of c.combinations)
    if (
      !row ||
      !Object.keys(row).length ||
      !Object.entries(row).every(
        ([k, v]) => Object.hasOwn(c.axes, k) && c.axes[k].includes(v),
      )
    )
      throw Error("Unknown combination");
  const owners = new Map(),
    conflicts = [];
  for (const r of c.claims) {
    if (
      !c.parts.includes(r.part) ||
      r.owner === "layout" ||
      !strings([r.owner]) ||
      !strings(r.owned) ||
      !strings(r.layout)
    )
      throw Error("Unknown part or owner");
    for (const prop of [...r.owned, ...r.layout]) {
      const key = r.part + "/" + prop,
        owner = r.layout.includes(prop) ? "layout" : r.owner;
      if (
        (owners.has(key) && owners.get(key) !== owner) ||
        (r.layout.includes(prop) && r.owned.includes(prop)) ||
        (owner !== "layout" && owner !== c.id)
      )
        conflicts.push(key);
      owners.set(key, owner);
    }
  }
  if (!c.claims.some((r) => r.part === "root" && r.owned.length))
    throw Error("Missing root policy");
  return [...new Set(conflicts)];
}

async function safeRead(root, file) {
  if (
    !safeDesignFile(file) ||
    !file ||
    scopePath(file) !== file ||
    (await lstat(path.join(root, file))).nlink !== 1
  )
    throw Error("Unsafe source");
  return readSource(root, file);
}
const key = (file, name) => file + "#" + name;
const unwrap = (n) =>
  n && ts.isParenthesizedExpression(n) ? unwrap(n.expression) : n;
function inspectJsx(sf, line, unit) {
  const { file } = unit;
  function visit(n) {
    if (
      ts.isVariableDeclaration(n) &&
      n.initializer &&
      ts.isObjectLiteralExpression(n.initializer) &&
      /Classes$/.test(n.name.getText(sf))
    ) {
      const items = n.initializer.properties
        .filter(ts.isPropertyAssignment)
        .filter((p) => ts.isStringLiteralLike(p.initializer))
        .map((p) => ({
          name: p.name.text,
          value: p.initializer.text,
          line: line(p),
        }));
      if (items.length)
        unit.maps.push({ name: n.name.getText(sf), line: line(n), items });
    }
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(sf),
        props = {},
        attrs = [],
        ancestors = [],
        dynamic = [];
      for (const a of n.attributes.properties) {
        if (ts.isJsxSpreadAttribute(a)) {
          dynamic.push("spread");
          continue;
        }
        const name = a.name.getText(sf),
          v =
            a.initializer && ts.isJsxExpression(a.initializer)
              ? a.initializer.expression
              : a.initializer;
        attrs.push(name);
        if (
          [
            "variant",
            "size",
            "atomic",
            "fullWidth",
            "floating",
            "placement",
            "iconAction",
            "isLoading",
            "role",
            "type",
            "disabled",
            "asChild",
            "id",
            "data-slot",
          ].includes(name)
        ) {
          props[name] = !v
            ? "true"
            : ts.isStringLiteralLike(v)
              ? v.text
              : [
                    ts.SyntaxKind.TrueKeyword,
                    ts.SyntaxKind.FalseKeyword,
                  ].includes(v.kind)
                ? v.getText(sf)
                : "?";
          if (props[name] === "?") dynamic.push(name);
        }
      }
      const element = ts.isJsxOpeningElement(n) ? n.parent : n;
      let owner, forward;
      for (let p = element.parent; p && !ts.isSourceFile(p); p = p.parent) {
        if (ts.isJsxElement(p)) ancestors.push(p.openingElement.getStart(sf));
        if (ts.isFunctionLike(p)) {
          const first = p.parameters[0]?.name;
          let body = unwrap(p.body);
          if (
            body &&
            ts.isBlock(body) &&
            body.statements.length === 1 &&
            ts.isReturnStatement(body.statements[0])
          )
            body = unwrap(body.statements[0].expression);
          const a = n.attributes.properties[0];
          if (
            body === element &&
            first &&
            ts.isIdentifier(first) &&
            n.attributes.properties.length === 1 &&
            ts.isJsxSpreadAttribute(a) &&
            ts.isIdentifier(a.expression) &&
            a.expression.text === first.text &&
            (ts.isJsxSelfClosingElement(n) || !element.children.length)
          )
            forward = true;
        }
        if (
          !owner &&
          ((ts.isVariableDeclaration(p) &&
            ts.isVariableStatement(p.parent.parent) &&
            ts.isSourceFile(p.parent.parent.parent)) ||
            ts.isFunctionDeclaration(p) ||
            ts.isClassDeclaration(p)) &&
          /^[A-Z]/.test(p.name?.text ?? "")
        ) {
          owner = p.name.text;
          unit.defs.set(owner, line(p));
        }
      }
      unit.elements.push({
        file,
        line: line(n),
        offset: n.getStart(sf),
        end: sf.getLineAndCharacterOfPosition(n.end).line + 1,
        tag,
        owner,
        forward,
        props,
        attrs,
        dynamic,
        ancestors,
      });
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);
}

// Resolve workspace packages only to files in the snapshot. No module loading.
async function workspace(root, extra, gaps) {
  const scopes = extra
    .filter((f) => path.basename(f) === "pnpm-workspace.yaml")
    .map((f) => path.dirname(f))
    .filter((f) => f !== ".")
    .sort((a, b) => b.length - a.length);
  const boundary = (file) =>
    scopes.find((s) => file.startsWith(s + "/")) ?? ".";
  const groups = new Map();
  for (const scope of [...scopes, "."]) groups.set(scope, new Map());
  for (const f of extra
    .filter((x) => path.basename(x) === "package.json" && safeDesignFile(x))
    .sort()) {
    try {
      const pkg = JSON.parse(await safeRead(root, f)),
        entry = pkg.exports?.["."] ?? pkg.exports;
      const main =
        (typeof entry === "string"
          ? entry
          : (entry?.import ?? entry?.default)) ??
        pkg.module ??
        pkg.main;
      if (typeof pkg.name !== "string" || typeof main !== "string") continue;
      const packages = groups.get(boundary(f));
      if (packages.has(pkg.name)) {
        gaps.push({ file: f, reason: "ambiguous-package" });
        packages.set(pkg.name, null);
        continue;
      }
      packages.set(pkg.name, {
        key: pkg.name,
        base: path.dirname(f),
        targets: [main],
      });
    } catch {
      gaps.push({ file: f, reason: "package-metadata" });
    }
  }
  for (const [k, v] of groups) groups.set(k, [...v.values()].filter(Boolean));
  return (file) => groups.get(boundary(file));
}
export async function registry(repository, options = {}) {
  const base = await realpath(repository),
    scope = scopePath(options.scope),
    root = path.join(base, scope);
  if ((await realpath(root)) !== root || !(await lstat(root)).isDirectory())
    throw Error("Invalid scope");
  if (
    typeof options.contract === "string" &&
    !options.contract.endsWith(".json")
  )
    throw Error("Expected component JSON");
  const contract =
    typeof options.contract === "string"
      ? JSON.parse(await safeRead(root, options.contract))
      : options.contract;
  const conflicts = contract ? validateContract(contract) : [];
  if (options.contract != null && !contract) throw Error("Invalid contract");
  const extra = [],
    inventory = await inventoryFiles(root, extra),
    snapshot = new Map(),
    units = new Map(),
    gaps = [],
    css = [];
  const aliases = await workspace(root, extra, gaps);
  for (const file of [...inventory.codeFiles, ...inventory.cssFiles].sort()) {
    options.signal?.throwIfAborted();
    if (!safeDesignFile(file)) {
      gaps.push({ reason: "excluded-sensitive" });
      continue;
    }
    if (!/\.(?:[cm]?[jt]sx?|css)$/.test(file)) {
      gaps.push({ file, reason: "unsupported-style" });
      continue;
    }
    let text;
    try {
      text = await safeRead(root, file);
    } catch {
      gaps.push({ file, reason: "unreadable-or-oversize" });
      continue;
    }
    snapshot.set(file, sha(text, 64));
    if (!file.endsWith(".css") && !/<[A-Za-z]|\bcva\s*\(/.test(text)) continue;
    const unit = { file, elements: [], defs: new Map(), maps: [] };
    try {
      const parsed = designFacts(
        file,
        text,
        {
          ownership: true,
          inspect: (_, sf, line) => inspectJsx(sf, line, unit),
        },
        true,
      );
      gaps.push(...parsed.gaps);
      if (file.endsWith(".css")) {
        css.push(...parsed.facts);
        continue;
      }
      unit.facts = parsed.facts;
      const byOffset = new Map(unit.elements.map((e) => [e.offset, e]));
      for (const fact of parsed.facts) {
        const el = byOffset.get(fact.element);
        if (el) (el.facts ??= []).push(fact);
      }
      for (const el of unit.elements) {
        el.facts ??= [];
        el.parents = el.ancestors.map((a) => byOffset.get(a)).filter(Boolean);
        for (const g of parsed.gaps)
          if (g.line >= el.line && g.line <= el.end) el.dynamic.push(g.reason);
      }
      units.set(file, unit);
    } catch {
      gaps.push({ file, reason: "parse-failed" });
    }
  }
  const versions = new Map();
  const map = await productMap(root, {
    snapshot,
    versions,
    workspaceAliases: aliases,
  });
  gaps.push(...map.gaps);
  const entries = new Map(map.entries.map((e) => [e.file, e])),
    components = new Map(),
    wrappers = new Map(),
    sites = [];
  for (const unit of units.values()) {
    const { file } = unit,
      entry = entries.get(file);
    for (const [name, line] of unit.defs)
      components.set(key(file, name), {
        id: key(file, name),
        file,
        name,
        line,
        calls: 0,
      });
    if (!entry) throw Error("Source inventory changed");
    const calls = new Map(
      [...entry.calls, ...entry.localCalls].map((c) => [c.offset, c]),
    );
    for (const el of unit.elements) {
      const c = calls.get(el.offset);
      if (c?.component) {
        el.target = key(c.implementation ?? c.target, c.component);
        el.via = c.via ?? [];
      } else if (unit.defs.has(el.tag)) el.target = key(file, el.tag);
      else if (/^[A-Z]/.test(el.tag))
        gaps.push({
          file,
          line: el.line,
          reason: "unresolved-jsx",
          tag: el.tag,
        });
      if (
        el.forward &&
        el.owner &&
        el.target &&
        unit.elements.filter((e) => e.owner === el.owner).length === 1
      )
        wrappers.set(key(file, el.owner), {
          target: el.target,
          via: el.via ?? [],
        });
    }
  }
  const pages = new Map();
  for (const entry of entries.values())
    if (entry.pageCandidate) {
      const seen = new Set([entry.file]);
      for (const file of seen) {
        if (!pages.has(file)) pages.set(file, []);
        pages.get(file).push(entry.file);
        for (const dep of entries.get(file)?.imports ?? [])
          seen.add(dep.target);
      }
    }
  for (const unit of units.values())
    for (const el of unit.elements) {
      if (el.forward && wrappers.has(key(el.file, el.owner))) continue;
      const chain = [];
      while (wrappers.has(el.target)) {
        if (chain.includes(el.target)) {
          gaps.push({ file: el.file, line: el.line, reason: "wrapper-cycle" });
          el.target = undefined;
          break;
        }
        const wrapper = wrappers.get(el.target);
        chain.push(el.target);
        el.via = [...(el.via ?? []), ...wrapper.via];
        el.target = wrapper.target;
      }
      const component = components.get(el.target);
      if (component) {
        component.calls++;
        (component.consumers ??= []).push({
          file: el.file,
          line: el.line,
          tag: el.tag,
          via: el.via,
          chain,
          pages: pages.get(el.file) ?? [],
        });
      }
      if (el.target && !component)
        gaps.push({
          file: el.file,
          line: el.line,
          reason: "missing-definition",
          tag: el.tag,
        });
      if (!el.target && el.tag !== "button" && !/^[A-Z]/.test(el.tag)) continue;
      sites.push({ ...el, chain, pages: pages.get(el.file) ?? [] });
    }
  const list = [...components.values()].map((c) => ({
    ...c,
    forwards: wrappers.get(c.id)?.target,
  }));
  const exclusions = extra.filter(
    (f) => /\.(vue|svelte|astro|html?|mdx)$/i.test(f) && safeDesignFile(f),
  );
  for (const file of exclusions)
    gaps.push({ file, reason: "unsupported-template" });
  return {
    scope,
    version: sha(JSON.stringify([[...versions], contract]), 32),
    files: snapshot.size,
    units,
    css,
    components: list,
    sites,
    contract,
    conflicts,
    gaps,
    entries,
    aliases,
  };
}
