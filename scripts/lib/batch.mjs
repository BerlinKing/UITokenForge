import { withSite } from "./static-site.mjs";
import path from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, realpath, lstat, unlink } from "node:fs/promises";
import { draft, coverage, digest, inventory, review } from "./coverage.mjs";
import { readSource, scopePath } from "./product-map.mjs";
import { exactEdit } from "./sweep/fixer.mjs";
import { engineering } from "./engineering.mjs";
import { reviewAsset } from "./asset-review.mjs";
import { cleanup } from "./assets.mjs";
import { compareVisual, visualStore } from "./visual.mjs";
import { observe } from "./probe.mjs";
import { bind } from "./design.mjs";
import { designFacts } from "./design-facts.mjs";
import { scanFragileSourceTests } from "./fragile-tests.mjs";

// Reuse the read-only theme resolver on this exact snapshot, including
// the original source reconstructed during recovery.
function bindingProblems(inv, m) {
  const targets = new Set((m.edits ?? []).map((e) => m.spec?.legacyTokens?.[e.from]?.token ?? e.to));
  const rules = [...targets]
    .map((name) => [name, m.spec?.canonicalTokens?.[name]])
    .filter(([, rule]) => rule?.requireDark || rule?.bindings);
  if (!rules.length) return [];
  const defs = new Map(),
    problems = [];
  for (const [file, text] of inv.sources) {
    if (!file.endsWith(".css")) continue;
    try {
      const { facts, gaps } = designFacts(file, text);
      if (gaps.some((g) => g.reason === "fact-limit")) problems.push("incomplete theme inventory");
      for (const d of facts) {
        if (d.kind !== "definition" || d.mode === "local") continue;
        if (!defs.has(d.property)) defs.set(d.property, new Map());
        const modes = defs.get(d.property);
        if (!modes.has(d.mode)) modes.set(d.mode, []);
        modes.get(d.mode).push(d);
      }
    } catch {
      problems.push("unreadable theme source");
    }
  }
  for (const [name, rule] of rules)
    for (const mode of ["light", "dark"]) {
      const value = bind(defs, name, mode);
      if (
        value.reason ||
        (mode === "dark" && rule.requireDark && !value.explicit) ||
        (rule.bindings?.[mode] !== undefined && rule.bindings[mode] !== value.value)
      )
        problems.push("stale " + mode + " binding " + name);
    }
  return problems;
}

export function plan(inv, m) {
  const map = coverage(inv, m),
    analysis = review(inv, m),
    files = new Map(),
    skipped = [];
  const blocks = [...analysis.errors, ...map.errors, ...bindingProblems(inv, m)];
  if (map.gaps.length) blocks.push("incomplete consumer inventory");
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
    const target = m.spec?.canonicalTokens?.[rule?.token ?? e.to];
    const properties = {
      color: "text",
      "background-color": "background",
      "border-top-color": "stroke",
      fill: "icon",
    };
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
      paths.some((p) => properties[p.property] !== target?.property) ||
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
async function replace(root, f, reverse, signal) {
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
    signal?.throwIfAborted();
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
// Inverse edits use offsets in the post-image, including earlier length changes.
export function changes(files, reverse = false) {
  return files.flatMap(({ file, before, after, edits }) => {
    let delta = 0;
    return [...edits]
      .sort((a, b) => a.offset - b.offset)
      .map((e) => {
        const offset = e.offset + (reverse ? delta : 0);
        const prefix = (reverse ? after : before).slice(0, offset);
        delta += e.to.length - e.from.length;
        return {
          file,
          offset,
          line: prefix.split("\n").length,
          column: offset - prefix.lastIndexOf("\n"),
          from: reverse ? e.to : e.from,
          to: reverse ? e.from : e.to,
        };
      });
  });
}
const fingerprints = (inv) => [...inv.sources].map(([k, v]) => [k, digest(v)]);
function reconcile(inv, record) {
  return record.files.map(({ file, before, after }) => {
    const text = inv.sources.get(file);
    return { file, state: text === before ? "before" : text === after ? "after" : "conflict" };
  });
}
async function originalPlan(inv, m, record, reverse) {
  if (digest(record.manifest) !== digest(m) || !record.files.length) throw Error("Stale journal");
  const originals = new Map(record.files.map((f) => [f.file, f.before]));
  const original = await inventory(inv.root, originals);
  if (original.project !== inv.project) throw Error("Source drift");
  // Unrelated files may have changed since application. A rollback only
  // needs the approved pre-images, checked against the original source hash.
  if (original.source !== m.source) {
    if (!reverse || !record.sources || digest(record.sources) !== m.source) throw Error("Replan required");
    const hashes = new Map(record.sources);
    for (const [name, value] of originals)
      if (hashes.get(name) !== digest(value)) throw Error("Stale journal");
    original.source = m.source;
  }
  const expected = plan(original, m);
  if ((!reverse && expected.blocks.length) || digest(expected.files) !== digest(record.files))
    throw Error("Stale plan");
  if (!reverse) {
    const baseline = new Map(record.baseline);
    if (
      baseline.size !== record.baseline.length ||
      baseline.size !== expected.map.counts.yellow ||
      !coverage(original, m, baseline).accepted
    )
      throw Error("Stale baseline");
  }
  return original;
}

export async function batch(action, root, m, approve, home = homedir(), signal) {
  signal?.throwIfAborted();
  let inv = await inventory(root);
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
      const result = await batch("apply", root, item, approve, home, signal);
      if (result.status !== "verified") return { status: "blocked", completed, stopped: result };
      completed.push(result);
    }
    return { status: "verified", completed };
  }
  if (action === "draft") {
    const drafted = draft(inv, m.token);
    const targetCssFiles = [...inv.sources.keys()].filter((f) => /\.(?:css|scss|sass|less)$/i.test(f));
    const fragileSourceTests = await scanFragileSourceTests(inv.root, {
      targetCssFiles,
      targetTokens: m.token ? [m.token] : [],
    });
    return fragileSourceTests.length ? { ...drafted, fragileSourceTests } : drafted;
  }
  if (action === "identity") return { project: inv.project, source: inv.source };
  if (action === "assets") return reviewAsset(inv, m.asset);
  if (action === "delete") return cleanup(inv, m, approve, home, signal);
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
    if (reconcile(inv, record).some((f) => f.state === "conflict")) throw Error("Source drift");
    inv = await originalPlan(inv, m, record, reverse);
  }
  const p = plan(inv, m);
  const expectedSources = new Map(inv.sources);
  for (const file of p.files) expectedSources.set(file.file, file.after);
  const preview = {
    id,
    ...p,
    files: summary(p.files),
    changes: changes(p.files),
    projectedSource: digest([...expectedSources].map(([k, v]) => [k, digest(v)])),
  };
  if (action === "preview") return preview;
  if (!recovery && action === "apply" && (p.blocks.length || !p.files.length))
    return { ...preview, status: "blocked" };
  const files = record?.files ?? p.files;
  const captures = action === "apply" ? new Map() : undefined;
  const screenshots = action === "apply" || !!record?.screenshots || record?.visualVersion !== undefined;
  if (recovery && !reverse && screenshots) {
    if (record.visualVersion !== 1) throw Error("Unknown visual version");
    for (const [, b] of record.baseline) await visualStore(journal).load(b.image);
  }
  const details = {
    id,
    project: inv.project,
    files: summary(files),
    changes: changes(files, reverse),
    spec: m.confirmed,
    decisions: m.decisions,
    origin: m.origin,
    states: p.map.rows.map((r) => [r.id, r.key, r.condition, r.theme, r.property, r.expected]),
    stop: "drift, missing evidence, changed pixels or computed styles",
    ...(screenshots && !reverse
      ? {
          screenshots: {
            location: path.join(home, ".govern-ui", "batches", inv.project, fileName + ".visual"),
            content:
              "本地保存控件前后截图、差异图和离线 HTML 对照。仅遮盖表单、私密标记、嵌入内容和清单指定区域。请确认其他可见内容可保存。",
            tolerance: 0,
            masks: p.map.rows.filter((r) => r.masks?.length).map((r) => [r.id, r.masks]),
          },
        }
      : {}),
  };
  const ask = async (kind, data) => {
    signal?.throwIfAborted();
    const start = Date.now();
    if ((await approve(kind, data, signal)) !== true || signal?.aborted || Date.now() - start > 300000)
      throw Error("Cancelled or expired");
  };
  if (!reverse) {
    await ask(
      "browser",
      p.map.rows
        .filter((r) => r.status === "yellow")
        .map(({ id, url, steps, selector, theme, viewport, locale, motion, masks }) => ({
          id,
          url,
          steps,
          selector,
          theme,
          viewport,
          locale,
          motion,
          masks,
        })),
    );
    if (!recovery) {
      const baseline = await observe(inv, p.map.rows, false, { signal, captures });
      signal?.throwIfAborted();
      const result = coverage(inv, m, baseline);
      if (action === "verify") return result;
      if (!result.accepted) return { status: "baseline-blocked", result };
      record = {
        ...details,
        files,
        manifest: m,
        sources: fingerprints(inv),
        baseline: [...baseline],
        visualVersion: 1,
        completed: [],
        created: Date.now(),
      };
    }
  }
  const requested = Date.now();
  await ask(action, { ...details, baseline: record.baseline.map(([id, o]) => [id, o.image]) });
  const actual = await inventory(root);
  if (actual.project !== inv.project || reconcile(actual, record).some((f) => f.state === "conflict"))
    throw Error("Source drift");
  if (!reverse) {
    const restored = new Map(actual.sources);
    if (recovery) for (const f of files) restored.set(f.file, f.before);
    if (actual.gaps.length || digest(fingerprints({ sources: restored })) !== inv.source)
      throw Error("Source drift");
  }
  signal?.throwIfAborted();
  if (!journal) journal = path.join(await journalDir(inv, home), fileName);
  if (record.action || record.post || record.completed.length) {
    (record.attempts ??= []).push({
      action: record.action,
      status: record.status,
      approved: record.approved,
      completed: record.completed,
      post: record.post,
      visual: record.visual,
      checks: record.checks,
      failed: record.failed,
    });
    delete record.post;
    delete record.visual;
    delete record.checks;
    delete record.failed;
  }
  record.action = action;
  record.approved = requested;
  record.completed = [];
  if (Buffer.byteLength(JSON.stringify(record)) > (reverse ? 2000000 : 1024 * 1024))
    throw Error("Split batch before writing");
  record.status = "executing";
  const assertActive = () => {
    signal?.throwIfAborted();
    if (Date.now() - record.approved > 300000) throw Error("Expired");
  };
  const store = screenshots && !reverse ? visualStore(journal) : undefined;
  if (store)
    for (const [, b] of record.baseline) {
      assertActive();
      if (captures) await store.put(b.image, captures.get(b.image));
      else await store.load(b.image);
    }
  captures?.clear();
  assertActive();
  await save(journal, record);
  try {
    const progress = new Map(actual.sources);
    for (const f of files) {
      if (record.completed.length) {
        const current = await inventory(root);
        if (current.project !== inv.project || current.source !== digest(fingerprints({ sources: progress })))
          throw Error("Unexpected diff");
      }
      assertActive();
      await replace(inv.root, f, reverse, signal);
      progress.set(f.file, reverse ? f.before : f.after);
      record.completed.push(f.file);
      await save(journal, record);
    }
    const updated = await inventory(root);
    if (updated.project !== inv.project) throw Error("Unexpected diff");
    if (reverse) {
      if (reconcile(updated, record).some((f) => f.state !== "before")) throw Error("Unexpected diff");
      record.status = "rolled-back";
      await save(journal, record);
      return { id, status: record.status, files: record.completed, changes: changes(files, true) };
    }
    const expected = new Map(inv.sources);
    for (const f of files) expected.set(f.file, f.after);
    if (updated.gaps.length || digest([...expected].map(([k, v]) => [k, digest(v)])) !== updated.source)
      throw Error("Unexpected diff");
    assertActive();
    const checks = await engineering(
      updated,
      m.checks,
      async (kind, data) => {
        await ask(kind, data);
        assertActive();
        const current = await inventory(root);
        if (current.source !== updated.source || current.project !== inv.project || current.gaps.length)
          throw Error("Unexpected diff");
      },
      signal,
    );
    record.checks = checks;
    signal?.throwIfAborted();
    const rescanned = await inventory(root);
    let drift =
      rescanned.source !== updated.source || rescanned.project !== inv.project || !!rescanned.gaps.length;
    // A kept consumer must remain bound to its original Token.
    const applied = new Set(files.flatMap((f) => f.edits.map((e) => JSON.stringify([e.file, e.offset]))));
    const afterRows = p.map.rows.map((row) =>
      applied.has(JSON.stringify([row.ref, row.offset])) ? row : { ...row, target: row.token },
    );
    const postImages = store ? new Map() : undefined;
    const observations = drift
      ? new Map()
      : await observe(rescanned, afterRows, true, { signal, captures: postImages });
    signal?.throwIfAborted();
    const final = await inventory(root);
    drift ||= final.source !== updated.source || final.project !== inv.project || !!final.gaps.length;
    record.visual = await compareVisual(
      store,
      afterRows,
      record.baseline,
      observations,
      postImages,
      applied,
      drift,
    );
    record.visual.beforeSource = m.source;
    record.visual.afterSource = final.source;
    record.visual.batch = id;
    if (store) record.visual.report = await store.report(record.visual);
    const failed = record.visual.cases.filter((c) => c.status !== "passed").map((c) => c.id);
    record.post = [...observations];
    record.failed = failed;
    record.status =
      failed.length || checks.some((c) => c.status !== "passed") ? "verification-failed" : "verified";
    if (Buffer.byteLength(JSON.stringify(record)) > 1900000) throw Error("Verification report too large");
    await save(journal, record);
    return {
      id,
      checks,
      drift,
      status: record.status,
      visual: record.visual,
      changes: changes(files),
      failed,
      files: summary(files),
      remaining: updated.refs.filter((r) => r.name === m.token),
      gaps: updated.gaps,
      verified: record.baseline.length - failed.length,
    };
  } catch (error) {
    record.status = "interrupted";
    if (Buffer.byteLength(JSON.stringify(record)) < 2000000) await save(journal, record);
    throw error;
  }
}

export async function recover(root, action, id, approve, home = homedir()) {
  if (!["status", "resume", "rollback"].includes(action) || !/^[a-f0-9]{64}$/.test(id))
    throw Error("Invalid recovery");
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
  if (action === "status") {
    const files = reconcile(inv, record);
    return {
      id,
      status: files.some((f) => f.state === "conflict") ? "conflict" : "inspected",
      lastAction: record.action,
      lastStatus: record.status ?? "unknown",
      files,
      failed: record.failed,
      checks: record.checks,
      attempts: record.attempts?.length ?? 0,
      visual: record.visual,
      visualSourceCurrent: record.visual
        ? record.visual.afterSource === inv.source && !inv.gaps.length
        : undefined,
      previousVisual: record.attempts?.filter((a) => a.visual).map((a) => a.visual),
      authorized: false,
    };
  }
  const run = () => batch(action, root, record.manifest, approve, home);
  return action === "rollback" ? run() : withSite(root, record.manifest, approve, run);
}

// Component rehearsals share the journal, reconciliation and guarded write
// primitives, but never enter the production token-manifest dispatcher.
export const batchIO = Object.freeze({ journalDir, save, replace, reconcile, fingerprints });
