// Install exactly what a CLI user would get, outside the source checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), "govern-install-"));
const npm = (...args) =>
  execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: root, encoding: "utf8" });
const project = path.join(temp, "project");

async function snapshot(directory) {
  const hash = createHash("sha256");
  async function walk(dir) {
    for (const name of (await readdir(dir)).sort()) {
      const file = path.join(dir, name);
      const stat = await lstat(file);
      hash.update(JSON.stringify([file, stat.mode, stat.mtimeMs]));
      if (stat.isDirectory()) await walk(file);
      if (stat.isFile()) hash.update(await readFile(file));
    }
  }
  await walk(directory);
  return hash.digest("hex");
}

try {
  const prefix = path.join(temp, "install");
  const home = path.join(temp, "home");
  await mkdir(home);
  await mkdir(prefix);
  npm("pack", "--silent", "--pack-destination", temp);
  const archive = (await readdir(temp)).find((f) => f.endsWith(".tgz"));
  assert.ok(archive);
  npm(
    "install",
    "--prefix",
    prefix,
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    path.join(temp, archive),
  );
  const bin = path.join(prefix, "node_modules/.bin/govern-ui");
  const installed = path.join(prefix, "node_modules/ui-token-forge");
  for (const rel of [
    "prompts/runtime.md",
    "prompts/source.md",
    "dist/source.js",
    "scripts/lib/autonomy.mjs",
    "scripts/lib/component-check.mjs",
    "scripts/lib/static-site.mjs",
    "prompts/system.md",
    "prompts/trace-color.md",
    "SKILL.md",
    "references/routes/investigate.md",
    "references/routes/sweep-govern.md",
    "references/routes/migrate-verify.md",
    "references/routes/components-assets.md",
    "references/routes/artifacts.md",
    "references/asset-deprecation.md",
    "references/artifact-contracts.md",
    "agents/openai.yaml",
    "docs/plan.md",
    "assets/artifacts/shell.html",
    "scripts/govern.mjs",
    "scripts/batch.mjs",
    "LICENSE",
    "docs/cli.md",
  ]) {
    assert.ok((await readFile(path.join(installed, rel))).length);
  }
  assert.ok(!(await readdir(path.join(prefix, "node_modules"))).includes("playwright"));
  await cp(path.join(root, "scripts/tests/fixtures/agent"), project, { recursive: true });
  const env = { HOME: home, PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: project, env, encoding: "utf8" });
  run("git", "init", "-q");
  run("git", "add", ".");
  run(
    "git",
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--no-gpg-sign",
    "-qm",
    "fixture",
  );
  await writeFile(path.join(project, "apps/desk/new.css"), ".new {color: #123abc;}");
  const before = await snapshot(project);
  assert.match(run(bin, "--help"), /Govern UI/);
  assert.equal(
    run(bin, "--version").trim(),
    JSON.parse(await readFile(path.join(root, "package.json"))).version,
  );
  const metadata = JSON.parse(await readFile(path.join(installed, "package.json")));
  assert.equal(metadata.license, "MIT");
  assert.equal(metadata.private, true);
  assert.equal(metadata.bin["govern-ui"], "dist/cli.js");
  for (const entry of await readdir(installed, { recursive: true })) {
    assert.doesNotMatch(entry, /(^|[/\\])(tests|fixtures|\.env(?:\..*)?|\.git|\.npmrc|coverage|reports)([/\\]|$)/);
  }
  const demo = path.join(temp, "demo");
  await cp(path.join(root, "scripts/tests/fixtures/component-gate"), demo, { recursive: true });
  const demoBefore = await snapshot(demo);
  const baseline = path.join(temp, "baseline.json");
  const args = ["components", demo, "--contract", "contract.json"];
  await writeFile(baseline, run(bin, ...args, "--emit-baseline"));
  const check = JSON.parse(run(bin, ...args, "--baseline", baseline, "--enforce", "--json"));
  assert.equal(check.unchanged.length, 1);
  assert.equal(check.status, "review");
  assert.equal(await snapshot(demo), demoBefore);
  const design = JSON.parse(run(bin, "design", ".", "--json"));
  assert.equal(design.independent.length, 1);
  assert.deepEqual(
    design,
    JSON.parse(run(process.execPath, path.join(installed, "scripts/govern.mjs"), "design", ".", "--json")),
  );
  const impact = JSON.parse(run(bin, "token", ".", "--color-action", "--json"));
  assert.equal(impact.paths.length, 2);
  assert.deepEqual(
    impact,
    JSON.parse(
      run(
        process.execPath,
        path.join(installed, "scripts/govern.mjs"),
        "token",
        ".",
        "--color-action",
        "--json",
      ),
    ),
  );
  const site = path.join(temp, "migration");
  await mkdir(site);
  await writeFile(
    path.join(site, "index.html"),
    '<link rel="stylesheet" href="/app.css"><button>Save</button>',
  );
  await writeFile(path.join(site, "app.css"), ":root{--old:red;--next:red}button{color:var(--old)}");
  await mkdir(path.join(site, "src/icons"), { recursive: true });
  await writeFile(path.join(site, "src/icons/obsolete.svg"), "<svg/>");
  const initial = await snapshot(site);
  const asset = JSON.parse(run(bin, "asset", "inspect", site, "obsolete.svg"));
  assert.equal(asset.findings.action, "trial");
  for (const cmd of [[bin], [process.execPath, path.join(installed, "scripts/govern.mjs")]]) {
    assert.deepEqual(JSON.parse(run(...cmd, "asset", "inspect", site, "obsolete.svg")), asset);
    assert.throws(
      () => run(...cmd, "asset", "delete", site, "obsolete.svg", "--plan", asset.plan),
      (e) => e.status === 2 && JSON.parse(e.stdout).reason === "terminal-required",
    );
  }
  const params = [site, "--old", "--next", "--serve-port", "3000"];
  const plan = JSON.parse(run(bin, "migrate", "preview", ...params));
  assert.equal(plan.status, "preview");
  for (const cmd of [[bin], [process.execPath, path.join(installed, "scripts/govern.mjs")]]) {
    assert.deepEqual(JSON.parse(run(...cmd, "migrate", "preview", ...params)), plan);
    assert.throws(
      () => run(...cmd, "migrate", "apply", ...params, "--plan", plan.id),
      (e) => e.status === 2 && JSON.parse(e.stdout).status === "blocked",
    );
  }
  assert.equal(await snapshot(site), initial);
  const draft = JSON.parse(run(bin, "batch", "draft", ".", "--color-action"));
  assert.equal(draft.functions.length, 2);
  const input = path.join(temp, "draft.json");
  await writeFile(input, JSON.stringify(draft));
  for (const cmd of [
    [bin, "batch"],
    [process.execPath, path.join(installed, "scripts/batch.mjs")],
  ]) {
    assert.throws(
      () => run(...cmd, "apply", ".", input),
      (e) => e.status === 2 && JSON.parse(e.stdout).status === "blocked",
    );
  }
  const identity = JSON.parse(run(bin, "batch", "identity", "."));
  assert.deepEqual(
    identity,
    JSON.parse(run(process.execPath, path.join(installed, "scripts/batch.mjs"), "identity", ".")),
  );
  const map = JSON.parse(run(bin, "map", "--json"));
  assert.equal(map.summary.pages, 2);
  assert.deepEqual(
    JSON.parse(run(process.execPath, path.join(installed, "scripts/govern.mjs"), "map", ".", "--json")),
    map,
  );
  assert.equal(JSON.parse(run(bin, "changes", "--json")).added[0].value, "#123abc");
  const response = execFileSync(
    process.execPath,
    [
      "--import",
      path.join(root, "scripts/tests/mock-responses.mjs"),
      bin,
      "ask",
      "保存按钮的文字颜色来自哪里？",
      "--at",
      "packages/ui/Button.tsx:4",
      "--json",
      "--allow-network",
    ],
    {
      cwd: project,
      env: { ...env, OPENAI_MODEL: "mock-model", OPENAI_API_KEY: "mock-key" },
      encoding: "utf8",
    },
  );
  const answer = JSON.parse(response);
  const skill = JSON.parse(
    run(
      process.execPath,
      path.join(installed, "scripts/govern.mjs"),
      "plan",
      ".",
      "--task",
      JSON.stringify({ goal: "trace", scope: "packages/ui/Button.tsx", line: 4, property: "color" }),
      "--json",
    ),
  );
  assert.deepEqual(skill.evidence, answer.trace.evidence);
  assert.deepEqual(skill.limitations, answer.trace.limitations);
  assert.equal(answer.focus, "theme");
  assert.equal(answer.trace.evidence[0].value, "var(--color-action)");
  assert.equal(answer.trace.evidence[3].value, "#aca5ff");
  const { chat, askAgent } = await import(path.join(installed, "dist/agent.js"));
  const { replay } = await import(path.join(installed, "dist/provider.js"));
  const operations = [
    ["locate", { query: "保存", page: 0 }],
    ["trace_color", { property: "color" }],
    ["map", {}],
    ["preview", { token: "current" }],
  ];
  const start = Date.now();
  const result = await askAgent({
    root: project,
    question: "保存按钮文字颜色来自哪里？能否删除该 Token？",
    notice() {},
    session: {
      model: "replay",
      provider: replay([
        ...operations.map(([name, args]) => ({
          text: "",
          calls: [{ role: "call", id: name, name, arguments: JSON.stringify(args) }],
        })),
        { text: "DONE", calls: [] },
      ]),
    },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.trace.location, "packages/ui/Button.tsx:4");
  assert.equal(result.observations.at(-1).counts.functions, 2);
  assert.equal(result.observations.at(-1).counts.files, 0);
  assert.match(result.message, /dynamic-class/);
  assert.equal(await snapshot(project), before);
  console.log("CLI fixed replay ms", Date.now() - start);
  const questions = ["packages/ui/Button.tsx:4 保存按钮文字颜色？", "这次改动有什么影响？", "/exit"];
  const invoke = (name, args) => ({
    text: "",
    calls: [{ role: "call", id: name, name, arguments: JSON.stringify(args) }],
  });
  const answers = [];
  await chat(
    { root: project, model: "mock", allowNetwork: true, notice() {}, prompt: async () => questions.shift() },
    (r) => answers.push(r),
    {
      home,
      env: { OPENAI_API_KEY: "mock-key" },
      provider: () =>
        replay([
          invoke("trace_color", { property: "color" }),
          { calls: [], text: '{"focus":"source","evidence":[1]}' },
          invoke("changes", {}),
          { calls: [], text: "DONE" },
        ]),
    },
  );
  assert.equal(answers[0].trace.evidence[0].value, "var(--color-action)");
  assert.equal(answers[1].observations[0].counts.added, 1);
  assert.equal(await snapshot(project), before);
  assert.deepEqual(await readdir(home), []);
  const config = path.join(home, ".govern-ui", "config.json");
  await mkdir(path.dirname(config));
  const settings = JSON.stringify({
    version: 1,
    provider: "openai",
    endpoint: (await import(path.join(installed, "dist/provider.js"))).endpoint,
    model: "test",
    credential: "environment",
  });
  await writeFile(config, settings);
  // Exercise npm replacing an older local distribution with the current archive.
  const old = path.join(temp, "old");
  await mkdir(old);
  await writeFile(
    path.join(old, "package.json"),
    JSON.stringify({ name: "ui-token-forge", version: "0.0.1" }),
  );
  npm("pack", "--silent", "--pack-destination", temp, old);
  npm(
    "install",
    "--prefix",
    prefix,
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    path.join(temp, "ui-token-forge-0.0.1.tgz"),
  );
  assert.equal(JSON.parse(await readFile(path.join(installed, "package.json"))).version, "0.0.1");
  npm(
    "install",
    "--prefix",
    prefix,
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    path.join(temp, archive),
  );
  assert.equal(
    run(bin, "--version").trim(),
    JSON.parse(await readFile(path.join(root, "package.json"))).version,
  );
  assert.equal(await readFile(config, "utf8"), settings);
  run(bin, "config", "clear");
  await assert.rejects(readFile(config), { code: "ENOENT" });
  assert.equal(await snapshot(project), before);
  console.log(
    "Installed package passed help, version, map, changes, mocked ask, legacy parity and zero-write checks.",
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}
