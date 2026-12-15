import path from "node:path";
import { realpath, lstat } from "node:fs/promises";
import ts from "typescript";
import postcss from "postcss";
import { designFacts } from "./design-facts.mjs";
import { safeDesignFile } from "./design.mjs";
import { inventoryFiles } from "./sweep/init.mjs";
import { readSource, scopePath } from "./product-map.mjs";
import { digest } from "./coverage.mjs";

// Only inspect literal adapters. Never import a project's executable Tailwind config.
function adapters(file, source, css) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const exports = ast.statements.filter(ts.isExportAssignment);
  if (ast.parseDiagnostics.length || exports.length !== 1) throw Error("Expected a static preset");
  function object(node) {
    if (!node || !ts.isObjectLiteralExpression(node)) throw Error("Expected literal theme.extend");
    const fields = new Map();
    for (const p of node.properties) {
      if (!ts.isPropertyAssignment(p) || !p.name.text || fields.has(p.name.text))
        throw Error("Ambiguous preset");
      fields.set(p.name.text, p.initializer);
    }
    return fields;
  }
  const theme = object(object(exports[0].expression).get("theme"));
  const extend = object(theme.get("extend"));
  const defs = new Map();
  postcss.parse(css, { map: false }).walkDecls(/^--/, (d) => {
    // A conditional or local override prevents a single-value claim.
    const valid = d.parent.selector === ":root" && d.parent.parent.type === "root";
    const value = valid ? d.value : null;
    if (!defs.has(d.prop) || defs.get(d.prop) !== value) defs.set(d.prop, defs.has(d.prop) ? null : value);
  });
  const result = [];
  for (const axis of ["spacing", "borderRadius"]) {
    if (!extend.has(axis)) continue;
    for (const [key, expr] of object(extend.get(axis))) {
      if (!ts.isStringLiteralLike(expr) || !/^[a-zA-Z0-9_-]+$/.test(key)) continue;
      const token = /^var\(\s*(--[\w-]+)\s*\)$/.exec(expr.text)?.[1];
      if (token) result.push({ axis, key, token, value: defs.get(token) ?? null });
    }
  }
  if (!result.length) throw Error("No token adapters in preset");
  for (const [token, value] of defs) {
    if (value && /^--(font-weight|opacity)-[a-z0-9-]+$/.test(token))
      result.push({ axis: token.startsWith("--font-") ? "font-weight" : "opacity", token, value });
  }
  return result;
}

async function compiledRules(stream) {
  if (!stream) return null;
  let text = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) {
    text += chunk;
    if (text.length > 8 * 1024 * 1024) throw Error("CSS input too large");
  }
  const rules = new Map();
  postcss.parse(text, { map: false }).walkRules((rule) => {
    // Keep variant selectors and media conditions in the comparison.
    const selector = rule.selector.replace(/\\2c /gi, "\\,");
    const classes = [...selector.matchAll(/\.((?:[\w-]|\\.)+)/g)];
    // In .dark\:bg-...:is(.dark *) the trailing class is the theme, not the utility.
    const last = classes.find((part) => part[1].includes("\\:")) ?? classes.at(-1);
    if (!last) return;
    const name = last[1].replace(/\\(.)/g, "$1");
    const context = [selector.slice(0, last.index), selector.slice(last.index + last[0].length)];
    for (let p = rule.parent; p && p.type !== "root"; p = p.parent)
      context.push(p.name, p.params, p.selector);
    const decls = rule.nodes
      .filter((n) => n.type === "decl")
      .map((d) => [d.prop, d.value, d.important || false]);
    const previous = rules.get(name);
    const current = { decls, context: JSON.stringify(context) };
    // Fold only matching vendor/standard pairs, including media and importance.
    // Keep both rules ambiguous if either carries a different declaration.
    const moz = selector.endsWith("::-moz-placeholder");
    const standard = selector.endsWith("::placeholder");
    if (previous && (moz || standard) && (moz ? previous.standard : previous.moz)) {
      const vendor = moz ? current : previous;
      const normal = moz ? previous : current;
      const normalized = vendor.decls.filter(
        ([prop, value, important]) =>
          !prop.startsWith("-moz-") ||
          !vendor.decls.some(([key, v, i]) => key === prop.slice(5) && v === value && i === important),
      );
      if (
        vendor.context.replace("::-moz-placeholder", "::placeholder") === normal.context &&
        JSON.stringify(normalized) === JSON.stringify(normal.decls)
      ) {
        rules.set(name, { decls: normal.decls, context: normal.context });
        return;
      }
    }
    rules.set(name, rules.has(name) ? null : { ...current, moz, standard });
  });
  if (!rules.size) throw Error("No standalone utilities");
  return rules;
}

// Require the compiled behavior, not just a familiar class name. A project
// can redefine even w-full or p-0. None of these statuses is patchable.
function utilityRole(base, decls) {
  if (!decls?.length) return;
  // Tailwind adds a content declaration to every before/after pseudo-element.
  decls = decls.filter(([prop, value]) => prop !== "content" || value !== "var(--tw-content)");
  if (!decls.length) return;
  const all = (test) => decls.every(([prop, value]) => test(prop, value));
  if (
    /^-?(?:inset(?:-[xy])?|top|right|bottom|left|start|end)-(?:0|1\/2|\[50%\])$/.test(base) &&
    all(
      (k, v) =>
        /^(?:inset(?:-inline-(?:start|end))?|top|right|bottom|left)$/.test(k) &&
        /^(?:0(?:px)?|-?50%)$/.test(v),
    )
  )
    return "layout";
  const shift = /^-?translate-([xy])-(?:0|1\/2|\[-?50%\])$/.exec(base);
  if (
    shift &&
    decls.some(([k]) => k === "--tw-translate-" + shift[1]) &&
    all(
      (k, v) =>
        (k === "--tw-translate-" + shift[1] && /^(?:0(?:px)?|-?50%)$/.test(v)) ||
        (k === "transform" && v.startsWith("translate(var(--tw-translate-x), var(--tw-translate-y))")),
    )
  )
    return "layout";
  const dimension = /^(min-|max-)?(w|h|size)-(full|auto|fit|screen|\[100vh\]|\[100vw\])$/.exec(base);
  if (dimension) {
    const [, prefix = "", axis, scale] = dimension;
    const properties = (axis === "size" ? ["width", "height"] : [axis === "w" ? "width" : "height"]).map(
      (key) => prefix + key,
    );
    const values = {
      full: ["100%"],
      auto: ["auto"],
      fit: ["fit-content", "-moz-fit-content"],
      screen: [axis === "w" ? "100vw" : "100vh"],
      "[100vh]": ["100vh"],
      "[100vw]": ["100vw"],
    }[scale];
    if (
      all((k, v) => properties.includes(k) && values.includes(v)) &&
      properties.every((k) => decls.some(([prop]) => prop === k))
    )
      return "layout";
  }
  if (
    /^text-(left|center|right|justify|start|end)$/.test(base) &&
    all((k, v) => k === "text-align" && v === base.slice(5))
  )
    return "layout";
  if (
    /^(?:[pm][xytrblse]?|gap(?:-[xy])?|(?:min-|max-)?[wh]|size)-0$/.test(base) &&
    all(
      (k, v) =>
        /^(?:(?:padding|margin)(?:-[a-z-]+)?|(?:min-|max-)?(?:width|height)|(?:row-|column-)?gap)$/.test(k) &&
        /^0(?:px|rem|em|%)?$/.test(v),
    )
  )
    return "reset";
  if (base === "rounded-none" && all((k, v) => k === "border-radius" && /^0(?:px)?$/.test(v))) return "reset";
  if (
    /^border-(none|solid|dashed|dotted|double|hidden)$/.test(base) &&
    all((k, v) => k === "border-style" && v === base.slice(7))
  )
    return "style-keyword";
  if (
    /^(?:text|bg|border|fill|stroke)-(?:transparent|inherit|current)$/.test(base) &&
    all(
      (k, v) =>
        /^(?:color|background-color|border-color|fill|stroke)$/.test(k) &&
        v === base.split("-")[1].replace(/^current$/, "currentColor"),
    )
  )
    return "style-keyword";
  if (
    base === "outline-none" &&
    all(
      (k, v) =>
        (k === "outline" && /^(?:none|2px solid transparent)$/.test(v)) ||
        (k === "outline-offset" && v === "2px"),
    )
  )
    return "reset";
  if (
    base === "shadow-none" &&
    decls.some(([k, v]) => k === "--tw-shadow" && v === "0 0 #0000") &&
    all(
      (k, v) =>
        (/^--tw-shadow(?:-colored)?$/.test(k) && v === "0 0 #0000") ||
        (k === "box-shadow" &&
          v ===
            "var(--tw-ring-offset-shadow, 0 0 #0000), var(--tw-ring-shadow, 0 0 #0000), var(--tw-shadow)"),
    )
  )
    return "reset";
  if (
    base === "ring-0" &&
    decls.some(
      ([k, v]) => k === "--tw-ring-shadow" && v.includes("calc(0px + var(--tw-ring-offset-width))"),
    ) &&
    all((k) => ["--tw-ring-shadow", "--tw-ring-offset-shadow", "box-shadow"].includes(k))
  )
    return "reset";
  if (
    /^transition(?:-|$)/.test(base) &&
    decls.some(([k]) => k === "transition-property") &&
    all((k) => /^(?:-\w+-)?transition-(?:property|timing-function|duration)$/.test(k))
  )
    return "transition";
  if (/^z-/.test(base) && all((k, v) => k === "z-index" && /^-?\d+$/.test(v))) return "review-layer";
  if (/^(?:animate|duration|delay|ease)-/.test(base)) return "review-motion";
}

function classify(value, adapters, rules) {
  const base = value
    .split(/:(?![^\[]*\])/)
    .pop()
    .replace(/^!/, "");
  const prefix = value.slice(0, value.length - base.length);
  const source = rules?.get(value);
  if (source === null) return { status: "ambiguous-rule" };
  const compiled = source?.decls;
  function targetRules(to) {
    const target = rules?.get(to);
    if (target && target.context === source?.context) return target.decls;
  }
  const missing = rules && !rules.has(value);
  if (!source && prefix && rules?.has(base)) {
    const fallback = classify(base, adapters, rules);
    if (fallback.to) return { ...fallback, status: "review-rule", to: prefix + fallback.to };
  }
  if (compiled?.length === 1 && ["font-weight", "opacity"].includes(compiled[0][0])) {
    const [axis, expected, important] = compiled[0];
    const candidates = adapters.filter((a) => a.axis === axis && a.value === expected);
    if (candidates.length === 1) {
      const { token } = candidates[0];
      const to = prefix + (axis === "opacity" ? "opacity-[" : "font-[number:") + "var(" + token + ")]";
      const target = targetRules(to);
      const same =
        target?.length === 1 &&
        target[0][0] === axis &&
        target[0][1] === "var(" + token + ")" &&
        target[0][2] === important;
      return { status: same ? "matched" : "review-rule", to, token, expected };
    }
  }
  if (missing && base.includes("[")) return { status: "not-in-css" };
  const match = /^(rounded(?:-[trblse]{1,2})?|[pm][xytrblse]?|gap(?:-[xy])?)-(.+)$/.exec(base);
  if (match) {
    const [, utility, scale] = match;
    const axis = utility.startsWith("rounded") ? "borderRadius" : "spacing";
    const same = adapters.filter((a) => a.axis === axis);
    const known = same.find((a) => a.key === scale);
    if (known) {
      const bound = compiled?.length && compiled.every(([, v]) => v === "var(" + known.token + ")");
      const status = missing ? "not-in-css" : rules && !bound ? "review-binding" : "preset";
      return { status, token: known.token };
    }
    const px = /^\[(\d+(?:\.\d+)?px)\]$/.exec(scale)?.[1];
    const rem = compiled?.[0]?.[1]?.match(/^(\d*\.\d+|\d+)rem$/);
    const expected = px ?? (rem ? Number(rem[1]) * 16 + "px" : null);
    const relative = rem ? same.filter((a) => a.value === compiled[0][1]) : [];
    const matches = relative.length ? relative : expected ? same.filter((a) => a.value === expected) : [];
    if (matches.length === 1) {
      const { key, token } = matches[0];
      const to = prefix + utility + "-" + key;
      const target = targetRules(to);
      const exactValue = relative.length ? compiled[0][1] : px;
      const equivalent =
        exactValue &&
        compiled?.length &&
        target?.length === compiled.length &&
        compiled.every(
          ([property, v, important], i) =>
            v === exactValue &&
            target[i][0] === property &&
            target[i][1] === "var(" + token + ")" &&
            target[i][2] === important,
        );
      return {
        status: equivalent ? "matched" : rem && !relative.length ? "review-rem" : "review-rule",
        to,
        token,
        expected: exactValue ?? expected,
      };
    }
    if (matches.length > 1) return { status: "ambiguous" };
  }
  if (missing) return { status: "not-in-css" };
  if (base.includes("var(--legacy-") || compiled?.some(([, v]) => v.includes("var(--legacy-")))
    return { status: "legacy" };
  if (/(?:#[a-f0-9]{3,8}\b|(?:rgb|hsl)a?\([.\d])/i.test(base)) return { status: "review-color" };
  if (/var\(--/.test(base) || compiled?.some(([, v]) => /var\(--(?!tw-)/.test(v)))
    return { status: "variable" };
  if (
    /^(bg|text|border|ring|fill|stroke|outline|from|via|to|caret|accent)-(?:white|black|[a-z]+-\d{2,3}|\[(?:#|rgba?\(|hsla?\())/.test(
      base,
    )
  )
    return { status: "review-color" };
  return { status: utilityRole(base, compiled) ?? "unmapped" };
}

export async function tailwindPlan(repo, options) {
  const root = await realpath(repo),
    scope = scopePath(options.scope ?? ".");
  const dir = path.join(root, scope);
  if ((await realpath(dir)) !== dir || !(await lstat(dir)).isDirectory()) throw Error("Invalid scope");
  async function source(file) {
    if (!safeDesignFile(file) || (await lstat(path.join(root, file))).nlink !== 1)
      throw Error("Invalid file");
    return readSource(root, file);
  }
  const preset = scopePath(options.preset),
    tokens = scopePath(options.tokens);
  if (!/\.[cm]?[jt]s$/.test(preset) || !tokens.endsWith(".css")) throw Error("Invalid token inputs");
  const bindings = adapters(preset, await source(preset), await source(tokens));
  const rules = await compiledRules(options.compiled);
  const { codeFiles } = await inventoryFiles(dir);
  const gaps = [],
    rows = [],
    counts = {},
    sources = {},
    patches = [];
  if (options.patch && !rules) throw Error("Patch requires compiled CSS");
  let bytes = 0;
  for (const name of codeFiles.sort()) {
    if (/(^|\/)(__tests__|__fixtures__)\/|\.(test|spec|stories)\./.test(name)) continue;
    const file = path.posix.join(scope, name);
    if (bytes >= 64 * 1024 * 1024 || rows.length >= 80000) {
      gaps.push({ file, reason: "inventory-limit" });
      break;
    }
    try {
      const text = await source(file);
      bytes += Buffer.byteLength(text);
      const parsed = designFacts(file, text, undefined, true);
      sources[file] = digest(text);
      gaps.push(...parsed.gaps);
      const seen = new Set(),
        edits = [];
      for (const row of parsed.facts) {
        if (row.kind !== "utility" || (row.start != null && seen.has(row.start))) continue;
        seen.add(row.start);
        const result = classify(row.value, bindings, rules);
        if (result.status === "matched" && (row.start == null || row.helper))
          result.status = "review-context";
        counts[result.status] = (counts[result.status] ?? 0) + 1;
        rows.push({ ...row, ...result });
        if (options.patch && result.status === "matched") edits.push({ ...row, ...result });
      }
      if (options.patch) patches.push(patchFor(file, text, edits));
    } catch (err) {
      if (options.patch) throw err;
      gaps.push({ file, reason: "unreadable-or-parse" });
    }
  }
  if (options.patch && gaps.some((g) => /limit|^parse$/.test(g.reason))) throw Error("Incomplete scan");
  if (options.patch) return patches.join("");
  return {
    schema: "governui.tailwind/1",
    scope,
    preset,
    tokens,
    compiled: !!rules,
    bindings,
    sources,
    counts,
    rows,
    gaps,
    readOnly: true,
  };
}

export function formatTailwind(report) {
  const suggestions = report.rows.filter((r) => r.to);
  return [
    "Tailwind · 共享 Token 映射（只读）",
    JSON.stringify(report.counts),
    ...suggestions
      .slice(0, 30)
      .map((r) => r.file + ":" + r.line + " " + r.value + " → " + r.to + " " + r.status),
    "静态缺口 " +
      report.gaps.length +
      "。优先匹配同单位，跨单位 rem 仅按 16px 预估，合并顺序、主题与页面仍需验证。",
  ].join("\n");
}

// Produce a reviewable unified diff without executing Git or writing to the project.
function patchFor(file, text, edits) {
  if (!edits.length) return "";
  if (/[\r\n\t"\\]/.test(file)) throw Error("Unsupported patch path");
  let next = text,
    limit = text.length;
  for (const { start, value, to } of edits.sort((a, b) => b.start - a.start)) {
    if (start + value.length > limit || text.slice(start, start + value.length) !== value)
      throw Error("Invalid replacement span");
    next = next.slice(0, start) + to + next.slice(start + value.length);
    limit = start;
  }
  const lines = text.split("\n"),
    after = next.split("\n");
  if (text.endsWith("\n")) lines.pop();
  const hunks = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === after[i]) continue;
    const start = Math.max(0, i - 3),
      end = Math.min(lines.length, i + 4);
    if (hunks.length && hunks.at(-1).end >= start) hunks.at(-1).end = end;
    else hunks.push({ start, end });
  }
  const output = ["--- a/" + file, "+++ b/" + file];
  for (const { start, end } of hunks) {
    const range = start + 1 + "," + (end - start);
    output.push("@@ -" + range + " +" + range + " @@");
    for (let i = start; i < end; i++) {
      const emit = (line) => {
        output.push(line);
        if (i === lines.length - 1 && !text.endsWith("\n")) output.push("\\ No newline at end of file");
      };
      if (lines[i] === after[i]) emit(" " + lines[i]);
      else {
        emit("-" + lines[i]);
        emit("+" + after[i]);
      }
    }
  }
  return output.join("\n") + "\n";
}
