import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { productMap, formatMap } from "../lib/product-map.mjs";
import { checkChanges } from "../lib/changes.mjs";
import { capabilities, planTask } from "../lib/plan.mjs";
import { discoverProject } from "../lib/sweep/init.mjs";
import { sweepRepository } from "../lib/sweep/engine.mjs";
import { applySweepFixes } from "../lib/sweep/fixer.mjs";
import { compareRatchetBaseline, createRatchetBaseline } from "../lib/sweep/ratchet.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const trace = { goal: "trace", scope: "packages/ui/Button.tsx", line: 4 };
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "govern-plan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(path.join(root, "scripts/tests/fixtures/agent"), dir, { recursive: true });
  return dir;
}

async function snapshot(repo) {
  const files = {};
  async function walk(dir) {
    for (const name of await readdir(dir)) {
      const file = path.join(dir, name);
      const info = await lstat(file);
      files[path.relative(repo, file)] = [info.mode, info.mtimeMs, info.isFile() ? await readFile(file) : null];
      if (info.isDirectory()) await walk(file);
    }
  }
  await walk(repo);
  return files;
}

test("G01 preserves init, Sweep, fix preview and ratchet on a dual-theme project", async t => {
  const repo = await fixture(t);
  const before = await snapshot(repo);
  const { spec, profile } = await discoverProject(repo);
  assert.deepEqual(profile.themes.mechanisms, [".dark"]);
  assert.equal(profile.moduleCount, 3);
  assert.ok(spec.canonicalTokens["--color-panel"].requireDark);
  assert.ok(spec.canonicalTokens["--color-overlay"].requireDark);
  spec.legacyTokens = { "bg-old-panel": { replacement: "bg-panel", tier: "T0" } };
  const report = await sweepRepository(repo, { specObject: spec });
  assert.ok(report.findings.some(f => f.file === "apps/desk/Page.tsx" && f.tier === "T0"));
  const preview = await applySweepFixes(repo, report, { write: false, tiers: ["T0"] });
  assert.equal(preview.replacementsApplied, 1);
  assert.equal(preview.diffs[0].changes[0].to, "bg-panel");
  const baseline = createRatchetBaseline(report);
  assert.equal(compareRatchetBaseline(report, baseline).passed, true);
  assert.deepEqual(await snapshot(repo), before);
  await writeFile(path.join(repo, "apps/desk/Extra.tsx"), 'export const Extra = () => <div className="bg-old-panel"/>;');
  const after = await sweepRepository(repo, { specObject: spec });
  assert.equal(compareRatchetBaseline(after, baseline).passed, false);
});

test("G02 rejects unknown actions and paths, never upgrades supplied authorization", async t => {
  const repo = await fixture(t);
  await symlink(os.tmpdir(), path.join(repo, "outside"));
  const before = await snapshot(repo);
  for (const task of [
    { goal: "write" }, { goal: "constructor" }, { goal: "changes", write: true },
    { goal: "design", authorization: ["delete"] }, { goal: "diagnose", scope: ".." },
    { goal: "establish", scope: "outside" }, { goal: "trace" }, { goal: "changes", delivery: "html" },
  ]) await assert.rejects(planTask(repo, task));
  const input = { ...trace, readOnly: true, authorization: ["source", "baseline"] };
  const first = await planTask(repo, input);
  assert.equal(first.readOnly, true);
  assert.deepEqual(await planTask(repo, JSON.parse(JSON.stringify(input))), first);
  assert.deepEqual(await snapshot(repo), before);
});

test("G03 AC02 routes all goals on one Git project without changing files or Git metadata", async t => {
  const repo = await fixture(t);
  const git = initGit(repo);
  const head = git("rev-parse", "HEAD");
  const { spec } = await discoverProject(repo);
  await writeFile(path.join(repo, "spec.json"), JSON.stringify(spec));
  const before = await snapshot(repo);
  const outputs = new Set();
  for (const [goal, contract] of Object.entries(capabilities)) {
    const plan = await planTask(repo, goal === "trace" ? trace : { goal });
    assert.deepEqual(contract.writes, []);
    assert.equal(plan.expected, contract.evidence);
    outputs.add(plan.expected);
    if (goal === "changes") assert.equal(plan.comparison.commit, head);
    if (goal === "establish") assert.equal(plan.evidence[0].modules.length, 3);
    if (goal === "migrate") assert.equal(plan.evidence[0].confirmed, false);
    if (!contract.reads.length) assert.deepEqual(plan.evidence, []);
    assert.deepEqual(await snapshot(repo), before);
  }
  assert.equal(outputs.size, 10);
  assert.equal((await planTask(repo, { goal: "changes", base: "missing" })).status, "blocked");
  assert.equal((await planTask(repo, { goal: "changes", base: head })).comparison.commit, head);
  assert.deepEqual(await snapshot(repo), before);
});

test("G03 missing and malformed inputs leave gaps, corrected spec restores planning", async t => {
  const repo = await fixture(t);
  assert.equal((await planTask(repo, { goal: "changes" })).status, "blocked");
  for (const content of [null, "{", '{"schema":"future"}']) {
    if (content) await writeFile(path.join(repo, "spec.json"), content);
    const plan = await planTask(repo, { goal: "migrate" });
    assert.equal(plan.status, "blocked");
    assert.doesNotMatch(plan.investigation.join(), /Sweep/);
  }
  const { spec } = await discoverProject(repo);
  await writeFile(path.join(repo, "spec.json"), JSON.stringify(spec));
  assert.equal((await planTask(repo, { goal: "migrate" })).status, "planned");
  const dynamic = await planTask(repo, { ...trace, scope: "apps/settings/Page.tsx", line: 3 });
  assert.equal(dynamic.status, "partial");
  const css = path.join(repo, "packages/ui/button.css");
  await writeFile(css, ".button {");
  assert.equal((await planTask(repo, trace)).status, "partial");
  await writeFile(css, ".button.primary { color: red } .button { color: blue !important }");
  assert.equal((await planTask(repo, trace)).evidence[0].value, "blue");
});

test("G04 AC01 CLI works without assets, shows cascade and theme evidence, refuses writes", async t => {
  const repo = await fixture(t);
  const tool = await mkdtemp(path.join(os.tmpdir(), "plan-cli-"));
  t.after(() => rm(tool, { recursive: true, force: true }));
  await cp(path.join(root, "scripts/lib"), path.join(tool, "lib"), { recursive: true });
  await cp(path.join(root, "scripts/govern.mjs"), path.join(tool, "govern.mjs"));
  await symlink(path.join(root, "node_modules"), path.join(tool, "node_modules"), "dir");
  const run = (task, ...args) => spawnSync(process.execPath, ["govern.mjs", "plan", repo, "--task", JSON.stringify(task), ...args], { cwd: tool, encoding: "utf8" });
  const before = await snapshot(repo);
  const summary = run(trace);
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /button.css:2 .*被覆盖/);
  assert.match(summary.stdout, /tokens.css:9 .*#aca5ff/);
  const plan = JSON.parse(run(trace, "--json").stdout);
  assert.equal(plan.status, "static");
  assert.deepEqual(plan.evidence.map(e => e.value), ["var(--color-action)", "var(--color-text)", "#5144e9", "#aca5ff"]);
  assert.equal(plan.evidence[0].selector, ".button.primary");
  assert.equal(run(trace, "--write").status, 1);
  assert.equal(run(trace, "--out", repo).status, 1);
  assert.deepEqual(await snapshot(repo), before);
});

function initGit(repo) {
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "--no-gpg-sign", "-qm", "fixture");
  return git;
}

const button = "packages/ui/Button.tsx";
const style = "packages/ui/button.css";
const desk = "apps/desk/Page.tsx";
const settings = "apps/settings/Page.tsx";

test("G05 links calls, routes and recon without promoting inferred pages to verified states", async t => {
  const repo = await fixture(t);
  await writeFile(path.join(repo, "Routes.tsx"), 'import { Desk } from "./apps/desk/Page"; export const Routes = () => <Route path="/desk" element={<Desk />} />;');
  const recon = { schemaVersion: 1, id: "desk", nodes: [{ id: "actions" }], elements: [{
    id: "save", nodeId: "actions", file: button, locator: { tag: "button" },
    opening: { steps: ["Open desk"], evidence: [{ file: desk, contains: "<Button />" }] },
  }] };
  const before = await snapshot(repo);
  const map = await productMap(repo, { recon });
  assert.equal(map.summary.pages, 2);
  assert.equal(map.summary.runtimeVerified, 0);
  const routes = map.entries.find(e => e.file === "Routes.tsx");
  assert.deepEqual(routes.routes, [{ path: "/desk", line: 1, target: desk }]);
  assert.equal(routes.calls[0].target, desk);
  const buttons = map.entries.filter(e => e.file === button);
  assert.equal(buttons.length, 1);
  assert.deepEqual(buttons[0].consumers, [desk, settings]);
  assert.deepEqual(buttons[0].elements[0].lines, [4]);
  assert.equal(map.entries.find(e => e.file === "legacy/unused.css").evidence, "directory");
  assert.ok(map.gaps.some(g => g.file === settings && g.reason === "dynamic-class"));
  const scoped = await productMap(repo, { scope: "apps/desk" });
  assert.deepEqual(scoped.entries.map(e => e.file).sort(), [desk, button, style, "packages/ui/tokens.css"].sort());
  assert.deepEqual(scoped.entries.find(e => e.file === button).consumers, [desk]);
  await assert.rejects(productMap(repo, { scope: "apps/desk", previous: map }), /Incompatible/);
  await assert.rejects(productMap(repo, { previous: { ...map, project: "other" } }), /Incompatible/);
  const same = await productMap(repo, { previous: map, recon });
  assert.deepEqual(same.delta, { added: [], removed: [], changed: [] });
  assert.doesNotMatch(formatMap(same), /Button.tsx/);
  assert.deepEqual(await snapshot(repo), before);
  await rm(path.join(repo, "Routes.tsx"));
  const delta = (await productMap(repo, { previous: map, recon })).delta;
  assert.deepEqual(delta.removed, ["Routes.tsx"]);
  assert.deepEqual(delta.changed, [desk]);
});

test("G06 separates index from worktree, untracked and historical observations, with zero writes", async t => {
  const repo = await fixture(t);
  const git = initGit(repo);
  const original = await readFile(path.join(repo, style), "utf8");
  await writeFile(path.join(repo, style), "\n" + original + ".save { color: #aabbcc; }");
  git("add", style);
  await writeFile(path.join(repo, style), "\n" + original + ".save { color: #112233; }");
  const extra = "apps/desk/New card.tsx";
  await writeFile(path.join(repo, extra), 'export const Card = () => <div className="bg-red-500 text-[#ffeedd]" />;');
  const before = await snapshot(repo);
  const staged = await checkChanges(repo, { staged: true });
  assert.equal(staged.comparison.target, "index");
  assert.deepEqual(staged.added.map(r => r.value), ["#aabbcc"]);
  assert.deepEqual(staged.direct.map(d => d.file), [style]);
  const current = await checkChanges(repo);
  assert.deepEqual(current.added.map(r => r.value).sort(), ["#112233", "#ffeedd", "bg-red-500"]);
  assert.equal(current.historical.length, 2);
  assert.equal(current.historical[0].previousLine, 1);
  assert.equal(current.historical[0].line, 2);
  assert.deepEqual(current.sharedImpact, [desk, settings, button]);
  assert.ok(current.direct.find(d => d.file === extra).untracked);
  assert.ok(current.direct.some(d => d.file === style && d.staged && d.unstaged));
  assert.ok(current.unknown.some(g => g.file === settings && g.reason === "dynamic-class"));
  const scoped = await checkChanges(repo, { scope: "apps/settings" });
  assert.deepEqual(scoped.direct.map(d => d.file), [style]);
  assert.equal(scoped.direct[0].dependency, true);
  assert.deepEqual(await snapshot(repo), before);
});

test("G06 handles missing base, explicit revision, deletion, cycles and malformed sources", async t => {
  const repo = await fixture(t);
  assert.equal((await checkChanges(repo)).status, "blocked");
  const git = initGit(repo);
  const head = git("rev-parse", "HEAD");
  await rm(path.join(repo, style));
  git("add", "-u");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "--no-gpg-sign", "-qm", "delete");
  assert.equal((await checkChanges(repo)).direct.length, 0);
  const report = await checkChanges(repo, { base: head });
  assert.deepEqual(report.sharedImpact, [desk, settings, button]);
  assert.equal(report.removed.length, 2);
  assert.ok(report.direct[0].committed && !report.direct[0].staged);
  assert.ok(report.unknown.some(g => g.reason === "unresolved-import"));
  const invalid = await checkChanges(repo, { base: "missing-ref" });
  assert.equal(invalid.status, "blocked");
  assert.equal(invalid.added.length, 0);
  await writeFile(path.join(repo, "a.ts"), 'import "./b";');
  await writeFile(path.join(repo, "b.ts"), 'import "./a";');
  await writeFile(path.join(repo, "bad.css"), ".sample { color: #fff;");
  await symlink(os.tmpdir(), path.join(repo, "outside.tsx"));
  const broken = await checkChanges(repo);
  assert.equal(broken.status, "partial");
  assert.equal(broken.added.length, 0);
  assert.ok(broken.unknown.some(g => g.file === "bad.css" && g.reason === "parse"));
  assert.ok(broken.unknown.some(g => g.file === "outside.tsx"));
  for (const command of ["changes", "map"]) {
    const run = spawnSync(process.execPath, [path.join(root, "scripts/govern.mjs"), command, repo, "--write"]);
    assert.equal(run.status, 1);
  }
});

test("G06 exact moves keep history and variable-only consumers are visible", async t => {
  const repo = await fixture(t);
  const global = "global.css";
  await writeFile(path.join(repo, global), ":root { --shared: #abcdef; }");
  await writeFile(path.join(repo, style), ".button { color: var(--shared); }");
  initGit(repo);
  await writeFile(path.join(repo, global), ":root { --shared: #111111; }");
  const impact = await checkChanges(repo, { scope: desk });
  assert.equal(impact.direct[0].file, global);
  assert.deepEqual(impact.sharedImpact, [desk, settings, button, style].sort());
  assert.deepEqual(impact.added.map(r => r.value), ["#111111"]);
  const map = await productMap(repo);
  assert.equal(map.entries.find(e => e.file === style).variableLinks[0].target, global);
  await writeFile(path.join(repo, "renamed.css"), await readFile(path.join(repo, style)));
  await rm(path.join(repo, style));
  const moved = await checkChanges(repo);
  assert.equal(moved.historical.find(r => r.file === "renamed.css").previousFile, style);
  assert.equal(moved.added.length, 1);
  assert.equal(moved.removed.length, 1);
});

test("G06 canceled net changes stay visible and unknown scopes cannot pass", async t => {
  const repo = await fixture(t);
  const git = initGit(repo);
  const original = await readFile(path.join(repo, style));
  await writeFile(path.join(repo, style), ".button { color: #ddd; }");
  git("add", style);
  await writeFile(path.join(repo, style), original);
  const result = await checkChanges(repo);
  assert.equal(result.direct[0].net, false);
  assert.ok(result.direct[0].staged && result.direct[0].unstaged);
  assert.deepEqual(result.added, []);
  assert.equal((await checkChanges(repo, { scope: "typo" })).status, "blocked");
  const cli = (...args) => spawnSync(process.execPath, [path.join(root, "scripts/govern.mjs"), "changes", repo, "--json", ...args], { encoding: "utf8" });
  const invalid = cli("--base", "missing");
  assert.equal(invalid.status, 2);
  assert.equal(JSON.parse(invalid.stdout).status, "blocked");
  const staged = cli("--staged");
  assert.equal(staged.status, 0);
  assert.equal(JSON.parse(staged.stdout).added[0].value, "#ddd");
});
