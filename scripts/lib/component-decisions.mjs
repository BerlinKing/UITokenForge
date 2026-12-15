import ts from "typescript";

export const categories = {
  remove: "删除等价覆盖",
  map: "映射已有属性",
  layout: "移至外层布局",
  extend: "补充组件能力",
  keep: "保留独立组件",
  review: "待核实",
};

// Suggestions are not edit capabilities. Only the narrow literal case below
// can produce an edit, and it still needs a contract and a rendered baseline.
export function classify(report) {
  const rows = [];
  for (const s of report.sites) {
    const at = { file: s.file, line: s.line, site: s.id };
    const push = (kind, detail) =>
      rows.push({ ...at, kind, label: categories[kind], ...detail });
    if (s.prediction === "independent") {
      push("keep");
      continue;
    }
    if (!s.target || s.target !== report.selected?.id || s.dynamic.length) {
      push("review", { reason: s.dynamic.join(",") || "unresolved" });
      continue;
    }
    for (const b of s.bindings) {
      const matches = report.standards.filter(
        (f) =>
          f.kind === "utility" &&
          f.value === b.value &&
          f.axis &&
          f.axis !== "compound",
      );
      const equal = matches.find(
        (f) => f.variant === (s.props[f.axis] ?? report.defaults[f.axis]),
      );
      const detail = { property: b.property, value: b.value, state: b.state };
      if (
        b.condition ||
        b.selector ||
        b.viaLine ||
        b.variable ||
        b.inline ||
        b.state !== "default"
      )
        push("review", detail);
      else if (equal)
        push("remove", {
          ...detail,
          axis: equal.axis,
          variant: equal.variant,
          standardLine: equal.line,
        });
      else if (matches.length === 1)
        push("map", {
          ...detail,
          axis: matches[0].axis,
          variant: matches[0].variant,
        });
      else if (
        [
          "width",
          "min-width",
          "max-width",
          "margin",
          "position",
          "inset",
          "align-self",
        ].includes(b.property)
      )
        push("layout", detail);
      else push(b.rules.includes("C08") ? "extend" : "review", detail);
    }
  }
  for (const n of report.native)
    rows.push({
      file: n.file,
      line: n.line,
      site: n.id,
      kind: "review",
      label: categories.review,
      reason: "native",
    });
  return rows;
}

function literal(file, text, offset) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics.length) throw Error("Invalid TSX");
  let result;
  function visit(node) {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.getStart(sf) === offset
    ) {
      const attrs = node.attributes.properties;
      const classes = attrs.filter(
        (a) => ts.isJsxAttribute(a) && a.name.text === "className",
      );
      const value = classes[0]?.initializer;
      if (
        classes.length !== 1 ||
        !value ||
        !ts.isStringLiteral(value) ||
        attrs.some(
          (a) =>
            ts.isJsxSpreadAttribute(a) ||
            [
              "style",
              "class",
              "asChild",
              "atomic",
              "floating",
              "fullWidth",
              "placement",
              "iconAction",
              "isLoading",
            ].includes(a.name.text),
        )
      )
        return;
      const raw = value.getText(sf).slice(1, -1);
      if (raw !== value.text || /[&\\]/.test(raw)) return;
      result = { raw, start: value.getStart(sf) + 1 };
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return result;
}

// The executor never accepts an arbitrary replacement string or selector.
export function exactRemoval(report, site, text) {
  if (
    report.status !== "declared" ||
    site.target !== report.selected?.id ||
    site.chain.length ||
    site.dynamic.length ||
    !site.props.size ||
    site.file === report.selected.file ||
    !/\.[jt]sx$/.test(site.file) ||
    site.standardRadius.length !== 1
  )
    return;
  const [standard] = site.standardRadius;
  const candidates = site.bindings.filter(
    (b) => b.property === "border-radius",
  );
  if (
    candidates.length !== 1 ||
    standard.axis !== "size" ||
    standard.variant !== site.props.size ||
    standard.state !== "default" ||
    standard.condition ||
    standard.kind !== "utility" ||
    !/^rounded-(?:full|none|sm|md|lg|xl|\d+)$/.test(standard.value)
  )
    return;
  const b = candidates[0];
  if (
    !report.decisions.some(
      (d) =>
        d.site === site.id && d.kind === "remove" && d.value === standard.value,
    ) ||
    b.file !== site.file ||
    b.value !== standard.value ||
    b.inline ||
    b.selector ||
    b.condition ||
    b.viaLine
  )
    return;
  const c = literal(site.file, text, site.offset);
  if (!c) return;
  const tokens = [...c.raw.matchAll(/\S+/g)];
  const hit = tokens.find((t) => t[0] === b.value);
  if (!hit || tokens.filter((t) => /rounded|radius/.test(t[0])).length !== 1)
    return;
  const start = hit.index,
    end = start + b.value.length;
  const left = start > 0 && c.raw[start - 1] === " " ? start - 1 : start;
  const right = left === start && c.raw[end] === " " ? end + 1 : end;
  return {
    site: site.id,
    offset: c.start + left,
    from: c.raw.slice(left, right),
    to: "",
    property: b.property,
    standardLine: standard.line,
  };
}
