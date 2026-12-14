import path from "node:path";
import { lstat, readdir, realpath, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { validateSpec } from "./sweep/schema.mjs";
import { trace, digest } from "./coverage.mjs";
import { readSource, reachable, scopePath } from "./product-map.mjs";

export const internalIcon = (name) => /^src\/icons\/[a-zA-Z0-9_-]+\.svg$/.test(name);
const publicPath = /(^|\/)(?:public|static|published|cdn)\//i;
const sourceType = /\.(?:css|less|scss|sass|[cm]?[jt]sx?|vue|svelte)$/i;
const dynamic =
  /\b(?:import|require)\s*\(\s*(?!\s*['"])\S|import\.meta\.glob|require\.context|new URL\(|\bsrc(?:set)?\s*=\s*[{]|(?:src|url|require|import)[^;\n]*\$\{|\b(?:import|require)\s*\([^)]*\+/i;
const exposed = /\bexport\s+(?:\*|\{|default|const|class|function)|\bexports\b|module\.exports/;
const embedded =
  /<script\b|<foreignObject\b|\bon\w+\s*=|(?:href|src)\s*=\s*["'][^#]|url\(\s*["']?(?!#)[\w./]|@import|<!ENTITY/i;
const clean = (value) =>
  value
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) =>
      String.fromCharCode(n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n)),
    );
function resolve(inv, query) {
  if (!query || typeof query !== "string" || query.length > 512 || /[\x00-\x1f]/.test(query))
    throw Error("Invalid asset");
  if (/^--[\w-]+$/.test(query)) return { kind: "token", name: query };
  if (/^\.[a-z_][\w-]*$/i.test(query)) return { kind: "class", name: query };
  const key = scopePath(query);
  if (key !== query || key === ".") throw Error("Invalid asset path");
  const files = [...inv.assets, ...[...inv.sources.keys()].filter((f) => sourceType.test(f))];
  const matches = files.includes(key)
    ? [key]
    : files.filter(
        (f) =>
          f.endsWith("/" + key) ||
          f.endsWith("/" + key + ".svg") ||
          f === key + ".svg" ||
          f.replace(sourceType, "").split("/").at(-1) === key,
      );
  if (matches.length !== 1) return { kind: "unknown", name: key, matches };
  const name = matches[0];
  return {
    name,
    kind: /\.svg$/i.test(name)
      ? "icon"
      : /\.(css|less|scss|sass)$/i.test(name)
        ? "style"
        : inv.assets.includes(name)
          ? "image"
          : "component",
  };
}

// Never execute a bundle. A partial read is a reason to defer, including
// when no exact path survived bundling.
async function artifacts(inv, visit, risks) {
  let remaining = 1500,
    budget = 16 * 1024 * 1024;
  async function walk(file) {
    if (--remaining < 0 || budget < 0) throw Error();
    const full = path.join(inv.root, file);
    if ((await realpath(full)) !== full) throw Error();
    const stat = await lstat(full);
    if (stat.isDirectory()) {
      for (const item of (await readdir(full)).sort()) await walk(file + "/" + item);
    } else if (/\.(?:html?|css|[cm]?js|json|svg|map)$/i.test(file)) {
      budget -= stat.size;
      if (budget < 0) throw Error();
      visit(file, await readSource(inv.root, file), true);
    } else visit(file, "", true);
  }
  for (const file of inv.outputs ?? []) {
    risks.push({ file, reason: "build-verification-required" });
    try {
      await walk(file);
    } catch {
      risks.push({ file, reason: "incomplete-build-scan" });
    }
  }
}

function replacementFor(inv, name) {
  if (!inv.sources.has("spec.json")) return;
  try {
    const raw = JSON.parse(inv.sources.get("spec.json"));
    const spec = raw.schema === "governui.batch/1" ? raw.spec : raw;
    if (!validateSpec(spec).valid || spec.project !== inv.project) return;
    const rule = spec.legacyTokens?.[name];
    const to = rule?.replacement,
      target = spec.canonicalTokens?.[to];
    if (
      rule?.tier !== "T0" ||
      rule.locked ||
      !target ||
      target.locked ||
      !rule.role ||
      rule.role !== target.role ||
      name === to ||
      !/^--[\w-]+$/.test(to) ||
      !inv.definitions.some((d) => d.name === to)
    )
      return;
    return { name: to, source: "spec.json", status: "candidate" };
  } catch {
    return;
  }
}

function collect(inv, query) {
  const item = resolve(inv, query);
  const { name, kind } = item;
  const stem = kind === "class" ? name.slice(1) : path.basename(name, path.extname(name));
  const needle = stem.toLowerCase();
  // Match complete identifiers. Never turn a partial textual match into proof of use.
  const identifier =
    ["class", "token", "component"].includes(kind) && /^[\w-]+$/.test(stem)
      ? new RegExp("(?<![\\w-])" + stem + "(?![\\w-])")
      : null;
  const risks = [...inv.gaps],
    evidence = [],
    duplicates = [],
    references = new Set(),
    definitions = [];
  if (kind === "unknown") risks.push({ reason: item.matches.length ? "ambiguous-name" : "not-found" });
  if (publicPath.test(name)) risks.push({ file: name, reason: "public-path" });
  const token = kind === "token" ? trace(inv, name) : undefined;
  if (token) {
    for (const d of token.definitions) definitions.push({ file: d.file, line: d.line, name: d.name });
    if (!definitions.length) risks.push({ reason: "missing-definition" });
  }
  if (inv.sources.has(name) || inv.assets.includes(name)) definitions.push({ file: name });
  if (inv.icons.has(name) && embedded.test(inv.icons.get(name)))
    risks.push({ file: name, reason: "embedded-reference" });
  const add = (file, line, type) => {
    references.add(file);
    if (evidence.length < 500) evidence.push({ file, line, type });
    else if (evidence.length === 500) evidence.push({ type: "truncated" });
  };
  const visit = (file, source, output = false) => {
    if (output && path.basename(file).toLowerCase().includes(needle)) add(file, 0, "build-file");
    if (!output && file !== name && file.endsWith(".svg") && embedded.test(source))
      risks.push({ file, reason: "embedded-reference" });
    if (file === name || kind === "unknown") return;
    // Escapes and generated URLs can hide a reference even on an inactive media path.
    if (
      !output &&
      /\.(?:css|html|svg)$/i.test(file) &&
      /(?:url|image-set)\s*\([^)]*(?:\\|var\s*\()|(?:src|href|srcset)\s*=\s*["'][^"']*&[a-z]+;|(?:url\s*\(|(?:src|href|srcset)\s*=)\s*["']?(?:https?:)?\/\//i.test(
        source,
      )
    )
      risks.push({ file, reason: "unresolved-resource-url" });
    const lines = source.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i],
        line = i + 1;
      if (!output && dynamic.test(raw)) risks.push({ file, line, reason: "dynamic-load" });
      if (!output && /\bexport\s*\*|["']exports["']\s*:/.test(raw))
        risks.push({ file, line, reason: "public-export" });
      const text = clean(raw);
      if (!text.toLowerCase().includes(needle) || (identifier && !identifier.test(text))) continue;
      if (!output && kind === "class" && /\.(?:css|scss|less|sass)$/.test(file) && text.includes(name)) {
        definitions.push({ file, line, name });
        continue;
      }
      if (token && text.includes(name + ":") && !text.includes("var(" + name) && file.endsWith(".css"))
        continue;
      const type = output
        ? "build-reference"
        : exposed.test(text)
          ? "export"
          : /\bimport\b|require\(/.test(text)
            ? "import"
            : /url\(|\b(?:href|src|srcset)\s*=/i.test(text)
              ? "url"
              : "text";
      add(file, line, type);
    }
  };
  for (const [file, source] of inv.sources) visit(file, source);
  for (const [file, source] of inv.icons) {
    visit(file, source);
    if (file !== name && source === inv.icons.get(name)) duplicates.push(file);
  }
  for (const imp of inv.graph.nodes.values())
    for (const dep of imp.imports)
      if (dep.target === name && !references.has(imp.file)) add(imp.file, dep.line, "dependency");
  for (const file of inv.unmapped ?? []) risks.push({ file, reason: "unsupported-file" });
  if (kind === "class" && !definitions.length) risks.push({ reason: "missing-definition" });
  function finish() {
    const replacement = token?.usages.length ? replacementFor(inv, name) : undefined;
    const affected = [...reachable([...references], inv.graph.reverse)];
    const action =
      kind === "unknown"
        ? "investigate"
        : token
          ? replacement
            ? "migrate"
            : "retain"
          : publicPath.test(name) || references.size
            ? "retain"
            : risks.length
              ? "investigate"
              : duplicates.length
                ? "merge"
                : internalIcon(name) && inv.icons.has(name)
                  ? "trial"
                  : "investigate";
    const reason = token
      ? "token-contract"
      : publicPath.test(name)
        ? "public-path"
        : references.size
          ? "possible-consumers"
          : risks.length
            ? "unresolved-risk"
            : duplicates.length
              ? "identical-content"
              : action === "trial"
                ? "requires-isolated-trial"
                : "ownership-unconfirmed";
    return {
      ...item,
      ...token,
      action,
      reason,
      definitions,
      replacement,
      risks,
      duplicates,
      references: [...references],
      evidence,
      affected,
      authorized: false,
    };
  }
  return { finish, risks, visit, item, duplicates };
}
export function consumers(inv, name) {
  return collect(inv, name).finish();
}
export async function reviewAsset(inv, name) {
  const scan = collect(inv, name);
  await artifacts(inv, scan.visit, scan.risks);
  if (scan.item.kind === "image") {
    const file = scan.item.name;
    try {
      const hash = await assetHash(inv.root, file);
      for (const other of inv.assets)
        if (
          file !== other &&
          path.extname(other) === path.extname(file) &&
          hash === (await assetHash(inv.root, other))
        )
          scan.duplicates.push(other);
    } catch {
      scan.risks.push({ file, reason: "unreadable-image" });
    }
  }
  const result = scan.finish();
  const reasons = [];
  if (
    !inv.sources.has("index.html") ||
    [...inv.sources].some(
      ([file, text]) =>
        (file !== "index.html" && !file.endsWith(".css")) ||
        /<script\b|\bon\w+\s*=|javascript:|<iframe\b|<object\b|<embed\b|<base\b/i.test(text),
    )
  )
    reasons.push("static-single-page-only");
  if (result.action !== "trial") reasons.push(result.reason);
  if (result.action === "trial") {
    const file = path.join(inv.root, result.name);
    const svg = inv.icons.get(result.name);
    if (!/<svg\b/i.test(svg) || (await lstat(file)).nlink !== 1) reasons.push("invalid-icon");
  }
  return {
    ...result,
    ...(result.action === "trial" && reasons.length ? { reason: reasons[0] } : {}),
    blockers: reasons,
    action: result.action === "trial" && reasons.length ? "investigate" : result.action,
  };
}
export async function assetHash(root, file) {
  const full = path.join(root, scopePath(file));
  if ((await realpath(full)) !== full) throw Error("Asset drift");
  const stat = await lstat(full);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw Error("Unsupported asset");
  return createHash("sha256")
    .update(await readFile(full))
    .digest("hex");
}
export async function assetSnapshot(inv, except) {
  const entries = [];
  for (const file of inv.assets) if (file !== except) entries.push([file, await assetHash(inv.root, file)]);
  return digest(entries);
}
