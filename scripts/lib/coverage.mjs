import { createHash } from "node:crypto";
import { realpath, readdir, lstat } from "node:fs/promises";
import path from "node:path";
import postcss from "postcss";
import { readSource, sourceGraph, reachable } from "./product-map.mjs";
import { historyMatch, validateSpec, validateRegistry } from "./sweep/schema.mjs";

export const digest = (text) =>
  createHash("sha256")
    .update(typeof text === "string" ? text : JSON.stringify(text))
    .digest("hex");
export const checklist = {
  overlays: ["dialog", "drawer", "context-menu", "dropdown", "tooltip", "toast"],
  interaction: ["hover", "focus", "active", "selected", "disabled", "drag"],
  data: ["loading", "empty", "error", "request-failed", "retry"],
  access: ["guest", "role", "subscription", "restricted"],
  dynamic: ["lazy", "conditional", "dynamic-component", "flag"],
  environment: ["light", "dark", "responsive", "locale"],
  business: ["first-use", "onboarding", "confirm", "success", "failure"],
};
const required = Object.values(checklist).flat();
const filled = (s) => typeof s === "string" && s.trim().length > 0;
const skip = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", ".turbo", ".cache"]);
export async function inventory(dir, originals = new Map()) {
  const root = await realpath(dir),
    sources = new Map(),
    assets = [],
    outputs = [],
    unmapped = [],
    gaps = [];
  async function walk(folder) {
    for (const e of (await readdir(path.join(root, folder), { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const file = path.join(folder, e.name);
      if (skip.has(e.name)) {
        if (["dist", "build", ".next"].includes(e.name)) outputs.push(file);
        continue;
      }
      if (e.isSymbolicLink()) gaps.push({ file, reason: "symlink" });
      else if (e.isDirectory()) await walk(file);
      else if (/\.(svg|webp|png|jpe?g|gif)$/i.test(file)) assets.push(file);
      else if (/\.(?:[mc]?[jt]sx?|css|less|scss|sass|html?|vue|svelte|json|mdx?|ya?ml)$/i.test(file)) {
        try {
          const current = await readSource(root, file);
          sources.set(file, originals.get(file) ?? current);
        } catch {
          gaps.push({ file, reason: "unreadable" });
        }
      } else if (/\.(?:php|rb|py|rs|go|erb|twig|ejs|hbs|astro|pug|liquid|njk|xml|toml|txt)$/i.test(file)) {
        gaps.push({ file, reason: "unsupported-source" });
      } else unmapped.push(file);
    }
  }
  await walk("");
  const icons = new Map();
  for (const file of assets.filter((name) => name.endsWith(".svg"))) {
    try {
      icons.set(file, await readSource(root, file));
    } catch {
      gaps.push({ file, reason: "unreadable-svg" });
    }
  }
  const info = await lstat(root);
  const graph = sourceGraph(
    new Map([...sources].filter(([f]) => /\.(?:[mc]?[jt]sx?|css|less|scss|sass)$/.test(f))),
  );
  const definitions = [],
    refs = [],
    literals = [];
  for (const [file, text] of sources) {
    const node = graph.nodes.get(file);
    for (const gap of node?.gaps ?? []) gaps.push({ file, ...gap });
    if (
      /var\(\s*(?:--)?\s*[$+{]|import\.meta\.glob|require\.context|(?:src|url)\s*[=(]\s*[{]|(?:get|set)Property(?:Value)?\(\s*[^'"]/.test(
        text,
      )
    )
      gaps.push({ file, reason: "dynamic-reference" });
    if (!file.endsWith(".css")) {
      for (const m of text.matchAll(/var\(\s*(--[\w-]+)/g)) {
        refs.push({
          file,
          line: text.slice(0, m.index).split("\n").length,
          name: m[1],
          offset: m.index + m[0].indexOf("--"),
        });
      }
      continue;
    }
    if (node.gaps.some((g) => g.reason === "parse")) continue;
    postcss.parse(text, { map: false }).walkDecls((d) => {
      const loc = {
        file,
        line: d.source.start.line,
        property: d.prop,
        selector: d.parent.selector ?? d.parent.params,
      };
      const variable = d.prop.startsWith("--");
      if (variable) definitions.push({ ...loc, name: d.prop, value: d.value });
      else if (/#(?:[\da-f]{3,8})\b|(?:rgb|hsl)a?\(/i.test(d.value))
        literals.push({ ...loc, value: d.value });
      const start = d.source.start.offset + d.prop.length + d.raws.between.length;
      const raw = d.raws.value?.raw ?? d.value;
      for (const m of raw.matchAll(/var\(\s*(--[\w-]+)/g)) {
        const offset = start + m.index + m[0].indexOf("--");
        refs.push({
          ...loc,
          line: text.slice(0, offset).split("\n").length,
          name: m[1],
          offset,
          alias: variable ? d.prop : null,
        });
      }
    });
  }
  return {
    root,
    project: digest([root, info.dev, info.ino]),
    source: digest([...sources].map(([k, v]) => [k, digest(v)])),
    sources,
    assets,
    outputs,
    unmapped,
    icons,
    graph,
    gaps,
    definitions,
    refs,
    literals,
  };
}

export function trace(inv, token) {
  const tokens = new Set([token]);
  for (const name of tokens)
    for (const ref of inv.refs) if (ref.name === name && ref.alias) tokens.add(ref.alias);
  const usages = [];
  for (const ref of inv.refs.filter((r) => tokens.has(r.name))) {
    const consumers = reachable([ref.file], inv.graph.reverse);
    const calls = [];
    for (const file of consumers) {
      const node = inv.graph.nodes.get(file);
      for (const call of node?.calls ?? []) if (consumers.has(call.target)) calls.push({ file, ...call });
    }
    for (const call of calls.length ? calls : [null]) usages.push({ ...ref, call });
  }
  return { tokens: [...tokens], definitions: inv.definitions.filter((d) => tokens.has(d.name)), usages };
}

export function coverage(inv, manifest, observations = new Map()) {
  const errors = [],
    rows = [],
    keys = new Set(),
    ids = new Set();
  const reverse = trace(inv, manifest.token);
  if (!manifest.functions?.length || !reverse.definitions.length)
    errors.push("missing functions or Token definition");
  for (const f of manifest.functions ?? []) {
    const key = [f.page, f.module, f.feature];
    if (!key.every(filled) || keys.has(JSON.stringify(key))) errors.push("invalid or duplicate function");
    keys.add(JSON.stringify(key));
    const seen = new Set();
    for (const r of f.states) {
      const condition = JSON.stringify([
        r.state,
        r.theme,
        r.viewport,
        r.locale,
        r.data,
        r.role,
        r.motion ?? "no-preference",
      ]);
      if (
        ["status", "evidence", "key"].some((k) => Object.hasOwn(r, k)) ||
        !filled(r.id) ||
        ids.has(r.id) ||
        !filled(r.state) ||
        seen.has(condition) ||
        !filled(r.reason)
      )
        errors.push("invalid or duplicate state " + r.id);
      ids.add(r.id);
      seen.add(condition);
      let status = "red",
        evidence;
      if (r.na) {
        if (
          f.states.some((other) => other !== r && other.state === r.state) ||
          r.na !== true ||
          r.file ||
          r.url ||
          r.steps ||
          !filled(r.basis) ||
          /pending investigation|unknown|blocked|not found|未查|未知|未检查|受阻|未找到|无结果|未搜索|无权限|无法登录/i.test(
            r.reason + " " + r.basis,
          )
        )
          errors.push("invalid exemption " + r.id);
        else status = "white";
      } else {
        const line = inv.sources.get(r.file)?.split("\n")[r.line - 1];
        if (
          line &&
          filled(r.anchor) &&
          line.includes(r.anchor) &&
          filled(r.condition) &&
          Number.isInteger(r.line)
        ) {
          status = "yellow";
          evidence = observations.get(r.id);
          const linked = reverse.usages.some(
            (u) =>
              !u.alias &&
              u.file === r.ref &&
              u.offset === r.offset &&
              u.name === r.token &&
              (u.call?.file ?? u.file) === r.file &&
              (u.call?.line ?? u.line) === r.line &&
              (!u.property || u.property === r.property),
          );
          const utility = manifest.edits?.some(
            (e) =>
              e.file === r.ref &&
              e.offset === r.offset &&
              r.token === manifest.token &&
              /\.[jt]sx$/.test(e.file) &&
              inv.sources.get(e.file)?.startsWith(e.from, e.offset),
          );
          if (
            (linked || utility) &&
            evidence?.binding === digest([inv.source, key, r]) &&
            evidence.image &&
            evidence.computed
          )
            status = "green";
        }
      }
      rows.push({ ...r, key, status, evidence });
    }
    for (const name of required)
      if (!f.states.some((s) => s.state === name)) errors.push(key.join("/") + " missing " + name);
  }
  const unowned = reverse.usages.filter(
    (u) =>
      !u.alias &&
      !rows.some(
        (r) =>
          ["green", "yellow"].includes(r.status) &&
          r.file === (u.call?.file ?? u.file) &&
          r.line === (u.call?.line ?? u.line) &&
          r.ref === u.file &&
          r.offset === u.offset,
      ),
  );
  const counts = Object.fromEntries(
    ["green", "yellow", "red", "white"].map((s) => [s, rows.filter((r) => r.status === s).length]),
  );
  const total = counts.green + counts.yellow + counts.red;
  const failures = rows.filter((r) => r.status === "green" && !r.evidence.pass).length;
  const complete = !!total && !errors.length && !unowned.length && !inv.gaps.length && counts.green === total;
  return {
    rows,
    errors,
    reverse,
    unowned,
    gaps: inv.gaps,
    counts,
    passed: counts.green - failures,
    failures,
    rate:
      total && !errors.length && ((!unowned.length && !inv.gaps.length) || counts.green < total)
        ? counts.green / total
        : null,
    complete,
    accepted: complete && !failures,
  };
}

export function review(inv, m) {
  const spec = m.spec ?? {},
    errors = [],
    manual = [],
    rules = [],
    changes = [];
  if (m.project !== inv.project || m.source !== inv.source || m.schema !== "governui.batch/1")
    errors.push("project, source or schema mismatch");
  if (
    !validateSpec(spec).valid ||
    spec.project !== inv.project ||
    !filled(spec.version) ||
    !filled(m.origin) ||
    m.confirmed !== digest(spec)
  )
    errors.push("confirm current V2 spec and origin; legacy review/implement inputs are read-only");
  if (m.registry && (!validateRegistry(m.registry).valid || m.registry.project !== inv.project))
    errors.push("registry mismatch");
  if (m.previous && (!validateSpec(m.previous).valid || m.previous.project !== inv.project))
    errors.push("previous spec mismatch");
  if (m.framework) {
    const b = m.framework,
      c = b.confirmation;
    if (
      b.schema !== "governui.framework/2" ||
      b.project !== (spec.frameworkProject ?? inv.project) ||
      !filled(b.baseline) ||
      b.baseline !== spec.frameworkBaseline ||
      b.authorization !== "framework-only-no-code-writes" ||
      !c?.confirmedAt ||
      c.revision !== (b.frameworkRevision || 1) ||
      !b.categories?.length
    )
      errors.push("unconfirmed framework");
    for (const cat of b.categories ?? []) {
      if (
        !cat.locked ||
        !c?.categoryVersions?.some((v) => v.id === cat.id && v.version === cat.version) ||
        digest(cat.history?.at(-1)?.rows ?? []) !== digest(cat.rows)
      )
        errors.push("stale category " + cat.id);
      for (const row of cat.rows) {
        if (cat.id !== "color" || !Object.hasOwn(spec.canonicalTokens ?? {}, row.name))
          manual.push([cat.id, row.name]);
        else if (spec.canonicalTokens[row.name].frameworkHash !== digest(row))
          errors.push("unreviewed framework binding " + row.name);
      }
    }
  }
  const old = m.previous?.canonicalTokens ?? {},
    current = spec.canonicalTokens ?? {};
  for (const name of new Set([...Object.keys(old), ...Object.keys(current)])) {
    if (JSON.stringify(old[name]) === JSON.stringify(current[name])) continue;
    if (old[name]?.locked) errors.push("locked token " + name);
    changes.push({
      name,
      type: !old[name] ? "added" : !current[name] ? "removed" : "changed",
      consumers: trace(inv, name).usages,
      invalidates: !!old[name],
    });
  }
  for (const [from, rule] of Object.entries(spec.legacyTokens ?? {})) {
    const to = rule?.replacement,
      target = current[rule?.token ?? to],
      bindings = inv.definitions.filter((d) => d.name === (rule?.token ?? to));
    if (
      !rule ||
      rule.tier !== "T0" ||
      !target ||
      !filled(to) ||
      (m.framework &&
        !m.framework.categories?.some(
          (c) => c.id === "color" && c.rows.some((row) => row.name === (rule.token ?? to)),
        )) ||
      !bindings.length ||
      !filled(rule.role) ||
      rule.role !== target.role ||
      (rule.group && rule.group !== target.group) ||
      rule.locked ||
      target.locked ||
      from === to
    )
      manual.push([from, "missing adapter, semantic mismatch or locked"]);
    else rules.push({ from, to, role: rule.role, bindings });
  }
  const cards = (m.edits ?? []).map((e) => {
    const scope = digest([inv.project, inv.source, spec, m.framework, m.origin, m.functions, e]);
    const rule = rules.find((r) => r.from === e.from && r.to === e.to && r.role === e.role);
    const paths = (m.functions ?? []).flatMap((f) =>
      f.states.filter((s) => !s.na && s.ref === e.file && s.offset === e.offset),
    );
    const prefix = inv.sources.get(e.file)?.slice(0, e.offset) ?? "";
    const matches = paths.map((s) => {
      const finding = {
        file: e.file,
        line: prefix.split("\n").length,
        value: e.from,
        ruleId: "token-migration",
      };
      const context = {
        project: inv.project,
        source: inv.source,
        specVersion: spec.version,
        specHash: digest(spec),
        role: e.role,
        property: s.property,
        state: s.state,
        theme: s.theme,
        column: e.offset - prefix.lastIndexOf("\n"),
        scope,
      };
      return m.registry && validateRegistry(m.registry).valid
        ? historyMatch(validateRegistry(m.registry).registry, finding, context)
        : {};
    });
    const reusable =
      matches.length &&
      matches.every((h) => h.decision?.resolution === e.to && h.decision.context.scope === scope);
    const decision =
      m.decisions?.[scope] ?? (reusable ? { choice: "change", reason: matches[0].decision.reason } : null);
    const valid = ["change", "keep", "defer"].includes(decision?.choice) && filled(decision.reason);
    return {
      scope,
      paths,
      matches,
      edit: e,
      tier: rule ? "T0" : spec.legacyTokens?.[e.from]?.tier === "T1" ? "T1" : "T2",
      fixable: !!rule,
      authorized: false,
      options: ["change", "keep", "defer"],
      recommendation: rule ? "change" : "defer",
      impact: trace(inv, e.from),
      decision: valid ? decision : null,
    };
  });
  const groups = {};
  for (const card of cards) {
    const key = JSON.stringify([card.edit.from, card.edit.to, card.edit.role, card.tier]);
    (groups[key] ??= []).push(card.scope);
  }
  return {
    errors,
    manual,
    rules,
    changes,
    cards,
    groups,
    specHash: digest(spec),
    counterexamples: inv.literals,
  };
}

// Deliberately leave every uninvestigated condition red. No generated exemption
// or automatic mapping is allowed to stand in for a product decision.
export function draft(inv, token) {
  if (!/^--[\w-]+$/.test(token)) throw Error("Expected a CSS custom property");
  const reverse = trace(inv, token);
  const paths = reverse.usages.filter((u) => !u.alias);
  if (!paths.length) paths.push({});
  return {
    schema: "governui.batch/1",
    project: inv.project,
    source: inv.source,
    token,
    origin: "",
    spec: {
      schema: "uitokenforge.spec/2",
      project: inv.project,
      version: "1",
      canonicalTokens: {},
      legacyTokens: {},
    },
    confirmed: null,
    decisions: {},
    edits: [],
    functions: paths.map((u, index) => ({
      page: u.call?.file ?? u.file ?? "",
      module: u.call?.tag ?? "",
      feature: "",
      states: required.map((state) => ({
        id: index + 1 + "-" + state,
        state,
        reason: "pending investigation",
        condition: "",
        file: u.call?.file ?? u.file,
        line: u.call?.line ?? u.line,
        anchor: "",
        ref: u.file,
        offset: u.offset,
        property: u.property,
        token: u.name ?? token,
        theme: state === "dark" ? "dark" : "light",
        viewport: { width: 1280, height: 800 },
        steps: [],
      })),
    })),
  };
}
