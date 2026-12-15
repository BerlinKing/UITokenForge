import path from "node:path";
import { realpath, lstat } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { inventoryFiles } from "./sweep/init.mjs";
import { validateSpec } from "./sweep/schema.mjs";
import { inventory, review, digest } from "./coverage.mjs";
import { readSource, scopePath } from "./product-map.mjs";
import { tokenCategory } from "./library.mjs";
import { designFacts } from "./design-facts.mjs";

const labels = {
  color: "颜色",
  typography: "字体与字号",
  spacing: "间距与尺寸",
  radius: "圆角",
  shadow: "阴影",
  stroke: "描边",
  layer: "层级",
  motion: "动效",
  blur: "模糊",
  opacity: "透明度",
  icons: "图标",
  other: "其他",
};
export const safeDesignFile = (file) =>
  !file
    .split("/")
    .some(
      (p) =>
        p.startsWith(".") ||
        /(?:^|[-_.])(?:secrets?|credentials?|passwords?|private[-_]?key|env|auth[-_]?tokens?)(?:[-_.]|$)/i.test(
          p,
        ),
    );
const location = (r) => r.file + ":" + r.line;
async function policy(root, input) {
  const file = scopePath(input ?? "spec.json");
  if (!safeDesignFile(file) || !file.endsWith(".json")) throw Error("Invalid policy path");
  if (!input && !(await lstat(path.join(root, file)).catch(() => null))) return { status: "none", rules: {} };
  try {
    if ((await lstat(path.join(root, file))).nlink !== 1) throw Error();
    const raw = JSON.parse(await readSource(root, file));
    const batch = raw.schema === "governui.batch/1";
    const spec = batch ? raw.spec : raw;
    if (!validateSpec(spec).valid) throw Error("Invalid spec");
    let status = "draft";
    if (batch && input) {
      const inv = await inventory(root);
      // A batch copied into the scope after draft generation cannot be
      // included in the digest it carries. Exclude only this exact input.
      if (inv.sources.delete(file)) inv.source = digest([...inv.sources].map(([k, v]) => [k, digest(v)]));
      const check = review(inv, raw);
      status = check.errors.length ? "stale" : "confirmed";
    }
    return {
      file,
      status,
      version: spec.version,
      hash: digest(spec),
      origin: batch ? raw.origin : undefined,
      rules: spec.canonicalTokens ?? {},
    };
  } catch {
    return { file, status: "invalid", rules: {} };
  }
}

// Without a DOM there is no reliable cascade winner. Preserve competing
// declarations and resolve only unambiguous global theme candidates.
export function bind(defs, name, mode, seen = new Set(), budget = { left: 64 }) {
  if (seen.has(name) || seen.size >= 16 || --budget.left < 0) return { reason: "cycle-or-limit" };
  const rows = defs.get(name);
  if (!rows) return { reason: "missing-binding" };
  const candidates = rows.get(mode) ?? rows.get("base");
  if (!candidates) return { reason: "missing-" + mode };
  if (new Set(candidates.map((c) => c.value)).size > 1) return { reason: "conflicting-" + mode };
  const source = candidates[0],
    chain = [source],
    next = new Set(seen).add(name);
  let value = source.value;
  for (const ref of source.refs) {
    const result = bind(defs, ref, mode, next, budget);
    if (result.reason) return { reason: result.reason, via: ref };
    chain.push(...result.chain);
    value = value.replaceAll(new RegExp("var\\(\\s*" + ref + "\\s*\\)", "g"), () => result.value);
    if (value.length > 2048) return { reason: "value-limit" };
  }
  if (/var\s*\(/.test(value)) return { reason: "complex-binding" };
  return { value, chain, explicit: chain.some((c) => c.mode === mode) };
}
function categoryFor(name, value) {
  const kind = /radius|rounded/.test(name)
    ? "radius"
    : /stroke-(width|style)/.test(name)
      ? "stroke"
      : /blur/.test(name)
        ? "depth"
        : undefined;
  return tokenCategory({ normalizedName: name, resolvedValue: value, properties: [], kind });
}
// Compare declarations within one CVA axis and component only. Base classes,
// compound conditions and state precedence still require browser checks.
function variantMatrix(styles) {
  const groups = new Map();
  for (const s of styles) {
    if (!s.axis || !s.variant) continue;
    const key = JSON.stringify([s.file, s.component, s.axis]);
    if (!groups.has(key))
      groups.set(key, { file: s.file, component: s.component, axis: s.axis, variants: new Map() });
    const group = groups.get(key);
    if (!group.variants.has(s.variant))
      group.variants.set(s.variant, { name: s.variant, isDefault: s.isDefault, states: new Map() });
    const states = group.variants.get(s.variant).states;
    if (!states.has(s.state)) states.set(s.state, []);
    states.get(s.state).push({ value: s.value, line: s.line, via: s.via });
  }
  return [...groups.values()].map((g) => ({
    ...g,
    variants: [...g.variants.values()].map((v) => ({ ...v, states: Object.fromEntries(v.states) })),
  }));
}
export async function designSystem(repo, options = {}) {
  const base = await realpath(repo),
    scope = scopePath(options.scope ?? "."),
    root = path.join(base, scope);
  if ((await realpath(root)) !== root || !(await lstat(root)).isDirectory()) throw Error("Invalid scope");
  const { rules, ...spec } = await policy(root, options.spec);
  const extraFiles = [];
  const { cssFiles, codeFiles } = await inventoryFiles(root, options.tokenIndex ? extraFiles : undefined);
  const facts = [],
    gaps = [],
    defs = new Map(),
    modules = new Map(),
    sources = [];
  let bytes = 0;
  for (const file of [...cssFiles.sort(), ...codeFiles.sort(), ...extraFiles.sort()]) {
    options.signal?.throwIfAborted();
    if (!safeDesignFile(file)) {
      options.tokenIndex?.exclude();
      continue;
    }
    if (bytes >= 64 * 1024 * 1024 || facts.length >= 80000 || sources.length >= 12000) {
      gaps.push({ file, reason: "inventory-limit" });
      break;
    }
    try {
      if ((await lstat(path.join(root, file))).nlink !== 1) throw Error();
      const text = await readSource(root, file);
      bytes += Buffer.byteLength(text);
      if (options.tokenIndex && !/\.(?:css|[cm]?[jt]sx?)$/i.test(file)) {
        options.tokenIndex.scanText(file, text);
        sources.push([file, digest(text)]);
        if (/\.(?:scss|sass|less)$/.test(file)) gaps.push({ file, reason: "preprocessor" });
        continue;
      }
      const parsed = designFacts(file, text, options.tokenIndex);
      const hash = digest(text);
      options.tokenIndex?.sources.set(file, hash);
      sources.push([file, hash]);
      facts.push(...parsed.facts);
      gaps.push(...parsed.gaps);
    } catch {
      gaps.push({ file, reason: "unreadable-or-parse" });
    }
  }
  const styles = [],
    locals = [];
  for (const row of facts) {
    const dir = path.posix.dirname(row.file);
    if (!modules.has(dir)) modules.set(dir, { dir, definitions: 0, styles: 0, literals: 0, utilities: 0 });
    const mod = modules.get(dir);
    if (row.kind === "definition") {
      mod.definitions++;
      if (row.mode === "local") {
        locals.push(row);
        continue;
      }
      if (!defs.has(row.property)) defs.set(row.property, new Map());
      const modes = defs.get(row.property);
      if (!modes.has(row.mode)) modes.set(row.mode, []);
      modes.get(row.mode).push(row);
    } else {
      styles.push(row);
      mod.styles++;
      if (row.kind === "utility") mod.utilities++;
      else if (!row.refs.length) mod.literals++;
    }
  }
  const localNames = new Set(locals.map((s) => s.property));
  for (const style of styles)
    for (const ref of style.refs) {
      const fallback = [...style.value.matchAll(/var\(\s*(--[\w-]+)\s*,\s*([^()]+)\)/g)].find(
        (m) => m[1] === ref,
      );
      if (fallback) (style.fallbacks ??= []).push({ name: ref, value: fallback[2].trim() });
      if (!defs.has(ref) && !fallback)
        gaps.push({
          file: style.file,
          line: style.line,
          reason: localNames.has(ref) ? "local-scope-required" : "missing-reference",
          name: ref,
        });
    }
  const tokens = [],
    groups = new Map(),
    issues = [];
  for (const name of new Set([...defs.keys(), ...Object.keys(rules)])) {
    const light = bind(defs, name, "light"),
      dark = bind(defs, name, "dark");
    const declarations = [...(defs.get(name)?.values() ?? [])].flat();
    const rule = rules[name],
      category = categoryFor(name, light.value ?? dark.value ?? declarations[0]?.value ?? "");
    const problems = [...new Set([light.reason, dark.reason].filter(Boolean))];
    if (rule?.requireDark && !dark.explicit) problems.push("dark-required");
    if (rule?.bindings)
      for (const [mode, binding] of Object.entries({ light, dark }))
        if (typeof rule.bindings[mode] === "string" && binding.value !== rule.bindings[mode])
          problems.push("mismatch-" + mode);
    if (problems.length) issues.push({ name, problems });
    const revision = digest(
      JSON.stringify([name, rule, light, dark, declarations], (key, value) =>
        key === "line" ? undefined : value,
      ),
    );
    tokens.push({ name, category, light, dark, declarations, rule, revision, problems });
    if (category === "color" && light.value && dark.value) {
      const key = light.value.toLowerCase();
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ name, dark: dark.value });
    }
  }
  const independent = [...groups].flatMap(([light, items]) =>
    new Set(items.map((i) => i.dark.toLowerCase())).size > 1 ? [{ light, items }] : [],
  );
  const issueNames = new Set(issues.map((i) => i.name));
  const statesByModule = new Map();
  for (const row of facts) {
    const mod = modules.get(path.posix.dirname(row.file));
    if (!statesByModule.has(mod)) statesByModule.set(mod, new Set());
    const names = statesByModule.get(mod);
    if (row.kind === "definition") names.add(row.property);
    for (const ref of row.refs) names.add(ref);
  }
  for (const [mod, names] of statesByModule) {
    mod.covered = [...names].filter((name) => Object.hasOwn(rules, name)).length;
    mod.unmapped = names.size - mod.covered;
    mod.state = [...names].some((n) => issueNames.has(n))
      ? "conflict"
      : mod.covered && spec.status === "confirmed"
        ? mod.unmapped || mod.literals
          ? "partial"
          : "confirmed"
        : mod.covered
          ? "unverified"
          : "observed";
  }
  const categories = Object.entries(labels)
    .map(([id, label]) => ({
      id,
      label,
      tokens: tokens.filter((t) => t.category === id).length,
      styles: styles.filter((t) => t.category === id).length,
    }))
    .filter((c) => c.tokens || c.styles);
  const counts = {
    files: sources.length,
    tokens: tokens.length,
    styles: styles.length,
    literals: styles.filter((s) => s.kind === "style" && !s.refs.length).length,
    local: locals.length,
    variants: new Set(
      styles.filter((s) => s.variant).map((s) => JSON.stringify([s.file, s.component, s.axis, s.variant])),
    ).size,
    issues: issues.length,
    independent: independent.length,
    gaps: gaps.length,
  };
  return {
    schema: "governui.design/1",
    scope,
    source: digest(sources),
    spec,
    counts,
    categories,
    modules: [...modules.values()],
    components: variantMatrix(styles),
    tokens,
    styles,
    locals,
    independent,
    issues,
    gaps,
  };
}

const states = {
  none: "未发现规范",
  draft: "规范草案，未核验确认记录",
  stale: "批次记录失效或冲突",
  confirmed: "已核验批次规范记录",
  invalid: "规范文件无效或不可读",
};
export function filterDesign(r, filter = "") {
  const q = filter.trim().toLowerCase(),
    matches = (...items) => items.some((x) => typeof x === "string" && x.toLowerCase().includes(q));
  const styles = r.styles.filter((s) =>
    matches(
      s.file,
      s.component,
      s.axis,
      s.variant,
      s.state,
      s.property,
      s.value,
      s.selector,
      s.category,
      labels[s.category],
    ),
  );
  const associated = new Set(styles.flatMap((s) => s.refs));
  const tokens = r.tokens.filter(
    (t) =>
      matches(
        t.name,
        t.category,
        labels[t.category],
        t.light.value,
        t.dark.value,
        t.rule?.role,
        t.rule?.description,
        ...t.declarations.map((d) => d.file),
      ) || associated.has(t.name),
  );
  const names = new Set(tokens.map((t) => t.name));
  return {
    ...r,
    filter: q,
    components: variantMatrix(styles),
    tokens,
    styles,
    issues: r.issues.filter((i) => names.has(i.name)),
    independent: r.independent.filter((g) => matches(g.light) || g.items.some((i) => names.has(i.name))),
    locals: r.locals.filter((s) => matches(s.file, s.property, s.selector, s.value)),
    gaps: r.gaps.filter((s) => matches(s.file, s.name, s.reason)),
  };
}
export function formatDesign(report, filter = "") {
  const r = filterDesign(report, filter),
    { filter: q, tokens, styles } = r;
  const c = r.counts;
  const lines = [
    "设计系统 · " +
      r.scope +
      " · " +
      states[r.spec.status] +
      (r.spec.file ? " · " + r.spec.file : "") +
      (r.spec.version ? " v" + r.spec.version : ""),
    c.files +
      " 个文件，" +
      c.tokens +
      " 个全局或规范 Token，" +
      c.local +
      " 处局部定义，" +
      c.styles +
      " 条样式线索，含 " +
      c.literals +
      " 处直接声明，" +
      c.variants +
      " 个变体候选。",
    r.categories.map((x) => x.label + " " + x.tokens + "/" + x.styles).join(" · ") + "（Token/样式）",
    c.issues + " 个绑定问题，" + c.gaps + " 处扫描缺口。静态候选，未判断层叠胜者或验证实景。",
  ];
  if (q) lines.push("筛选 " + q + " · 上方汇总为调查范围总数");
  const maturity = {
    conflict: "绑定冲突或缺失",
    partial: "规范部分覆盖",
    confirmed: "已核验规则覆盖所见变量",
    unverified: "规则待核验",
    observed: "仅观察到惯例",
  };
  if (!q)
    lines.push(
      ...r.modules
        .slice(0, 6)
        .map(
          (m) => m.dir + " · " + maturity[m.state] + " · 规范列出 " + m.covered + "，未列出 " + m.unmapped,
        ),
    );
  function list(title, items, format, limit = q ? 30 : 6) {
    if (!items.length) return;
    lines.push(title + " · " + items.length, ...items.slice(0, limit).map(format));
    if (items.length > limit) lines.push("另有 " + (items.length - limit) + " 项，可缩小筛选或查看 --json。");
  }
  list(
    "组件变体与状态差异",
    r.components.flatMap((g) => g.variants.map((v) => ({ g, v }))),
    ({ g, v }) =>
      g.component +
      " · " +
      g.axis +
      "=" +
      v.name +
      (v.isDefault ? "（默认）" : "") +
      " · " +
      g.file +
      "\n" +
      Object.entries(v.states)
        .slice(0, 8)
        .map(
          ([state, entries]) =>
            "  " +
            state +
            " · " +
            entries
              .slice(0, 6)
              .map((e) => e.value + " L" + e.line)
              .join("、") +
            (entries.length > 6 ? " …" : ""),
        )
        .join("\n"),
    q ? 8 : 3,
  );
  const display = (b) =>
    b.value ? b.value + " [" + b.chain.map(location).join(" → ") + "]" : "待查 " + b.reason;
  list(
    "浅色一致、深色分离，保留独立语义",
    r.independent,
    (g) => g.light + " · " + g.items.map((i) => i.name + " 深色 " + i.dark).join(" / "),
  );
  list(
    "需复核",
    tokens.filter((t) => t.problems.length),
    (t) => t.name + " · " + t.problems.join("、") + " · " + t.declarations.map(location).join("、"),
  );
  list(
    "主题绑定",
    tokens,
    (t) =>
      t.name +
      " · 浅 " +
      display(t.light) +
      " · 深 " +
      display(t.dark) +
      (t.dark.value && !t.dark.explicit ? "（沿用基础声明）" : "") +
      (t.rule
        ? " · " +
          [
            typeof t.rule === "string" ? t.rule : (t.rule.role ?? t.rule.property),
            t.rule.description,
            t.rule.locked ? "锁定" : "",
          ]
            .filter(Boolean)
            .join(" ")
        : ""),
  );
  list("组件与状态", styles, (s) =>
    [
      s.component ?? s.selector,
      s.axis,
      s.variant,
      s.isDefault ? "默认变体" : "",
      s.state,
      s.property,
      s.value,
      s.fallbacks?.map((f) => "回退 " + f.value).join("、"),
      location(s),
    ]
      .filter(Boolean)
      .join(" · "),
  );
  list("局部或条件定义", r.locals, (s) =>
    [s.selector ?? s.component, s.property, s.value, location(s)].join(" · "),
  );
  list("扫描缺口", r.gaps, (s) => s.reason + " · " + s.file + (s.line ? ":" + s.line : ""), 3);
  if (q && !tokens.length && !styles.length && !r.locals.length)
    lines.push("当前范围未定位到匹配的设计属性。");
  return stripVTControlCharacters(lines.join("\n"));
}
