// Compare only matched cases. A missing state, different fixture, or omitted
// screenshot cannot count as visual equivalence.
export function compareAxis(matrix, group, left, right, mode) {
  const cases = (key) =>
    matrix.filter(
      (r) =>
        r.group === group &&
        r.key === key &&
        (mode === "both" ? r.props.atomic !== false : r.props.atomic === mode),
    );
  const index = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const { [group]: ignored, ...props } = row.props;
      const id = JSON.stringify([row.theme, row.scale, row.state, props]);
      if (map.has(id)) throw Error("Duplicate matrix case");
      map.set(id, row);
    }
    return map;
  };
  const a = index(cases(left)),
    b = index(cases(right));
  const result = {
    group,
    left,
    right,
    mode: mode ?? "default",
    compared: 0,
    pixelPairs: 0,
    missing: [],
    differences: [],
  };
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id),
      y = b.get(id);
    if (!x || !y) {
      result.missing.push(id);
      continue;
    }
    const keys = new Set([...Object.keys(x.styles), ...Object.keys(y.styles)]);
    const changed = [...keys].filter((k) => x.styles[k] !== y.styles[k]);
    const pixels = x.image && y.image ? x.image === y.image : null;
    if (pixels !== null) result.pixelPairs++;
    if (changed.length || pixels === false) result.differences.push({ id, changed, pixels });
    result.compared++;
  }
  return result;
}

export function reviewConsumers(report) {
  if (!report.selected) throw Error("Select an implementation");
  const sites = report.sites.filter((s) => s.target === report.selected.id);
  const overrides = sites
    .filter((s) => s.bindings.length)
    .map((s) => {
      const local = s.bindings.filter((b) => !b.selector);
      const group = local.length
        ? s.dynamic.length
          ? "dynamic"
          : "local"
        : s.bindings.every((b) => b.selector.includes("data-suppress-focus-appearance"))
          ? "focus"
          : "css";
      const decisions = report.decisions.filter((d) => d.site === s.id);
      return { ...s, group, decisions };
    });
  const selectors = new Map();
  for (const s of overrides)
    for (const b of s.bindings.filter((b) => b.selector)) {
      const key = JSON.stringify([b.file, b.line, b.selector, b.property, b.value]);
      if (!selectors.has(key)) selectors.set(key, { ...b, sites: new Set() });
      selectors.get(key).sites.add(s.id);
    }
  return { sites, overrides, selectors: [...selectors.values()].map((x) => ({ ...x, sites: [...x.sites] })) };
}
