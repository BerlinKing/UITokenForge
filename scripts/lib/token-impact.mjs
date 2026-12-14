import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { designSystem } from "./design.mjs";
import { productMap, scopePath } from "./product-map.mjs";
import { checklist, digest } from "./coverage.mjs";
import { tokenIndex } from "./token-index.mjs";

const location = (r) => r.file + ":" + r.line;
const valid = (n) => typeof n === "string" && /^--[\w-]{1,180}$/.test(n);
function push(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}
function comparison(source, target, spec, paths, blocked) {
  const differences = [],
    missing = [];
  for (const mode of ["light", "dark"]) {
    const a = source?.[mode]?.value,
      b = target?.[mode]?.value;
    if (!a || !b) missing.push(mode);
    else if (a !== b) differences.push(mode);
  }
  for (const field of ["property", "role", "state"]) {
    const a = source?.rule?.[field],
      b = target?.rule?.[field];
    if (!a || !b || a === "any" || b === "any") missing.push(field);
    else if (a !== b) differences.push(field);
  }
  if (source?.rule?.locked || target?.rule?.locked) differences.push("locked");
  if (spec.status !== "confirmed") missing.push("confirmed-spec");
  if (!paths.length || blocked || source?.problems.length || target?.problems.length)
    missing.push("coverage");
  const props = {
    color: "text",
    "background-color": "background",
    background: "background",
    "border-color": "stroke",
    fill: "icon",
  };
  for (const p of paths) {
    const role = props[p.property];
    if (
      !role ||
      p.states[0] !== source?.rule?.state ||
      role !== source?.rule?.property ||
      ![p.control.tag, p.module].some((s) => s.toLowerCase() === source?.rule?.role?.toLowerCase?.())
    )
      missing.push("context");
  }
  return {
    decision: differences.length ? "retain" : missing.length ? "defer" : "preview",
    differences,
    missing: [...new Set(missing)],
    authorized: false,
  };
}
function callGraph(map, index) {
  const parents = new Map(),
    pages = new Map(),
    routes = new Map();
  for (const e of map.entries) {
    if (e.pageCandidate) push(pages, e.implementation?.file ?? e.file, e);
    for (const r of e.routes)
      if (r.target) push(routes, r.target, { path: r.path, file: e.file, line: r.line });
    for (const c of [...e.calls, ...e.localCalls]) {
      const instance = index.at(e.file, c.offset);
      if (instance) push(parents, c.implementation ?? c.target, { instance, component: c.component });
    }
  }
  return { parents, pages, routes };
}
function variantMatches(style, instance) {
  if (!style.axis || !instance) return true;
  if (style.axis === "compound")
    return style.variant.split(" & ").every((pair) => {
      const [key, value] = pair.split("=");
      return instance.props[key] == null || instance.props[key] === value;
    });
  const value = instance.props[style.axis];
  return value === undefined ? instance.spread || style.isDefault : value === null || style.variant === value;
}
function describe(el) {
  const { file, line, offset, tag, label, event, states } = el;
  return { file, line, offset, tag, label, event, states, domId: el.id };
}
function appliesInMode(style, mode) {
  const scheme = style.conditions?.join(" ").match(/prefers-color-scheme\s*:\s*(dark|light)/)?.[1];
  if (scheme && scheme !== mode) return false;
  if (style.state?.split(":").includes("dark") && mode !== "dark") return false;
  return (style.selector ?? "").split(",").some((part) => {
    const prefix = part.trim().match(/^(?:\.(dark|light)|\[data-theme=["']?(dark|light)["']?\])\s+/);
    return !prefix || (prefix[1] ?? prefix[2]) === mode;
  });
}
function styleProperty(s) {
  if (s.kind !== "utility") return s.property;
  return (
    { text: "color", bg: "background-color", border: "border-color", fill: "fill", stroke: "stroke" }[
      s.property
    ] ?? s.property
  );
}
export async function tokenImpact(repository, token, options = {}) {
  if (!valid(token) || (options.to != null && (!valid(options.to) || token === options.to)))
    throw Error("Invalid variable");
  const index = tokenIndex(),
    scope = scopePath(options.scope ?? ".");
  const design = await designSystem(repository, {
    scope,
    spec: options.spec,
    tokenIndex: index,
    signal: options.signal,
  });
  const root = path.resolve(repository, scope);
  options.signal?.throwIfAborted();
  const map = await productMap(root, { snapshot: index.sources });
  const graph = callGraph(map, index);
  const gaps = [
    ...new Map(
      [...design.gaps, ...map.gaps, ...index.gaps].map((g) => [
        JSON.stringify([g.file, g.line, g.reason, g.name]),
        g,
      ]),
    ).values(),
  ];
  const exclusions = [];
  if (scope !== "." || options.partialScope) exclusions.push("outside-scope");
  if (index.excluded) exclusions.push("sensitive-or-hidden");
  const byName = new Map(design.tokens.map((t) => [t.name, t]));
  const defs = [...design.tokens.flatMap((t) => t.declarations), ...design.locals];
  const reverse = new Map();
  for (const d of defs) for (const ref of d.refs) push(reverse, ref, d);
  const names = new Set([token]),
    aliases = [];
  for (const name of names)
    for (const d of reverse.get(name) ?? []) {
      aliases.push({ from: name, to: d.property, file: d.file, line: d.line, mode: d.mode });
      names.add(d.property);
    }
  const definitions = defs.filter((d) => names.has(d.property));
  const adapters = index.adapters.filter((a) => names.has(a.name));
  const references = [],
    paths = [],
    unowned = [],
    matched = new Set();
  const mark = (r, name) => matched.add(JSON.stringify([r.file, r.line, name]));
  for (const a of adapters) mark(a, a.name);
  for (const d of definitions) for (const n of d.refs) mark(d, n);
  const required = Object.values(checklist).flat();
  const pathIDs = new Set();
  let work = 0,
    limited = false;
  function walk(style, ref, element, at, chain, seen) {
    if (chain.length > 16) {
      gaps.push({ file: at.file, line: at.line, reason: "depth-limit" });
      return;
    }
    if (++work > 50000 || paths.length >= 5000) {
      limited = true;
      return;
    }
    const key = JSON.stringify([at.file, at.owner]);
    if (seen.has(key)) {
      gaps.push({ file: at.file, line: at.line, reason: "component-cycle" });
      return;
    }
    const next = new Set(seen).add(key);
    for (const page of graph.pages.get(at.file) ?? []) {
      if (page.component && page.component !== at.owner) continue;
      const calls = chain.slice().reverse().map(describe);
      const feature =
        [element, ...calls.slice().reverse()].find((e) => e.label)?.label ??
        element.event ??
        calls.at(-1)?.event ??
        element.tag;
      const states = [
        ...new Set([style.state ?? "default", ...element.states, ...calls.flatMap((c) => c.states)]),
      ];
      const module = calls.at(-1)?.tag ?? at.owner ?? path.posix.dirname(at.file);
      const item = {
        page: page.file,
        module,
        feature,
        states,
        calls,
        control: describe(element),
        ref: ref.id,
        property: styleProperty(style),
        variant: style.variant,
        axis: style.axis,
        routes: graph.routes.get(page.file) ?? [],
      };
      const id = digest(item).slice(0, 16);
      if (!pathIDs.has(id)) {
        pathIDs.add(id);
        const yellow = required.filter(
          (state) =>
            states.some((s) => s.split(":").includes(state)) ||
            (["light", "dark"].includes(state) && ref.modes.includes(state)),
        );
        paths.push({
          id,
          ...item,
          status: "yellow",
          coverage: { yellow, red: required.filter((state) => !yellow.includes(state)) },
        });
      }
    }
    for (const parent of graph.parents.get(at.file) ?? []) {
      if (limited) break;
      if (parent.component && parent.component !== at.owner) continue;
      if (!chain.length && !variantMatches(style, parent.instance)) continue;
      walk(style, ref, element, parent.instance, [...chain, parent.instance], next);
    }
  }
  for (const s of design.styles) {
    options.signal?.throwIfAborted();
    const links = [
      ...s.refs.map((name) => ({ name })),
      ...index.utilityRef(s).map((adapter) => ({ name: adapter.name, adapter })),
    ];
    for (const { name, adapter } of links) {
      if (!names.has(name)) continue;
      mark(s, name);
      const binding = byName.get(name);
      const modes = ["light", "dark"].filter(
        (mode) =>
          appliesInMode(s, mode) &&
          (name === token || binding?.[mode].chain?.some((d) => d.property === token)),
      );
      const ref = {
        id: digest([s, name, adapter, references.length]).slice(0, 16),
        file: s.file,
        line: s.line,
        offset: s.offset,
        name,
        adapter,
        property: styleProperty(s),
        value: s.value,
        selector: s.selector,
        inline: s.inline,
        conditions: s.conditions,
        state: s.state,
        modes,
      };
      references.push(ref);
      const before = paths.length;
      for (const el of modes.length ? index.targets(s) : []) {
        if (limited) break;
        walk(s, ref, el, el, [], new Set());
      }
      if (before === paths.length)
        unowned.push({ ...ref, reason: limited ? "not-scanned" : "unassigned-reference" });
    }
  }
  for (const r of index.strings)
    if (names.has(r.name) && !matched.has(JSON.stringify([r.file, r.line, r.name])))
      unowned.push({
        ...r,
        reason: r.kind === "external" ? "unresolved-text-reference" : "unresolved-script-reference",
      });
  if (limited) gaps.push({ reason: "path-limit" });
  const bindings = [...names].map((name) => {
    const t = byName.get(name);
    return {
      name,
      light: t?.light.value,
      dark: t?.dark.value,
      rule: t?.rule,
      revision: t?.revision,
      problems: t?.problems ?? ["no-global-binding"],
    };
  });
  for (const b of bindings) for (const reason of b.problems) gaps.push({ name: b.name, reason });
  const count = paths.length,
    hasEvidence = references.length || unowned.length || aliases.length || adapters.length;
  const counts = {
    definitions: definitions.length,
    aliases: aliases.length,
    adapters: adapters.length,
    references: references.length,
    usages: count,
    pages: new Set(paths.map((p) => p.page)).size,
    unowned: unowned.length,
    gaps: gaps.length,
    exclusions: exclusions.length,
  };
  const decision = hasEvidence ? "retain" : "defer";
  const revision = digest([token, design.source, design.spec.hash, paths, aliases, adapters]);
  const report = {
    schema: "governui.token/1",
    scope,
    token,
    revision,
    spec: design.spec,
    counts,
    decision,
    authorized: false,
    bindings,
    definitions,
    aliases,
    adapters,
    references,
    paths,
    unowned,
    exclusions,
    gaps,
    coverage: {
      checklist,
      verified: 0,
      complete: false,
      expectedPerPath: required.length,
      yellow: paths.reduce((n, p) => n + p.coverage.yellow.length, 0),
      red: paths.reduce((n, p) => n + p.coverage.red.length, 0),
    },
  };
  if (options.to)
    report.comparison = {
      bindings: Object.fromEntries(
        ["light", "dark"].map((mode) => [mode, byName.get(options.to)?.[mode]?.value ?? null]),
      ),
      target: options.to,
      ...comparison(
        byName.get(token),
        byName.get(options.to),
        design.spec,
        paths,
        unowned.length || gaps.length || exclusions.length || aliases.length || adapters.length,
      ),
    };
  return report;
}

export function formatImpact(r) {
  const c = r.counts;
  const lines = [
    r.token +
      (r.decision === "retain"
        ? " 仍有引用线索，建议保留，不能直接删除。"
        : " 未找到静态引用，暂缓删除，仍需核查公共契约与实景。"),
    "找到 " +
      c.definitions +
      " 处定义、" +
      c.references +
      " 处样式引用、" +
      c.usages +
      " 条静态引用路径，涉及 " +
      c.pages +
      " 个页面。" +
      c.unowned +
      " 处未归属，" +
      c.gaps +
      " 处缺口。",
    "每条路径需核对七类 " + r.coverage.expectedPerPath + " 项状态。静态候选，实测范围以单独回执为准。",
  ];
  lines.push(
    "路径状态 · 静态候选 " + r.coverage.yellow + " · 待定位 " + r.coverage.red + " · 未完成实景全覆盖",
  );
  if (r.exclusions.length) lines.push("排除范围 " + r.exclusions.join("、") + "，不能判断全项目影响。");
  const add = (rows, fn, n = 10) => {
    for (const row of rows.slice(0, n)) lines.push(fn(row));
    if (rows.length > n) lines.push("另有 " + (rows.length - n) + " 项，完整结果见 --json。");
  };
  add(r.bindings, (b) => b.name + " · 浅 " + (b.light ?? "待查") + " · 深 " + (b.dark ?? "待查"));
  add(r.definitions, (d) => "定义 " + d.property + " · " + d.mode + " · " + location(d));
  add(r.aliases, (a) => a.from + " → " + a.to + " · " + a.mode + " · " + location(a));
  add(r.adapters, (a) => "适配器 " + a.utility + " → " + a.name + " · " + location(a));
  const refs = new Map(r.references.map((ref) => [ref.id, ref]));
  add(
    r.paths,
    (p) => {
      const ref = refs.get(p.ref);
      return (
        "• " +
        p.id +
        " · " +
        p.page +
        " → " +
        p.module +
        " → " +
        p.feature +
        " · " +
        p.states.join("、") +
        (p.variant ? " · " + p.variant : "") +
        "\n  " +
        [
          ...p.calls.map((c) => location(c) + " → " + c.tag),
          location(p.control),
          location(ref) + " " + ref.property + " " + ref.name,
        ].join(" → ")
      );
    },
    40,
  );
  add(r.unowned, (u) => "未归属 " + u.name + " · " + location(u));
  add(
    r.gaps,
    (g) => "待核查 " + (g.file ?? g.name ?? "范围") + (g.line ? ":" + g.line : "") + " · " + g.reason,
    5,
  );
  if (r.comparison) {
    const v = r.comparison;
    lines.push(
      "对比 " +
        v.target +
        " · 浅 " +
        (v.bindings.light ?? "待查") +
        " · 深 " +
        (v.bindings.dark ?? "待查") +
        " · " +
        { retain: "保留差异", defer: "暂缓迁移", preview: "可进一步预览" }[v.decision] +
        " · 差异 " +
        (v.differences.join("、") || "未发现") +
        " · 待核对 " +
        (v.missing.join("、") || "无") +
        "。未授权写入。",
    );
  }
  return stripVTControlCharacters(lines.join("\n"));
}
