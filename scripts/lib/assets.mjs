import path from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir, homedir } from "node:os";
import { mkdir, mkdtemp, writeFile, rm, readFile, realpath, unlink, lstat } from "node:fs/promises";
import { inventory, coverage, digest } from "./coverage.mjs";
import { readSource, scopePath } from "./product-map.mjs";
import { observe } from "./probe.mjs";

import { reviewAsset, assetSnapshot, internalIcon } from "./asset-review.mjs";
export { consumers } from "./asset-review.mjs";

// A deliberately narrow executable subset: static sites with no bundler or scripts.
async function staticCheck(root, m, signal) {
  const inv = await inventory(root);
  const files = new Map(inv.sources);
  if (inv.gaps.length || inv.outputs.length || inv.unmapped.length) throw Error("Incomplete inventory");
  if (
    !files.has("index.html") ||
    [...files].some(
      ([file, source]) =>
        !/\.(html|css)$/.test(file) || /<script\b|\bon\w+\s*=|javascript:|<iframe\b/i.test(source),
    )
  )
    throw Error("Manual build required");
  for (const name of inv.assets) {
    const full = path.join(inv.root, name);
    if ((await realpath(full)) !== full) throw Error("Asset drift");
    files.set(name, await readFile(full));
  }
  const missing = [];
  const server = createServer((req, res) => {
    if (req.headers.host !== "127.0.0.1:" + server.address().port || req.method !== "GET")
      return res.writeHead(403).end();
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
      {
        ".css": "text/css",
        ".html": "text/html",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".webp": "image/webp",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".gif": "image/gif",
      }[path.extname(name).toLowerCase()] ?? "application/octet-stream",
    );
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'none'; style-src 'self' 'unsafe-inline'",
    );
    res.end(files.get(name));
  });
  const port = Number(process.env.GOVERN_UI_STATIC_PORT ?? 0);
  if (!Number.isInteger(port) || port < 0 || port === 8899 || port > 65535) throw Error("Invalid local port");
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + server.address().port + "/";
    const local = {
      ...m,
      functions: m.functions.map((f) => ({ ...f, states: f.states.map((r) => (r.na ? r : { ...r, url })) })),
    };
    const matrix = coverage(inv, local);
    const observations = await observe(inv, matrix.rows, false, { signal });
    if (missing.length || !coverage(inv, local, observations).accepted)
      throw Error("Incomplete static verification");
    return digest(
      [...observations].map(([k, v]) => [
        k,
        v.image,
        v.computed,
        v.box,
        v.environment,
        [...v.requests].sort(),
      ]),
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function confirm(approve, kind, details, signal) {
  signal?.throwIfAborted();
  const start = Date.now();
  if (
    !approve ||
    (await approve(kind, structuredClone(details), signal)) !== true ||
    Date.now() - start > 300000
  )
    throw Error("Cancelled or expired");
  signal?.throwIfAborted();
  return () => {
    signal?.throwIfAborted();
    if (Date.now() - start > 300000) throw Error("Expired");
  };
}
async function absent(file) {
  try {
    await lstat(file);
    return false;
  } catch (e) {
    if (e.code === "ENOENT") return true;
    throw e;
  }
}
async function restoreFile(inv, record) {
  const file = path.join(inv.root, record.name);
  if ((await realpath(path.dirname(file))) !== path.dirname(file)) throw Error("Unsafe icon directory");
  await writeFile(file, record.original, { mode: record.mode, flag: "wx" });
  if (digest(await readSource(inv.root, record.name)) !== record.hash) throw Error("Recovery mismatch");
}

// A recovery identifier only selects a local backup. It conveys no authority.
export async function iconRecovery(root, action, id, approve, home = homedir(), signal) {
  if (!["status", "restore"].includes(action) || !/^\.govern-icon-(?:[A-Za-z0-9]{6}|[a-f0-9]{64})$/.test(id))
    throw Error("Invalid backup");
  const inv = await inventory(root);
  const base = await realpath(home);
  const backup = path.join(base, id);
  if (backup.startsWith(inv.root + path.sep) || backup === inv.root) throw Error("Unsafe backup");
  const raw = await readSource(backup, "recovery.json");
  const record = JSON.parse(raw);
  const legacy = /^\.govern-icon-[A-Za-z0-9]{6}$/.test(id);
  if (
    legacy
      ? record.schema !== undefined
      : record.schema !== "governui.icon-backup/1" || id !== ".govern-icon-" + digest(raw)
  )
    throw Error("Invalid backup digest");
  const { name, hash, project, original, mode = 0o600 } = record;
  if (
    project !== inv.project ||
    !internalIcon(name) ||
    typeof original !== "string" ||
    digest(original) !== hash ||
    !Number.isInteger(mode) ||
    mode < 0 ||
    mode > 0o777 ||
    !/<svg\b/i.test(original)
  )
    throw Error("Invalid backup");
  const details = {
    name,
    project,
    hash,
    id,
    mode,
    source: inv.source,
    sourceChanged: record.source !== inv.source,
  };
  const file = path.join(inv.root, name);
  if (!(await absent(file)))
    return { ...details, status: inv.icons.get(name) === original ? "present" : "conflict" };
  if (action === "status") return { ...details, status: "missing" };
  const active = await confirm(approve, "restore icon", details, signal);
  const current = await inventory(inv.root);
  if (current.project !== project || current.source !== inv.source || !(await absent(file)))
    throw Error("Asset drift");
  active();
  await restoreFile(inv, { name, hash, original, mode });
  return { ...details, status: "restored" };
}

export async function cleanup(inv, m, approve, home = homedir(), signal) {
  const name = scopePath(m.asset);
  const findings = await reviewAsset(inv, name);
  const map = coverage(inv, m);
  const required = map.rows.filter((r) => !r.na);
  if (
    name !== m.asset ||
    findings.name !== name ||
    findings.blockers.length ||
    m.project !== inv.project ||
    m.source !== inv.source ||
    m.schema !== "governui.batch/1" ||
    m.checks?.length ||
    map.errors.length ||
    map.unowned.length ||
    map.counts.red ||
    !map.counts.yellow ||
    !["light", "dark"].every((theme) => required.some((r) => r.theme === theme))
  )
    return { status: "blocked", findings };
  const original = inv.icons.get(name),
    hash = digest(original);
  const file = path.join(inv.root, name),
    mode = (await lstat(file)).mode & 0o777;
  const snapshot = await assetSnapshot(inv),
    remaining = await assetSnapshot(inv, name);
  if ((m.assetDigest && hash !== m.assetDigest) || (m.assetSnapshot && snapshot !== m.assetSnapshot))
    throw Error("Asset drift");
  const base = await realpath(home);
  if (base === inv.root || base.startsWith(inv.root + path.sep)) throw Error("Invalid backup location");
  const details = {
    name,
    project: inv.project,
    source: inv.source,
    hash,
    mode,
    snapshot,
    states: required.map((r) => ({
      id: r.id,
      key: r.key,
      theme: r.theme,
      selector: r.selector,
      steps: r.steps,
      viewport: r.viewport,
      expected: r.expected,
    })),
    recovery: "asset restore <repo> <backup-id>",
    backupDirectory: base,
    checks: "static resources, bindings, pixels, layout",
  };
  const record = JSON.stringify({
    schema: "governui.icon-backup/1",
    nonce: randomUUID(),
    ...details,
    original,
  });
  const id = ".govern-icon-" + digest(record);
  const backup = path.join(base, id);
  if (Buffer.byteLength(record) > 2 * 1024 * 1024) throw Error("Backup too large");
  async function assertSnapshot(root, without = false) {
    const fresh = await inventory(root);
    if (
      (root === inv.root && fresh.project !== inv.project) ||
      fresh.source !== inv.source ||
      fresh.gaps.length ||
      fresh.outputs.length ||
      fresh.unmapped.length ||
      (await assetSnapshot(fresh)) !== (without ? remaining : snapshot) ||
      (!without && (fresh.icons.get(name) !== original || (await reviewAsset(fresh, name)).blockers.length))
    )
      throw Error("Asset drift");
  }
  const trialActive = await confirm(approve, "isolated trial and local browser", details, signal);
  await assertSnapshot(inv.root);
  const baseline = await staticCheck(inv.root, m, signal);
  const temp = await realpath(tmpdir());
  if (temp === inv.root || temp.startsWith(inv.root + path.sep)) throw Error("Invalid trial location");
  const dir = await mkdtemp(path.join(temp, "govern-trial-"));
  try {
    for (const rel of [...inv.sources.keys(), ...inv.assets]) {
      trialActive();
      if (rel === name) continue;
      const src = path.join(inv.root, rel);
      if ((await realpath(src)) !== src) throw Error("Asset drift");
      await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await writeFile(path.join(dir, rel), await readFile(src), { flag: "wx" });
    }
    await assertSnapshot(dir, true);
    if ((await staticCheck(dir, m, signal)) !== baseline) throw Error("Trial mismatch");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  trialActive();
  await assertSnapshot(inv.root);
  const active = await confirm(
    approve,
    "delete",
    {
      ...details,
      baseline,
      trial: "passed",
      backupId: id,
      recovery: "asset restore <repo> " + id,
      onFailure: "restore only if missing",
    },
    signal,
  );
  await assertSnapshot(inv.root);
  active();
  await mkdir(backup, { mode: 0o700 });
  await writeFile(path.join(backup, "recovery.json"), record, { mode: 0o600, flag: "wx" });
  if (
    (await readSource(backup, "recovery.json")) !== record ||
    (await readSource(inv.root, name)) !== original ||
    (await lstat(file)).nlink !== 1 ||
    ((await lstat(file)).mode & 0o777) !== mode
  )
    throw Error("Asset drift");
  active();
  await unlink(file);
  const receipt = { backup, id, name, hash, baseline, trial: "passed", states: required.length };
  try {
    const post = await staticCheck(inv.root, m, signal);
    if (post !== baseline) throw Error("Regression");
    await assertSnapshot(inv.root, true);
    signal?.throwIfAborted();
    return { ...receipt, status: "deleted", post, verified: required.length };
  } catch {
    try {
      if ((await inventory(inv.root)).project !== inv.project) throw Error("Project drift");
      await restoreFile(inv, { name, hash, original, mode });
      return { ...receipt, status: "restored", post: "failed" };
    } catch {
      return { ...receipt, status: "recovery-required", post: "failed" };
    }
  }
}
