import { classify, categories } from "./component-decisions.mjs";
import postcss from "postcss";
import { registry } from "./component-registry.mjs";
import { stripVTControlCharacters } from "node:util";

export const actions = {
  C01: "核实独立实现的职责与可访问性",
  C02: "确认样式所有者",
  C03: "核实公开规格或删除等价覆盖",
  C04: "对照默认值、尺寸与分支",
  C05: "核实原生控件用途与交互",
  C06: "验证选择器命中和层叠结果",
  C07: "逐状态核对变体差异",
  C08: "评估是否缺少共享规格",
};
const visual = [
  "border-radius",
  "color",
  "background",
  "padding",
  "gap",
  "height",
  "min-height",
  "max-height",
  "font-size",
  "font-weight",
  "font-family",
  "line-height",
  "letter-spacing",
  "border",
  "box-shadow",
  "opacity",
  "transition",
  "outline",
  "transform",
];
const radius = "border-radius";
const families = [
  [/^rounded(?:-|$)/, radius],
  [/^(?:bg|from|to|via)-/, "background"],
  [/^p[trblxyse]?-/, "padding"],
  [/^gap-/, "gap"],
  [/^(?:size|h)-/, "height"],
  [/^max-h-/, "max-height"],
  [/^min-h-/, "min-height"],
  [/^w-/, "width"],
  [/^text-(?:type-|xs$|sm$|base$|lg$|\d*xl$|\[(?:length:|\d+(?:px|rem)))/, "font-size"],
  [/^text-(?!center|left|right|ellipsis|wrap|nowrap|start|end|justify|balance|pretty|clip)/, "color"],
  [/^font-(?:\[family-name|ui|sans|serif|mono)/, "font-family"],
  [/^font-/, "font-weight"],
  [/^leading-/, "line-height"],
  [/^tracking-/, "letter-spacing"],
  [/^border(?:-|$)/, "border"],
  [/^shadow(?:-|$)/, "box-shadow"],
  [/^(?:outline|ring)/, "outline"],
  [/^opacity-/, "opacity"],
  [/^(?:transition|duration|ease|delay)/, "transition"],
  [/^(?:scale|transform|translate|rotate)/, "transform"],
];
export function property(f) {
  let p = f.property;
  if (f.kind === "utility") {
    const u = f.value
      .split(/:(?![^\[]*\])/)
      .pop()
      .replace(/^!|!$/g, "");
    p = u.match(/^\[([\w-]+):/)?.[1] ?? families.find(([re]) => re.test(u))?.[1];
  }
  if (!p) return;
  if (p.endsWith("-radius") && !p.startsWith("--")) return radius;
  if (/^(column|row)-gap$/.test(p)) return "gap";
  return p.replace(/^(background|padding|border|transition)-.+$/, "$1");
}
const location = (x) => ({ file: x.file, line: x.line });
const group = (list, key) => {
  const map = new Map();
  for (const item of list) {
    const k = key(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
};
function markers(el) {
  const tokens = new Set(
    el.facts.filter((f) => f.kind === "utility" && /^[\w-]+$/.test(f.value)).map((f) => "." + f.value),
  );
  for (const a of el.attrs) if (a.startsWith("data-")) tokens.add("[" + a + "]");
  if (el.props.id) tokens.add("#" + el.props.id);
  return tokens;
}
// Index simple subject markers. Do not claim a cascade winner on static evidence.
function selectors(css, gaps) {
  const byMarker = new Map();
  const keys = (s) => [...s.matchAll(/[.#][\w-]+|\[data-[\w-]+\]/g)].map((m) => m[0]);
  for (const f of css) {
    if (!f.selector || !property(f)) continue;
    const pending = postcss.list.comma(f.selector);
    let budget = 64;
    for (const selector of pending) {
      if (--budget < 0) {
        gaps.push({ ...location(f), reason: "selector-limit" });
        break;
      }
      const alternatives = selector.match(/:(?:is|where)\(([^()]*)\)/);
      if (alternatives) {
        for (const alt of postcss.list.comma(alternatives[1]).slice(0, 65))
          pending.push(selector.replace(alternatives[0], () => alt));
        continue;
      }
      const clean = selector
        .replace(/:not\([^()]*\)/g, "")
        .replace(/\[(data-[\w-]+)=[^\]]+\]/g, "[$1]")
        .trim();
      const subject = clean.split(/[\s>+~]+/).at(-1);
      const required = keys(subject),
        prefix = clean.slice(0, clean.length - subject.length);
      const ancestors = keys(prefix).filter((k) => ![".dark", ".light", "[data-theme]"].includes(k));
      const marker = required[0] ?? (/^button\b/.test(subject) ? "button" : null);
      if (
        !marker ||
        /:(?:is|has|where|not)\(|[+~]|::/.test(clean) ||
        (prefix.trim() &&
          !ancestors.length &&
          !/^(?:html|body|:root|\.dark|\.light|\[data-theme\])$/.test(prefix.trim()))
      ) {
        if (/\bbutton\b/.test(selector)) gaps.push({ ...location(f), reason: "complex-selector", selector });
        continue;
      }
      if (!byMarker.has(marker)) byMarker.set(marker, []);
      byMarker.get(marker).push({
        f: { ...f, selector, mode: /\.dark\b|data-theme=['"]?dark/.test(selector) ? "dark" : f.mode },
        required,
        ancestors,
      });
    }
  }
  return (el, native, ownerMarkers) => {
    const own = new Set([...markers(el), ...ownerMarkers]);
    const parents = new Set(el.parents.flatMap((p) => [...markers(p)]));
    const hits = [];
    for (const marker of [...own, ...(native ? ["button"] : [])]) {
      for (const { f, required, ancestors } of byMarker.get(marker) ?? []) {
        if (required.every((k) => own.has(k)) && ancestors.every((k) => parents.has(k))) hits.push(f);
      }
    }
    return hits;
  };
}
function compareVariants(unit, add) {
  const variants = unit.facts.filter((f) => f.axis && f.axis !== "compound");
  for (const rows of group(variants, (f) => f.component + "/" + f.axis).values()) {
    const axis = rows[0].axis,
      options = group(rows, (f) => f.variant);
    const signature = (items) => items.map((f) => f.value);
    for (const [name, items] of options) {
      for (const [other, otherItems] of options) {
        if (!name || !other || other >= name) continue;
        const left = signature(items),
          right = signature(otherItems);
        const onlyLeft = left.filter((v) => !right.includes(v)),
          onlyRight = right.filter((v) => !left.includes(v));
        if (
          JSON.stringify(left) !== JSON.stringify(right) &&
          !name.endsWith(other[0].toUpperCase() + other.slice(1)) &&
          !other.endsWith(name[0].toUpperCase() + name.slice(1))
        )
          continue;
        add("C07", items[0], { axis, name, other, onlyLeft, onlyRight, otherLine: otherItems[0].line });
      }
    }
    for (const map of unit.maps) {
      const overlap = map.items.filter((i) => options.has(i.name));
      if (overlap.length >= 2)
        add(
          "C04",
          { file: unit.file, line: map.line },
          {
            axis,
            branch: map.name,
            overlap,
            defaults: [...options].filter(([, fs]) => fs.some((f) => f.isDefault)).map(([n]) => n),
          },
        );
    }
  }
}
const identity = (e) => e.file + ":" + e.offset;
export async function componentReport(root, options = {}) {
  const r = await registry(root, options),
    contract = r.contract;
  const name = options.name ?? contract?.name ?? "Button";
  if (!/^[A-Z][\w$]*$/.test(name) || (contract && contract.name !== name)) throw Error("Invalid component");
  const candidates = r.components.filter((c) => c.name === name && !c.forwards);
  const owner = options.owner ?? contract?.source ?? (candidates.length === 1 ? candidates[0].file : null);
  const selected = candidates.find((c) => c.file === owner);
  if ((owner && !selected) || (contract && owner !== contract.source))
    throw Error("Unknown component source");
  const unit = r.units.get(owner),
    gaps = r.gaps;
  const issues = new Map(),
    sites = [],
    native = [],
    repeated = new Map();
  function add(rule, source, detail = {}, site) {
    const id = JSON.stringify([
      source.file,
      source.start ?? source.offset ?? source.line,
      { ...detail, viaLine: undefined, condition: undefined, branch: undefined },
    ]);
    if (!issues.has(id)) issues.set(id, { ...location(source), ...detail, rules: [], sites: [] });
    const issue = issues.get(id);
    if (!issue.rules.includes(rule)) issue.rules.push(rule);
    if (site && !issue.sites.includes(site)) issue.sites.push(site);
    return issue;
  }
  if (contract)
    for (const part of contract.parts) if (part !== "root") gaps.push({ reason: "unresolved-part", part });
  if (!selected) gaps.push({ reason: candidates.length ? "ambiguous-owner" : "missing-owner" });
  for (const c of candidates) if (c !== selected) add("C01", c, { target: c.id });
  const owned = new Set(
    contract ? contract.claims.filter((c) => c.part === "root").flatMap((c) => c.owned) : visual,
  );
  const roots =
    unit?.elements.filter((e) => e.owner === name && !e.ancestors.length && /^[a-z]/.test(e.tag)) ?? [];
  const rootElement = roots[0];
  const ownerMarkers = rootElement ? [...markers(rootElement)] : [];
  const standards =
    unit?.facts.filter(
      (f) => f.axis || f.variant === "base" || (rootElement && f.element === rootElement.offset),
    ) ?? [];
  const sourceStyles = new Set(contract?.styles ?? []);
  for (const file of sourceStyles)
    if (!r.entries.has(file)) gaps.push({ file, reason: "missing-owned-style" });
  const ownCss = selectors(
    r.css.filter((f) => sourceStyles.has(f.file)),
    gaps,
  );
  if (rootElement) standards.push(...ownCss(rootElement, rootElement.tag === "button", ownerMarkers));
  const vars = new Map();
  for (const f of standards) for (const ref of f.refs) if (property(f)) vars.set(ref, property(f));
  if (unit) compareVariants(unit, add);
  for (const conflict of r.conflicts) add("C02", selected, { conflict });
  if (contract)
    for (const [axis, values] of Object.entries(contract.axes)) {
      const observed = new Set(standards.filter((f) => f.axis === axis).map((f) => f.variant));
      for (const value of new Set([...observed, ...values]))
        if (!observed.has(value) || !values.includes(value))
          gaps.push({ file: owner, reason: "contract-axis-conflict", axis, value });
    }
  const css = selectors(r.css, gaps),
    isButton = name === "Button" && rootElement?.tag === "button";
  const defaults = Object.fromEntries(standards.filter((f) => f.isDefault).map((f) => [f.axis, f.variant]));
  const byComponent = group(r.sites, (e) => e.target);
  for (const c of candidates) {
    const elements = r.units.get(c.file).elements.filter((e) => e.owner === c.name);
    c.semantics = [
      ...new Set(
        elements.flatMap((e) => [e.tag, ...e.attrs.filter((a) => /^on[A-Z]|^aria-|^role$/.test(a))]),
      ),
    ];
    c.usage = [
      ...new Set(
        (byComponent.get(c.id) ?? []).flatMap((e) => e.attrs.filter((a) => /^on[A-Z]|^aria-|^role$/.test(a))),
      ),
    ];
  }
  for (const el of r.sites) {
    const { file, line, tag, props, attrs, target, pages, via, chain, offset, dynamic } = el;
    const id = identity(el),
      base = {
        id,
        file,
        line,
        offset,
        tag,
        props,
        target,
        pages,
        via,
        chain,
        owner: el.owner,
        dynamic,
        events: attrs.filter((a) => /^on[A-Z]|^aria-/.test(a)),
      };
    if (tag === "button") {
      if (
        !isButton ||
        file === owner ||
        (props.role && props.role !== "button") ||
        attrs.includes("aria-haspopup") ||
        attrs.includes("aria-pressed")
      )
        continue;
      const styles = el.facts.filter((f) => owned.has(property(f)));
      if (styles.length >= 2 && attrs.some((a) => ["onClick", "type"].includes(a))) {
        native.push(base);
        add("C05", el, { target: tag, properties: styles.map(property) }, id);
      }
      continue;
    }
    if (!candidates.some((c) => c.id === target) && tag !== name) continue;
    const bindings = [];
    const linked = selected && target === selected.id;
    if (linked) {
      const inherited = el.parents
        .flatMap((p) => [...p.facts, ...css(p, false, [])])
        .filter((f) => vars.has(property(f)));
      const matches = [...css(el, isButton, ownerMarkers), ...inherited].filter(
        (f) => !sourceStyles.has(f.file),
      );
      for (const f of [...el.facts, ...matches]) {
        const p = property(f),
          prop = vars.get(p) ?? p;
        if (!owned.has(prop)) continue;
        const detail = {
          target,
          part: "root",
          property: prop,
          value: f.value,
          state: f.state,
          mode: f.mode,
          conditions: f.conditions,
          selector: f.selector,
          important: f.important,
          condition: f.condition,
          branch: f.branch,
          ...(f.classProp ? { classProp: f.classProp } : {}),
          viaLine: f.via,
          inline: f.inline,
          variable: p?.startsWith("--") ? p : undefined,
        };
        const indirect = f.selector || detail.variable;
        const issue = add(indirect ? "C06" : "C03", f, detail, id);
        if (indirect && owned.has(prop)) add("C02", f, detail, id);
        bindings.push({ ...location(f), ...detail, rules: issue.rules });
        if (!indirect && !standards.some((v) => v.value === f.value)) {
          const k = JSON.stringify([prop, f.value, f.state]);
          if (!repeated.has(k)) repeated.set(k, new Set());
          repeated.get(k).add(issue);
        }
      }
    }

    const chosen = { ...defaults, ...props };
    const applicable = standards.filter(
      (f) =>
        !f.axis ||
        (f.axis === "compound" &&
          f.variant.split(" & ").every((pair) => {
            const [k, v] = pair.split("=");
            return chosen[k] === v;
          })) ||
        chosen[f.axis] === f.variant,
    );
    const standardRadius = applicable.filter((f) => property(f) === radius);
    const branchRadius =
      unit?.maps.flatMap((m) =>
        m.items
          .filter((i) => i.name === chosen.size && /rounded/.test(i.value))
          .map((i) => ({ ...i, branch: m.name, file: owner })),
      ) ?? [];
    const independent = target && candidates.some((c) => c.id === target) && selected && !linked;
    const overrides = bindings.filter((b) => b.property === radius);
    const prediction = independent
      ? "independent"
      : !linked
        ? "unknown"
        : overrides.length
          ? "override"
          : dynamic.length || !standardRadius.length
            ? "unknown"
            : "follows";
    sites.push({
      ...base,
      bindings,
      standardRadius: linked ? standardRadius : [],
      branchRadius: linked ? branchRadius : [],
      prediction,
    });
  }
  for (const set of repeated.values()) if (set.size > 1) for (const i of set) i.rules.push("C08");
  const findings = [...issues.values()];
  for (const issue of findings)
    if (issue.rules.includes("C01")) issue.sites = (byComponent.get(issue.target) ?? []).map(identity);
  for (const c of candidates) {
    c.analysis = c === selected ? "selected" : "independent-candidate";
    c.externalSites =
      selected === c ? sites.filter((s) => s.target === c.id && s.bindings.length).length : null;
  }
  const batches = [
    { stage: "确认来源和变体", items: candidates.map((c) => c.id) },
    { stage: "复核外部声明", items: sites.filter((s) => s.bindings.length).map((s) => s.id) },
    {
      stage: "补证据",
      items: sites.filter((s) => s.prediction === "unknown" || s.dynamic.length).map((s) => s.id),
    },
    {
      stage: "逐页回归",
      items: [...new Set(sites.filter((s) => s.target && s.target === selected?.id).map((s) => s.file))],
    },
  ];
  const summary = {
    files: r.files,
    components: r.components.length,
    sites: sites.length,
    selected: sites.filter((s) => s.target && s.target === selected?.id).length,
    instances: null,
    findings: findings.length,
    gaps: gaps.length,
    radius: Object.fromEntries(
      ["follows", "override", "independent", "unknown"].map((k) => [
        k,
        sites.filter((s) => s.prediction === k).length,
      ]),
    ),
    rules: Object.fromEntries(
      Object.keys(actions).map((k) => [k, findings.filter((i) => i.rules.includes(k)).length]),
    ),
  };
  const report = {
    schema: "governui.ownership/1",
    name,
    scope: r.scope,
    version: r.version,
    batches,
    defaults,
    summary,
    contract,
    status:
      contract &&
      !r.conflicts.length &&
      !gaps.some(
        (g) =>
          g.reason.startsWith("contract-") ||
          g.reason === "missing-owned-style" ||
          g.reason === "unresolved-part",
      )
        ? "declared"
        : "candidate",
    selected,
    candidates,
    components: r.components,
    standards,
    maps: unit?.maps ?? [],
    sites,
    native,
    findings,
    gaps,
    actions,
    verification: "static",
    exclusions: [
      "测试、样例夹具、依赖、构建目录、隐藏路径、符号链接",
      "动态样式和未解析依赖需复核。页面为静态可达候选，实例及层叠结果未实测。",
    ],
  };
  report.decisions = classify(report);
  report.summary.decisions = Object.fromEntries(
    Object.entries(categories).map(([kind, label]) => [
      label,
      report.decisions.filter((d) => d.kind === kind).length,
    ]),
  );
  return report;
}
export function formatComponents(r) {
  const s = r.summary;
  return stripVTControlCharacters(
    [
      r.name + " · " + r.version + " · 静态调查，未验证实景",
      "定义候选 " +
        r.candidates.length +
        " · 选中来源调用 " +
        s.selected +
        " · 全项目组件 " +
        s.components +
        " · 缺口 " +
        s.gaps,
      ...r.candidates.map(
        (c) => c.file + ":" + c.line + " · " + c.calls + (c.id === r.selected?.id ? " ← " + r.status : ""),
      ),
      "圆角预判 " + JSON.stringify(s.radius),
      "规则线索 " + JSON.stringify(s.rules),
      "迁移建议（未授权） " + JSON.stringify(s.decisions),
      ...r.findings
        .slice(0, 12)
        .map(
          (f) =>
            f.rules.join("/") +
            " " +
            f.file +
            ":" +
            f.line +
            " " +
            (f.property ?? f.name ?? f.branch ?? f.target ?? f.conflict),
        ),
      "完整证据见 --json 或 --html。",
    ].join("\n"),
  );
}

// Attach only measurements bound to this exact static snapshot and source site.
// Keep isolated render counts separate from product runtime instances.
export function attachMeasurements(report, evidence) {
  if (
    !report.selected ||
    evidence?.schema !== "governui.component-measurements/1" ||
    evidence.version !== report.version ||
    evidence.target !== report.selected.id ||
    !Array.isArray(evidence.samples)
  )
    throw Error("Unmatched measurement snapshot");
  const sites = new Map(report.sites.map((s) => [s.id, s]));
  const measured = new Set();
  const samples = evidence.samples.map((sample) => {
    const site = sites.get(sample.site);
    if (
      !site ||
      site.target !== report.selected.id ||
      ![sample.label, sample.theme, sample.state, sample.property, sample.before, sample.after].every(
        (v) => typeof v === "string" && v.length > 0 && v.length <= 180,
      )
    )
      throw Error("Invalid sample");
    const id = JSON.stringify([sample.site, sample.label, sample.theme, sample.state, sample.property]);
    if (measured.has(id)) throw Error("Duplicate measurement");
    measured.add(id);
    return { ...sample, file: site.file, line: site.line, prediction: site.prediction };
  });
  const bySite = group(samples, (x) => x.site);
  return {
    ...report,
    measurements: samples,
    sites: report.sites.map((s) => ({ ...s, measurements: bySite.get(s.id) })),
  };
}
