import { withSite } from "./static-site.mjs";
import path from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, realpath, lstat, unlink } from "node:fs/promises";
import { draft, coverage, digest, inventory, review } from "./coverage.mjs";
import { readSource, scopePath } from "./product-map.mjs";
import { exactEdit } from "./sweep/fixer.mjs";
import { engineering } from "./engineering.mjs";
import { cleanup, consumers } from "./assets.mjs";
import { observe } from "./probe.mjs";

export function plan(inv, m) {
  const map = coverage(inv, m),
    analysis = review(inv, m),
    files = new Map(),
    skipped = [];
  const blocks = [...analysis.errors, ...map.errors];
  if (map.unowned.length || map.counts.red || !map.counts.yellow)
    blocks.push("unowned, missing or empty paths");
  const required = map.rows.filter((r) => r.status === "yellow");
  if (
    m.checks &&
    (!Array.isArray(m.checks) || !m.checks.every((n) => ["test", "build", "type-check"].includes(n)))
  )
    blocks.push("invalid engineering checks");
  for (const { edit: e, scope, decision, fixable } of analysis.cards) {
    const text = inv.sources.get(e.file);
    const paths = required.filter((r) => r.ref === e.file && r.offset === e.offset);
    const rule = m.spec?.legacyTokens?.[e.from];
    const css = e.file.endsWith(".css");
    const declaration = inv.refs.find((r) => r.file === e.file && r.offset === e.offset);
    if (inv.gaps.some((g) => g.file === e.file || paths.some((p) => p.file === g.file))) {
      skipped.push(scope);
      continue;
    }
    const adapter = css
      ? declaration &&
        paths.every((p) => p.property === declaration.property) &&
        e.from === m.token &&
        !rule?.token
      : rule?.token &&
        m.spec.tailwindAllowedKeys?.includes(e.to) &&
        e.from.split(":").at(-1).split("-")[0] === e.to.split(":").at(-1).split("-")[0];
    if (
      !text ||
      !fixable ||
      !adapter ||
      decision?.choice !== "change" ||
      !exactEdit(e.file, text, e) ||
      !paths.length ||
      paths.some((p) => p.token !== m.token || p.target !== (rule.token ?? e.to) || p.role !== e.role) ||
      !["light", "dark"].every((theme) => paths.some((p) => p.theme === theme)) ||
      e.visual !== "unchanged"
    ) {
      skipped.push(scope);
      continue;
    }
    if (!files.has(e.file)) files.set(e.file, { file: e.file, before: text, edits: [] });
    files.get(e.file).edits.push(e);
  }
  for (const f of files.values()) {
    let end = f.before.length;
    f.after = f.before;
    for (const e of f.edits.sort((a, b) => b.offset - a.offset)) {
      if (e.offset + e.from.length > end) blocks.push("overlapping edits");
      f.after = f.after.slice(0, e.offset) + e.to + f.after.slice(e.offset + e.from.length);
      end = e.offset;
    }
  }
  return { map, analysis, blocks, skipped, files: [...files.values()] };
}

async function journalDir(inv, home) {
  let dir = await realpath(home);
  for (const name of [".govern-ui", "batches", inv.project]) {
    dir = path.join(dir, name);
    if (dir === inv.root || dir.startsWith(inv.root + path.sep))
      throw Error("Journal must be outside project");
    await mkdir(dir, { mode: 0o700 }).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
    if ((await realpath(dir)) !== dir) throw Error("Unsafe journal");
  }
  return dir;
}
async function save(file, record) {
  const temp = file + "." + randomUUID();
  await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  await rename(temp, file);
}
async function replace(root, f, reverse) {
  const name = scopePath(f.file);
  const [before, after] = reverse ? [f.after, f.before] : [f.before, f.after];
  const current = await readSource(root, name);
  if (current === after) return;
  if (current !== before) throw Error("Source drift");
  const file = path.join(root, name),
    tmp = file + "." + randomUUID();
  const stat = await lstat(file);
  if (stat.nlink !== 1) throw Error("Unexpected hard link");
  await writeFile(tmp, after, { flag: "wx", mode: stat.mode & 0o777 });
  try {
    if ((await readSource(root, name)) !== before) throw Error("Concurrent edit");
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  if ((await readSource(root, name)) !== after) throw Error("Diff mismatch");
}
function summary(files) {
  return files.map(({ file, edits, before, after }) => ({
    file,
    edits,
    before: digest(before),
    after: digest(after),
  }));
}
export async function batch(action, root, m, approve, home = homedir()) {
  const inv = await inventory(root);
  if (action === "series") {
    // Each manifest binds the source expected after the previous verified batch.
    if (
      !Array.isArray(m) ||
      !m.length ||
      m.some((item) => item.project !== inv.project) ||
      new Set(m.map((item) => item.source)).size !== m.length
    )
      throw Error("Invalid series");
    const completed = [];
    for (const item of m) {
      const result = await batch("apply", root, item, approve, home);
      if (result.status !== "verified") return { status: "blocked", completed, stopped: result };
      completed.push(result);
    }
    return { status: "verified", completed };
  }
  if (action === "draft") return draft(inv, m.token);
  if (action === "identity") return { project: inv.project, source: inv.source };
  if (action === "assets") return consumers(inv, m.asset);
  if (action === "delete") return cleanup(inv, m, approve, home);
  const id = digest([inv.project, m]),
    fileName = id + ".json";
  const reverse = action === "rollback";
  const recovery = reverse || action === "resume";
  if (!["preview", "verify", "apply", "rollback", "resume"].includes(action))
    throw Error("Unknown batch operation");
  let record, journal;
  if (recovery) {
    journal = path.join(await journalDir(inv, home), fileName);
    record = JSON.parse(await readSource(path.dirname(journal), fileName));
    if (record.id !== id || record.project !== inv.project) throw Error("Wrong journal");
    for (const f of record.files) {
      const current = inv.sources.get(f.file);
      if (current !== f.before && current !== f.after) throw Error("Source drift");
      inv.sources.set(f.file, f.before);
    }
    const original = digest([...inv.sources].map(([k, v]) => [k, digest(v)]));
    if (!reverse && original !== m.source) throw Error("Replan required");
    // Reconstruct the exact approved plan, including rules, from the original inventory.
    if (!reverse) {
      const expected = plan({ ...inv, source: original, refs: record.refs }, m);
      if (expected.blocks.length || digest(expected.files) !== digest(record.files))
        throw Error("Stale plan");
    }
  }
  const p = plan(inv, m);
  const expectedSources = new Map(inv.sources);
  for (const file of p.files) expectedSources.set(file.file, file.after);
  const preview = {
    id,
    ...p,
    files: summary(p.files),
    projectedSource: digest([...expectedSources].map(([k, v]) => [k, digest(v)])),
  };
  if (action === "preview") return preview;
  if (!recovery && action === "apply" && (p.blocks.length || !p.files.length))
    return { ...preview, status: "blocked" };
  const files = record?.files ?? p.files;
  const details = {
    id,
    project: inv.project,
    files: summary(files),
    spec: m.confirmed,
    decisions: m.decisions,
    origin: m.origin,
    states: p.map.rows.map((r) => [r.id, r.key, r.condition, r.theme, r.property, r.expected]),
    stop: "drift, missing evidence, changed pixels or computed styles",
  };
  const ask = async (kind, data) => {
    const start = Date.now();
    if (!(await approve(kind, data)) || Date.now() - start > 300000) throw Error("Cancelled or expired");
  };
  if (!reverse) {
    await ask(
      "browser",
      p.map.rows
        .filter((r) => r.status === "yellow")
        .map(({ url, steps, selector }) => ({ url, steps, selector })),
    );
    if (!recovery) {
      const baseline = await observe(inv, p.map.rows);
      const result = coverage(inv, m, baseline);
      if (action === "verify") return result;
      if (result.counts.yellow || result.failures || result.counts.red || !result.passed)
        return { status: "baseline-blocked", result };
      record = {
        ...details,
        files,
        manifest: m,
        refs: inv.refs,
        baseline: [...baseline],
        completed: [],
        created: Date.now(),
      };
    }
  }
  await ask(action, { ...details, baseline: record.baseline.map(([id, o]) => [id, o.image]) });
  if (!journal) journal = path.join(await journalDir(inv, home), fileName);
  if (!reverse && (await inventory(root)).source !== inv.source) throw Error("Source drift");
  if (record.post || record.completed.length) {
    (record.attempts ??= []).push({
      action: record.action,
      completed: record.completed,
      post: record.post,
      checks: record.checks,
      failed: record.failed,
    });
    delete record.post;
    delete record.checks;
    delete record.failed;
  }
  record.action = action;
  record.approved = Date.now();
  record.completed = [];
  if (!reverse && Buffer.byteLength(JSON.stringify(record)) > 1024 * 1024)
    throw Error("Split batch before writing");
  await save(journal, record);
  for (const f of files) {
    if (Date.now() - record.approved > 300000) throw Error("Expired");
    await replace(inv.root, f, reverse);
    record.completed.push(f.file);
    await save(journal, record);
  }
  if (reverse) return { id, status: "rolled-back", files: record.completed };
  const updated = await inventory(root);
  const expected = new Map(inv.sources);
  for (const f of files) expected.set(f.file, f.after);
  if (digest([...expected].map(([k, v]) => [k, digest(v)])) !== updated.source)
    throw Error("Unexpected diff");
  const checks = await engineering(updated, m.checks, ask);
  const rescanned = await inventory(root);
  const drift = rescanned.source !== updated.source;
  // A kept consumer must remain bound to its original Token.
  const applied = new Set(files.flatMap((f) => f.edits.map((e) => JSON.stringify([e.file, e.offset]))));
  const afterRows = p.map.rows.map((row) =>
    applied.has(JSON.stringify([row.ref, row.offset])) ? row : { ...row, target: row.token },
  );
  const observations = drift ? new Map() : await observe(rescanned, afterRows, true);
  const failed = record.baseline
    .filter(([key, b]) => {
      const a = observations.get(key);
      return !a?.pass || a.image !== b.image || a.computed !== b.computed;
    })
    .map(([key]) => key);
  record.post = [...observations];
  record.checks = checks;
  record.failed = failed;
  if (Buffer.byteLength(JSON.stringify(record)) > 1900000) throw Error("Verification report too large");
  await save(journal, record);
  return {
    id,
    checks,
    drift,
    status: failed.length || checks.some((c) => c.status !== "passed") ? "verification-failed" : "verified",
    failed,
    files: summary(files),
    remaining: updated.refs.filter((r) => r.name === m.token),
    gaps: updated.gaps,
    verified: record.baseline.length - failed.length,
  };
}

export async function recover(root, action, id, approve, home = homedir()) {
  if (!["resume", "rollback"].includes(action) || !/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid recovery");
  const inv = await inventory(root);
  const dir = path.join(await realpath(home), ".govern-ui", "batches", inv.project);
  const record = JSON.parse(await readSource(dir, id + ".json"));
  if (
    !record.manifest ||
    digest([inv.project, record.manifest]) !== id ||
    record.project !== inv.project ||
    record.id !== id
  )
    throw Error("Stale journal");
  const run = () => batch(action, root, record.manifest, approve, home);
  return action === "rollback" ? run() : withSite(root, record.manifest, approve, run);
}
