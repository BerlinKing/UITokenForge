import { execFileSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolveBase } from "./plan.mjs";
import { inScope, scopePath, sourceGraph, reachable, readSource, sourceLimit, isStyle } from "./product-map.mjs";
import { scanAstFile } from "./sweep/ast-scanner.mjs";
import { scanCssFile } from "./sweep/css-scanner.mjs";
import { isTailwindPaletteColor } from "./sweep/tailwind-config.mjs";

function git(root, args, input) {
  return execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", ...args], {
    cwd: root, input, maxBuffer: 64 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_DIR: undefined, GIT_WORK_TREE: undefined },
  });
}

function supported(file) {
  return /\.(?:css|[jt]sx?|mjs|mts)$/i.test(file) &&
    !/(?:^|\/)(?:\.[^/]+|node_modules|dist|build|coverage|out|__tests__|__mocks__|fixtures|__snapshots__)\/|\.(?:test|spec|stories)\.[jt]sx?$/i.test(file);
}

// Batch only object IDs returned by Git. Never check out, stash or run repository code.
function readBlobs(root, manifest, gaps, side) {
  const sources = new Map();
  const items = [...manifest].filter(([file]) => supported(file));
  if (!items.length) return sources;
  const request = items.map(([, id]) => id + "\n").join("");
  const sizes = git(root, ["cat-file", "--batch-check=%(objectsize)"], request).toString().trim().split("\n");
  let start = 0;
  while (start < items.length) {
    const ready = [];
    let bytes = 0;
    while (start < items.length && bytes < 32 * 1024 * 1024 && ready.length < 4096) {
      const size = Number(sizes[start]);
      const [file, id] = items[start++];
      if (!Number.isSafeInteger(size) || size > sourceLimit) {
        gaps.push({ file, side, reason: "missing-or-oversize" });
        continue;
      }
      ready.push([file, id]);
      bytes += size;
    }
    if (!ready.length) continue;
    const data = git(root, ["cat-file", "--batch"], ready.map(([, id]) => id + "\n").join(""));
    let cursor = 0;
    for (const [file, id] of ready) {
      const end = data.indexOf(10, cursor);
      const [oid, type, size] = data.toString("utf8", cursor, end).split(" ");
      if (oid !== id || type !== "blob") throw new Error("Git blob unavailable");
      const text = data.toString("utf8", end + 1, end + 1 + Number(size));
      cursor = end + 2 + Number(size);
      if (text.includes("\0") || text.includes("\ufffd")) gaps.push({ file, side, reason: "binary-or-invalid-text" });
      else sources.set(file, text);
    }
  }
  return sources;
}

function observations(file, text) {
  if (text === undefined) return [];
  const css = isStyle(file);
  const scan = css ? scanCssFile(file, text, { isTokenDefFile: true }) : scanAstFile(file, text);
  const rows = [];
  function add(item, kind, value, property) {
    rows.push({ file, line: item.line, kind, value, property, context: item.selector ?? item.tagName ?? "" });
  }
  for (const color of scan.rawColors) add(color, "literal", color.value, color.cssProperty);
  for (const item of scan.tailwindClasses ?? []) {
    if (isTailwindPaletteColor(item.value)) add(item, "palette", item.raw, item.prefix);
  }
  for (const item of scan.references ?? scan.varReferences) add(item, "reference", item.name, item.cssProperty);
  for (const item of scan.definitions ?? []) {
    if (/^(?:#|(?:rgba?|hsla?|oklch|oklab|var)\()/i.test(item.value)) add(item, "binding", item.value, item.name);
  }
  return rows;
}

function compareRows(report, file, before, after) {
  const previous = new Map();
  const key = ({ kind, value, property, context }) => JSON.stringify([kind, value, property, context]);
  for (const row of observations(file, before)) {
    const id = key(row);
    if (!previous.has(id)) previous.set(id, []);
    previous.get(id).push(row);
  }
  for (const row of observations(file, after)) {
    const old = previous.get(key(row))?.shift();
    if (old) report.historical.push({ ...row, previousLine: old.line });
    else report.added.push(row);
  }
  for (const rows of previous.values()) report.removed.push(...rows);
}

// Worktree moves may appear as a deletion plus an untracked file.
function exactMoves(changed, before, after) {
  const removed = new Map(), added = new Map(), moves = new Map();
  for (const file of changed) {
    if (before.has(file) === after.has(file)) continue;
    const bucket = before.has(file) ? removed : added;
    const text = before.get(file) ?? after.get(file);
    bucket.set(text, bucket.has(text) ? null : file);
  }
  for (const [text, file] of added) {
    const from = removed.get(text);
    if (from && file && isStyle(from) === isStyle(file)) moves.set(file, from);
  }
  return moves;
}

export async function checkChanges(repository, { base = "HEAD", staged = false, scope: inputScope } = {}) {
  const root = await realpath(repository);
  const scope = scopePath(inputScope);
  const commit = resolveBase(root, base);
  const report = {
    schema: "governui.changes/1", status: "blocked", scope, comparison: { base, commit, target: staged ? "index" : "working-tree" },
    direct: [], sharedImpact: [], added: [], historical: [], removed: [], unknown: [],
    limitations: ["仅比较静态颜色和变量观察，未应用规范或验证实景", "共享影响按相对导入和同名变量推断，未验证运行时可达性"],
  };
  if (!commit) {
    report.unknown.push({ reason: "invalid-base" });
    return report;
  }
  if (git(root, ["rev-parse", "--show-prefix"]).toString().trim()) {
    report.unknown.push({ reason: "expected-git-root" });
    return report;
  }
  const list = (...args) => git(root, args).toString().split("\0").filter(Boolean);
  // --name-only can report a stat change even when a later edit restored HEAD.
  const diff = (...args) => new Set(list("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", ...args, "--")
    .map(row => row.replace(/^[^\t]+\t[^\t]+\t/, "")));
  const head = base === "HEAD" ? commit : resolveBase(root, "HEAD");
  const indexChanges = diff("--cached", commit);
  const stagedFiles = head === commit ? indexChanges : diff("--cached");
  const committed = head && head !== commit ? diff(commit, head) : new Set();
  const unstaged = staged ? new Set() : diff();
  const untracked = staged ? new Set() : new Set(list("ls-files", "--others", "--exclude-standard", "-z"));
  const net = staged ? indexChanges : diff(commit);
  const changed = new Set([...net, ...untracked]);
  const all = [...new Set([...indexChanges, ...unstaged, ...changed])].sort();
  if (!all.length && scope === ".") {
    report.status = "compared";
    return report;
  }
  const oldFiles = new Map(), index = new Map(), gaps = [];
  for (const row of list("ls-tree", "-rz", commit)) {
    const [meta, file] = splitEntry(row);
    if (meta[0].startsWith("100")) oldFiles.set(file, meta[2]);
    else gaps.push({ file, side: "before", reason: "non-regular" });
  }
  for (const row of list("ls-files", "--stage", "-z")) {
    const [meta, file] = splitEntry(row);
    if (meta[2] !== "0" || !meta[0].startsWith("100")) gaps.push({ file, side: "after", reason: "conflict-or-non-regular" });
    else index.set(file, meta[1]);
  }
  if (scope !== "." && ![...oldFiles.keys(), ...index.keys(), ...untracked].some(file => inScope(file, scope))) {
    report.unknown.push({ file: scope, reason: "unknown-scope" });
    return report;
  }
  if (!all.length) {
    report.status = "compared";
    return report;
  }
  const before = readBlobs(root, oldFiles, gaps, "before");
  const after = new Map(before);
  for (const file of changed) after.delete(file);
  if (staged) {
    const revisions = new Map([...index].filter(([file]) => changed.has(file)));
    for (const [file, text] of readBlobs(root, revisions, gaps, "after")) after.set(file, text);
  } else {
    for (const file of changed) {
      if (!supported(file)) continue;
      try {
        after.set(file, await readSource(root, file));
      } catch (error) {
        if (error.code !== "ENOENT") gaps.push({ file, side: "after", reason: "unreadable-or-oversize" });
      }
    }
  }

  const oldGraph = sourceGraph(before);
  const newGraph = sourceGraph(after, oldGraph);
  const relevant = new Set(all.filter(f => inScope(f, scope)));
  if (scope !== ".") {
    for (const graph of [oldGraph, newGraph]) {
      const roots = [...graph.nodes.keys()].filter(file => inScope(file, scope));
      for (const file of reachable(roots, graph.forward)) if (changed.has(file)) relevant.add(file);
    }
  }
  const moves = exactMoves(changed, before, after);
  const direct = all.filter(file => relevant.has(file));
  const affected = new Set(direct);
  for (const graph of [oldGraph, newGraph]) {
    for (const file of reachable(direct.filter(f => changed.has(f)), graph.reverse)) affected.add(file);
  }
  report.sharedImpact = [...affected].filter(file => !relevant.has(file)).sort();
  for (const file of direct) {
    report.direct.push({ file, previousFile: moves.get(file), committed: committed.has(file), staged: stagedFiles.has(file), unstaged: unstaged.has(file),
      untracked: untracked.has(file), net: changed.has(file), dependency: !inScope(file, scope) });
    if (!supported(file)) gaps.push({ file, reason: "unsupported-or-excluded" });
  }
  for (const [side, graph] of [["before", oldGraph], ["after", newGraph]]) {
    for (const file of affected) {
      for (const gap of graph.nodes.get(file)?.gaps ?? []) gaps.push({ file, side, ...gap });
    }
  }
  report.unknown = gaps.filter(g => affected.has(g.file));
  const nonBlocking = new Set(["dynamic-class", "dynamic-route", "dynamic-import", "unresolved-import", "alias"]);
  const blocked = new Set(report.unknown.filter(g => !nonBlocking.has(g.reason)).map(g => g.file));
  const relocated = new Set(moves.values());
  for (const file of direct) {
    if (!changed.has(file) || blocked.has(file) || relocated.has(file)) continue;
    const from = moves.get(file);
    if (from) {
      for (const row of observations(file, after.get(file))) {
        report.historical.push({ ...row, previousFile: from, previousLine: row.line });
      }
    } else compareRows(report, file, before.get(file), after.get(file));
  }
  report.status = report.unknown.length ? "partial" : "compared";
  return report;
}

function splitEntry(row) {
  const tab = row.indexOf("\t");
  return [row.slice(0, tab).split(" "), row.slice(tab + 1)];
}

export function formatChanges(r) {
  const { base, commit, target } = r.comparison;
  return [
    `${r.status} · ${base} (${commit ?? "无有效基准"}) → ${target} · ${r.scope}`,
    `直接变更 ${r.direct.length} · 间接影响 ${r.sharedImpact.length} · 未覆盖 ${r.unknown.length}`,
    ...r.direct.map(d => [d.file, ...["committed", "staged", "unstaged", "untracked", "dependency"].filter(k => d[k]), ...(d.previousFile ? ["← " + d.previousFile] : []), ...(!d.net ? ["净变化为零"] : [])].join(" · ")),
    ...r.sharedImpact.map(file => `受影响 ${file}`),
    `静态观察 · 新增 ${r.added.length} · 历史 ${r.historical.length} · 移除 ${r.removed.length}`,
    ...r.added.map(row => `+ ${row.file}:${row.line} ${row.property} ${row.value}`),
    ...r.unknown.map(g => `待查 ${g.file ?? ""}${g.line ? ":" + g.line : ""} ${g.reason}`),
    ...r.limitations,
  ].join("\n");
}
