import path from "node:path";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, writeFile, rm, readFile, realpath, unlink, lstat } from "node:fs/promises";
import { inventory, coverage, digest, trace } from "./coverage.mjs";
import { readSource, scopePath } from "./product-map.mjs";
import { observe } from "./probe.mjs";

export function consumers(inv, name) {
  if (name.startsWith("--")) {
    const result = trace(inv, name);
    return {
      ...result,
      action: result.usages.length ? "migrate" : "retain",
      reason: "Token definitions can be public contracts",
    };
  }
  const stem = path.basename(name, path.extname(name));
  const references = [],
    risks = [...inv.gaps];
  for (const [file, source] of inv.sources) {
    if (file === name) continue;
    if (source.toLowerCase().includes(stem.toLowerCase())) references.push(file);
    if (
      /import\s*\(\s*[^'"]|require\s*\(\s*[^'"]|import\.meta\.glob|require\.context|new URL\(|\bexports\b|export\s+\*|src\s*=\s*[{]|(?:src|url)[^;\n]*\$\{/.test(
        source,
      )
    )
      risks.push({ file, reason: "dynamic or exported" });
  }
  const duplicates = [];
  for (const [file, text] of inv.icons) {
    if (file === name) continue;
    if (text.toLowerCase().includes(stem.toLowerCase())) references.push(file);
    if (text === inv.icons.get(name)) duplicates.push(file);
    if (/<script|<foreignObject|href\s*=\s*["'][^#]/i.test(text))
      risks.push({ file, reason: "embedded reference" });
  }
  const internal = /^src\/icons\/[a-zA-Z0-9_-]+\.svg$/.test(name);
  const action = references.length
    ? "retain"
    : risks.length
      ? "investigate"
      : duplicates.length
        ? "merge"
        : internal
          ? "trial"
          : "retain";
  return { name, references, risks, duplicates, action };
}

// A deliberately narrow executable subset: static sites with no bundler or scripts.
async function staticCheck(root, m) {
  const inv = await inventory(root);
  const files = new Map(inv.sources);
  if (
    !files.has("index.html") ||
    [...files].some(
      ([file, source]) =>
        !/\.(html|css)$/.test(file) || /<script\b|\bon\w+\s*=|javascript:|<iframe\b/i.test(source),
    )
  )
    throw Error("Manual build required");
  for (const name of inv.assets) files.set(name, await readFile(path.join(root, name)));
  const missing = [];
  const server = createServer((req, res) => {
    let name;
    try {
      name =
        req.url === "/" ? "index.html" : decodeURI(new URL(req.url, "http://localhost").pathname.slice(1));
    } catch {
      missing.push("malformed");
      res.writeHead(400).end();
      return;
    }
    if (!files.has(name)) {
      if (name !== "favicon.ico") missing.push(name);
      res.writeHead(404).end();
      return;
    }
    res.setHeader(
      "Content-Type",
      name.endsWith(".css") ? "text/css" : name.endsWith(".html") ? "text/html" : "image/svg+xml",
    );
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'none'; style-src 'self' 'unsafe-inline'",
    );
    res.end(files.get(name));
  });
  const port = Number(process.env.GOVERN_UI_STATIC_PORT ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("Invalid local port");
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + server.address().port + "/";
    const local = {
      ...m,
      functions: m.functions.map((f) => ({ ...f, states: f.states.map((r) => (r.na ? r : { ...r, url })) })),
    };
    const matrix = coverage(inv, local);
    const observations = await observe(inv, matrix.rows);
    if (missing.length || !coverage(inv, local, observations).accepted)
      throw Error("Incomplete static verification");
    return digest([...observations].map(([k, v]) => [k, v.image, v.computed]));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export async function cleanup(inv, m, approve, home) {
  const name = scopePath(m.asset);
  const findings = consumers(inv, name),
    map = coverage(inv, m);
  if (
    findings.action !== "trial" ||
    !inv.assets.includes(name) ||
    m.project !== inv.project ||
    m.source !== inv.source ||
    m.schema !== "governui.batch/1" ||
    map.errors.length ||
    map.unowned.length ||
    map.counts.red ||
    !map.counts.yellow
  )
    return { status: "blocked", findings };
  const original = await readSource(inv.root, name);
  if (m.assetDigest && m.assetDigest !== digest(original)) throw Error("Asset drift");
  const file = path.join(inv.root, name);
  if (!/<svg\b/.test(original) || (await lstat(file)).nlink !== 1) throw Error("Invalid icon");
  const details = {
    name,
    project: inv.project,
    source: inv.source,
    hash: digest(original),
    states: map.rows.filter((r) => !r.na).map((r) => r.id),
  };
  if (!(await approve("isolated trial and local browser", details))) throw Error("Cancelled");
  const baseline = await staticCheck(inv.root, m);
  const dir = await mkdtemp(path.join(tmpdir(), "govern-trial-"));
  try {
    for (const rel of [...inv.sources.keys(), ...inv.assets]) {
      if (rel === name) continue;
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), await readFile(path.join(inv.root, rel)));
    }
    if ((await staticCheck(dir, m)) !== baseline) throw Error("Trial mismatch");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const start = Date.now();
  if (!(await approve("delete", { ...details, baseline })) || Date.now() - start > 300000)
    throw Error("Cancelled");
  const fresh = await inventory(inv.root);
  if (
    fresh.source !== inv.source ||
    digest(fresh.assets) !== digest(inv.assets) ||
    consumers(fresh, name).action !== "trial" ||
    (await readSource(inv.root, name)) !== original
  )
    throw Error("Asset drift");
  const base = await realpath(home);
  if (base === inv.root || base.startsWith(inv.root + path.sep)) throw Error("Invalid backup location");
  const backup = await mkdtemp(path.join(base, ".govern-icon-"));
  await writeFile(path.join(backup, "recovery.json"), JSON.stringify({ ...details, original }), {
    mode: 0o600,
  });
  await unlink(file);
  try {
    if ((await staticCheck(inv.root, m)) !== baseline || (await inventory(inv.root)).source !== inv.source)
      throw Error("Regression");
    return { status: "deleted", backup, name };
  } catch {
    await writeFile(file, original, { flag: "wx" });
    return { status: "restored", backup, name };
  }
}
