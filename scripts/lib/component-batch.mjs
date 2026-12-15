import { lstat, mkdir, mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { batchIO, changes } from "./batch.mjs";
import { inventory, digest } from "./coverage.mjs";
import { readSource, scopePath } from "./product-map.mjs";
import { safeDesignFile } from "./design.mjs";
import { componentReport } from "./component-ownership.mjs";
import { exactRemoval } from "./component-decisions.mjs";
import { imageHash, pixelDiff, visualStore } from "./visual.mjs";

const { save, replace, reconcile, fingerprints, journalDir } = batchIO;
const ttl = 300000;
const prefix = "govern-component-";
const clean = (file) =>
  typeof file === "string" &&
  scopePath(file) === file &&
  safeDesignFile(file) &&
  /\.(?:[cm]?[jt]sx?|json|css)$/.test(file) &&
  !file.split("/").some((p) => ["node_modules", "dist", "build", "coverage"].includes(p));

// No write action accepts a target repository. Only copy enumerated source
// files, without links, into a private temporary directory.
export async function createRehearsal(repository, files) {
  const base = await realpath(repository),
    parent = await realpath(tmpdir());
  if (parent === base || parent.startsWith(base + path.sep)) throw Error("Sandbox inside project");
  const dir = await mkdtemp(path.join(parent, prefix));
  try {
    for (const file of new Set(files)) {
      if (!clean(file) || (await lstat(path.join(base, file))).nlink !== 1) throw Error("Unsafe source");
      const text = await readSource(base, file);
      const dest = path.join(dir, "copy", file);
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, text, { flag: "wx", mode: 0o600 });
    }
    return dir;
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}

async function inspect(dir) {
  if (
    path.dirname(dir) !== (await realpath(tmpdir())) ||
    !path.basename(dir).startsWith(prefix) ||
    (await realpath(dir)) !== dir
  )
    throw Error("Expected temporary rehearsal");
  const root = path.join(dir, "copy");
  if ((await realpath(root)) !== root) throw Error("Unsafe copy");
  const inv = await inventory(root);
  if (
    inv.gaps.some((g) => ["symlink", "unreadable", "unsupported-source"].includes(g.reason)) ||
    inv.assets.length ||
    inv.outputs.length ||
    inv.unmapped.length
  )
    throw Error("Incomplete snapshot");
  for (const file of inv.sources.keys())
    if (!clean(file) || (await lstat(path.join(root, file))).nlink !== 1) throw Error("Unsafe copy");
  return inv;
}

function syntax(files) {
  for (const file of files) {
    const sf = ts.createSourceFile(file.file, file.after, ts.ScriptTarget.Latest, true);
    if (sf.parseDiagnostics.length) throw Error("Invalid migrated TSX");
  }
}

async function plan(inv, spec) {
  if (
    !spec.contract ||
    ![spec.targets, spec.scope, spec.retain, spec.scenarios].every(Array.isArray) ||
    !spec.targets?.length ||
    new Set(spec.targets).size !== spec.targets.length ||
    !spec.scope?.length ||
    !spec.retain?.length ||
    !spec.scenarios?.length
  )
    throw Error("Missing rehearsal scope");
  const r = await componentReport(inv.root, { contract: spec.contract });
  if (r.status !== "declared" || !r.selected) throw Error("Unconfirmed component contract");
  if (spec.scope.some((file) => !clean(file) || !inv.sources.has(file) || file === r.selected.file))
    throw Error("Out of scope file");
  const files = new Map(),
    consumers = [],
    unchanged = [],
    blocked = [];
  for (const id of spec.targets) {
    const s = r.sites.find((x) => x.id === id);
    if (!s || !spec.scope.includes(s.file) || !clean(s.file)) throw Error("Out of scope consumer");
    const before = inv.sources.get(s.file),
      edit = exactRemoval(r, s, before);
    if (!edit) {
      const cleanRadius =
        s.target === r.selected.id &&
        !s.dynamic.length &&
        s.standardRadius.length === 1 &&
        !s.bindings.some((b) => b.property === "border-radius");
      (cleanRadius ? unchanged : blocked).push(id);
      continue;
    }
    if (!files.has(s.file)) files.set(s.file, { file: s.file, before, edits: [] });
    files.get(s.file).edits.push(edit);
    consumers.push({ id, props: s.props, events: s.events, via: s.via, owner: s.owner });
  }
  const projected = new Map(inv.sources);
  for (const f of files.values()) {
    f.after = f.before;
    let end = f.before.length;
    for (const e of f.edits.sort((a, b) => b.offset - a.offset)) {
      if (e.offset + e.from.length > end || !f.before.startsWith(e.from, e.offset))
        throw Error("Unmatched edit");
      f.after = f.after.slice(0, e.offset) + f.after.slice(e.offset + e.from.length);
      end = e.offset;
    }
    projected.set(f.file, f.after);
  }
  const rows = [...files.values()];
  syntax(rows);
  return {
    spec,
    project: inv.project,
    source: inv.source,
    projected: digest(fingerprints({ sources: projected })),
    version: r.version,
    owner: r.selected.id,
    contractHash: digest(r.contract),
    consumers,
    files: rows,
    blocked,
    unchanged,
  };
}

function view(p) {
  return {
    owner: p.owner,
    version: p.version,
    source: p.source,
    projected: p.projected,
    contractHash: p.contractHash,
    consumers: p.consumers,
    scope: p.spec.scope,
    scenarios: p.spec.scenarios,
    retain: p.spec.retain,
    blocked: p.blocked,
    unchanged: p.unchanged,
    changes: changes(p.files),
  };
}

export async function previewRehearsal(dir, input) {
  const spec = structuredClone(input),
    inv = await inspect(dir),
    p = await plan(inv, spec);
  return { ...view(p), fingerprint: digest(p) };
}

function matrix(spec) {
  const controls = [...spec.targets, ...spec.retain];
  if (new Set(controls).size !== controls.length || controls.some((c) => typeof c !== "string" || !c))
    throw Error("Ambiguous controls");
  const keys = new Set();
  for (const scene of spec.scenarios) {
    if (
      !["light", "dark"].includes(scene.theme) ||
      typeof scene.state !== "string" ||
      !scene.state ||
      !Number.isInteger(scene.width) ||
      scene.width < 1
    )
      throw Error("Invalid scenario");
    for (const control of controls) {
      const id = digest([scene, control]);
      if (keys.has(id)) throw Error("Duplicate scenario");
      keys.add(id);
    }
  }
  for (const theme of ["light", "dark"])
    if (!spec.scenarios.some((s) => s.theme === theme && s.state === "default")) throw Error("Missing theme");
  return keys;
}

async function observe(inv, spec, capture, store) {
  const pending = matrix(spec);
  if (typeof capture !== "function") throw Error("Missing browser adapter");
  const rows = await capture(inv.root, structuredClone(spec)),
    result = [];
  for (const { scene, control, png, styles, box, name, focused, clicks } of rows) {
    const id = digest([scene, control]);
    if (
      !pending.delete(id) ||
      !Buffer.isBuffer(png) ||
      !png.length ||
      typeof name !== "string" ||
      !name.trim() ||
      typeof focused !== "boolean" ||
      !Number.isInteger(clicks) ||
      clicks < 0 ||
      typeof styles?.borderRadius !== "string" ||
      !styles.borderRadius ||
      ![box?.x, box?.y, box?.width, box?.height].every(Number.isFinite) ||
      box.width <= 0 ||
      box.height <= 0
    )
      throw Error("Invalid browser evidence");
    pixelDiff(png, png);
    const image = imageHash(png);
    await store.put(image, png);
    result.push({ id, scene, control, styles, box, name, focused, clicks, image });
  }
  if (pending.size) throw Error("Missing baseline or control");
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

async function compare(store, baseline, post) {
  return Promise.all(
    baseline.map(async (b, i) => {
      const a = post[i];
      const diff = pixelDiff(await store.load(b.image), await store.load(a.image));
      const { image: before, ...first } = b,
        { image: after, ...second } = a;
      const same = digest(first) === digest(second);
      if (diff.png) await store.put(imageHash(diff.png), diff.png);
      return {
        id: b.id,
        control: b.control,
        scene: b.scene,
        behaviorAndStyles: same,
        pixels: diff.changed,
        before,
        after,
        difference: diff.png ? imageHash(diff.png) : undefined,
        passed: same && !diff.changed,
      };
    }),
  );
}

async function guard(dir, p, progress) {
  const current = await inspect(dir);
  if (current.project !== p.project || current.source !== digest(fingerprints({ sources: progress })))
    throw Error("Source drift");
  return current;
}
async function ask(approve, action, details, signal) {
  const start = Date.now();
  signal?.throwIfAborted();
  if ((await approve?.(action, structuredClone(details), signal)) !== true || Date.now() - start > ttl)
    throw Error("Cancelled or expired");
  signal?.throwIfAborted();
  return start;
}

async function persist(journal, record) {
  if (Buffer.byteLength(JSON.stringify(record)) > 1024 * 1024) throw Error("Split batch before writing");
  await save(journal, record);
}

// The host supplies a trusted isolated renderer. No commands or browser
// scripts are taken from a manifest. The preview itself cannot be replayed
// as authorization, including after an interrupted write.
export async function componentBatch(action, dir, input, { approve, capture, signal, onProgress } = {}) {
  const inv = await inspect(dir);
  const folder = await journalDir(inv, dir);
  if (action === "prepare") {
    const { spec, fingerprint } = structuredClone(input);
    const p = await plan(inv, spec);
    if (fingerprint !== digest(p)) throw Error("Stale preview");
    if (p.blocked.length) throw Error("Unsupported or dynamic edit");
    if (!p.files.length) return { status: "unchanged", ...view(p) };
    matrix(spec);
    await ask(approve, "browser", { ...view(p), fingerprint }, signal);
    await guard(dir, p, inv.sources);
    const store = visualStore(path.join(folder, "component"));
    const baseline = await observe(inv, spec, capture, store);
    await guard(dir, p, inv.sources);
    signal?.throwIfAborted();
    const manifest = { p, baseline, created: Date.now() },
      id = digest(manifest);
    const journal = path.join(folder, id + ".json");
    await persist(journal, { manifest, status: "prepared", completed: [] });
    return { id, status: "prepared", ...view(p), baseline: baseline.map((b) => b.image) };
  }
  if (!["apply", "status", "resume", "rollback"].includes(action) || !/^[a-f0-9]{64}$/.test(input))
    throw Error("Invalid component action");
  const journal = path.join(folder, input + ".json");
  const record = JSON.parse(await readSource(folder, input + ".json"));
  const { manifest } = record;
  if (digest(manifest) !== input || manifest.p.project !== inv.project) throw Error("Stale journal");
  const { p, baseline, created } = manifest;
  const states = reconcile(inv, p);
  if (action === "status")
    return {
      id: input,
      status: states.some((s) => s.state === "conflict") ? "conflict" : record.status,
      lastStatus: record.status,
      states,
      checks: record.checks,
      comparison: record.comparison,
    };
  const reverse = action === "rollback";
  if (states.some((s) => s.state === "conflict")) throw Error("Source drift");
  if (
    action === "apply" &&
    (record.status !== "prepared" || Date.now() - created > ttl || inv.source !== p.source)
  )
    throw Error("Stale preview");
  if (action === "resume" && !["executing", "interrupted"].includes(record.status))
    throw Error("Cannot resume");
  if (reverse && record.status === "rolled-back") throw Error("Already restored");
  // Reconstruct the approved source fingerprint for any partial write.
  const originals = new Map(inv.sources);
  for (const file of p.files) {
    if (!clean(file.file) || !p.spec.scope.includes(file.file)) throw Error("Out of scope");
    originals.set(file.file, file.before);
  }
  if (!reverse && digest(fingerprints({ sources: originals })) !== p.source) throw Error("Source drift");
  const details = {
    ...view(p),
    id: input,
    states,
    changes: changes(p.files, reverse),
    baseline: baseline.map((b) => b.image),
  };
  const store = visualStore(path.join(folder, "component"));
  if (!reverse) {
    for (const b of baseline) await store.load(b.image);
    if (typeof capture !== "function") throw Error("Missing browser adapter");
    await ask(approve, "browser", details, signal);
  }
  const start = await ask(approve, action, details, signal);
  const progress = new Map(inv.sources);
  await guard(dir, p, progress);
  if (!reverse && action === "apply" && Date.now() - created > ttl) throw Error("Stale preview");
  if (!reverse) for (const b of baseline) await store.load(b.image);
  if (digest(JSON.parse(await readSource(folder, input + ".json"))) !== digest(record))
    throw Error("Journal drift");
  record.status = reverse ? "restoring" : "executing";
  record.completed = [];
  await persist(journal, record);
  try {
    for (const f of p.files) {
      await guard(dir, p, progress);
      signal?.throwIfAborted();
      if (Date.now() - start > ttl) throw Error("Expired");
      if (progress.get(f.file) === (reverse ? f.before : f.after)) continue;
      await replace(inv.root, f, reverse, signal);
      progress.set(f.file, reverse ? f.before : f.after);
      record.completed.push(f.file);
      await persist(journal, record);
      await onProgress?.(f.file);
    }
    const updated = await guard(dir, p, progress);
    if (reverse) {
      record.status = "rolled-back";
    } else {
      if (updated.source !== p.projected) throw Error("Unexpected diff");
      syntax(p.files);
      const scan = await componentReport(inv.root, { contract: p.spec.contract });
      const remaining = scan.sites.filter(
        (s) => p.spec.scope.includes(s.file) && exactRemoval(scan, s, updated.sources.get(s.file)),
      );
      if (
        scan.status !== "declared" ||
        scan.selected?.id !== p.owner ||
        digest(scan.contract) !== p.contractHash
      )
        throw Error("Contract drift");
      for (const file of p.files)
        for (const edit of file.edits) {
          const original = p.consumers.find((c) => c.id === edit.site);
          const oldOffset = Number(edit.site.slice(edit.site.lastIndexOf(":") + 1));
          const offset =
            oldOffset +
            file.edits
              .filter((e) => e.offset < oldOffset)
              .reduce((n, e) => n + e.to.length - e.from.length, 0);
          const current = scan.sites.find((s) => s.file === file.file && s.offset === offset);
          if (
            !current ||
            current.target !== p.owner ||
            current.bindings.some((b) => b.property === edit.property) ||
            digest([current.props, current.events, current.owner, current.via]) !==
              digest([original.props, original.events, original.owner, original.via])
          )
            throw Error("Consumer rescan failed");
        }
      record.checks = {
        syntax: true,
        source: true,
        consumers: true,
        remaining: remaining.map((s) => s.id),
        version: scan.version,
      };
      signal?.throwIfAborted();
      record.post = await observe(updated, p.spec, capture, store);
      record.comparison = await compare(store, baseline, record.post);
      await guard(dir, p, progress);
      signal?.throwIfAborted();
      record.status = record.comparison.every((x) => x.passed) ? "verified" : "failed";
    }
    await persist(journal, record);
    return {
      id: input,
      status: record.status,
      changes: details.changes,
      checks: record.checks,
      comparison: record.comparison,
      journal,
    };
  } catch (error) {
    record.status = reverse ? "restore-interrupted" : "interrupted";
    await persist(journal, record);
    throw error;
  }
}
