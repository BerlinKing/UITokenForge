import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { coverage, checklist, inventory, trace, digest, review } from "../lib/coverage.mjs";
import { historyMatch } from "../lib/sweep/schema.mjs";
import { exactEdit } from "../lib/sweep/fixer.mjs";

test("aliases and shared callers survive missing pages, conditions and permission gaps", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "map-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, "style.css"),
    ":root{--action:red;--alias:var(--action)}.btn{color:var(--alias)}",
  );
  await writeFile(path.join(root, "Button.tsx"), 'import "./style.css"; export default ()=> <button/>');
  for (const page of ["Home", "Modal"])
    await writeFile(
      path.join(root, page + ".tsx"),
      'import Button from "./Button";\nexport default ()=> <Button/>',
    );
  const inv = await inventory(root),
    links = trace(inv, "--action");
  assert.equal(links.definitions.length, 2);
  const calls = links.usages.filter((u) => !u.alias);
  assert.equal(calls.length, 2);
  const m = {
    token: "--action",
    functions: calls.map(({ call, offset }) => ({
      page: call.file,
      module: "editor",
      feature: "save",
      states: Object.values(checklist)
        .flat()
        .map((state) => ({
          id: call.file + state,
          state,
          ...(state === "dialog"
            ? {
                condition: "signed in",
                file: call.file,
                line: 2,
                anchor: "<Button",
                reason: "login blocked",
                ref: "style.css",
                offset,
              }
            : { na: true, basis: "test fixture contract", reason: "excluded by fixture" }),
        })),
    })),
  };
  const report = () => coverage(inv, m);
  assert.deepEqual(report().errors, []);
  assert.equal(report().counts.yellow, 2);
  assert.equal(report().unowned.length, 0);
  m.functions.pop();
  assert.equal(report().unowned.length, 1);
  const states = m.functions[0].states;
  states[0].line = 33;
  assert.equal(report().counts.red, 1);
  states.pop();
  states.push(states[2]);
  delete states[1].basis;
  assert.equal(report().errors.length, 3);
  assert.equal(report().rate, null);
  const spec = {
    schema: "uitokenforge.spec/2",
    project: inv.project,
    version: "1",
    canonicalTokens: { "--action": { property: "any", role: "primary" } },
    legacyTokens: { "--alias": { replacement: "--action", tier: "T0", role: "primary" } },
  };
  const input = {
    schema: "governui.batch/1",
    project: inv.project,
    source: inv.source,
    spec,
    origin: "shared CSS",
    confirmed: digest(spec),
  };
  assert.deepEqual(review(inv, input).errors, []);
  assert.equal(review(inv, input).rules.length, 1);
  assert.ok(review(inv, { ...input, source: "old" }).errors.length);
  assert.ok(review(inv, { ...input, project: "foreign" }).errors.length);
  assert.ok(review(inv, { ...input, framework: { schema: "unknown" } }).errors.length);
  spec.version = "2";
  assert.ok(review(inv, input).errors.length);
});
test("history requires one exact, current, uncancelled contextual record", () => {
  const f = { file: "a.css", line: 1, ruleId: "text", value: "white" };
  const context = {
    ...f,
    column: 2,
    role: "dialog",
    state: "open",
    property: "color",
    theme: "dark",
    project: "repo",
    source: "abc",
    specVersion: "1",
    specHash: "def",
  };
  const record = { id: "d", context, match: "white" };
  const registry = { project: "repo", decisions: [record], exceptions: [] };
  assert.equal(historyMatch(registry, f, context).decision, record);
  for (const change of [
    { role: "button" },
    { theme: "light" },
    { specHash: "changed" },
    { project: "another" },
  ])
    assert.ok(!historyMatch(registry, f, { ...context, ...change }).decision);
  registry.exceptions.push({ context, values: ["white"] });
  assert.ok(!historyMatch(registry, f, context).decision);
  registry.exceptions[0].cancelled = true;
  assert.equal(historyMatch(registry, f, context).decision, record);
  record.expiresAt = "2020-01-01";
  assert.ok(!historyMatch(registry, f, context).decision);
});
test("exact occurrences skip comments, strings, prefixes, variants and dynamic JSX", () => {
  const css = "/*var(--a)*/.a{color:var(--a);border:var(--ab);background:var(--a)}";
  const match = (text, offset, from = "--a", to = "--b") =>
    exactEdit(from === "--a" ? "a.css" : "a.tsx", text, { offset, from, to });
  assert.ok(!match(css, css.indexOf("--a")));
  assert.ok(!match(css, css.indexOf("--ab")));
  assert.ok(match(css, css.lastIndexOf("--a")));
  const jsx = '<b className="bg-a hover:bg-a bg-ab" />';
  assert.ok(match(jsx, jsx.indexOf("bg-a"), "bg-a", "bg-b"));
  assert.ok(!match(jsx, jsx.lastIndexOf("bg-a"), "bg-a", "bg-b"));
  assert.ok(!match(jsx, jsx.indexOf("hover"), "hover:bg-a", "bg-b"));
  const dyn = '<b className={"bg-a"+x}/>';
  assert.ok(!match(dyn, dyn.indexOf("bg-a"), "bg-a", "bg-b"));
});

test("project checks are individually authorized and stop on failure", async (t) => {
  const { engineering } = await import("../lib/engineering.mjs");
  const root = await mkdtemp(path.join(tmpdir(), "checks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: "node -v", build: 'node -e "process.exit(1)"' } }),
  );
  const inv = await inventory(root);
  await assert.rejects(engineering(inv, ["other"], () => {}));
  const prompts = [];
  const result = await engineering(inv, ["test", "build", "type-check"], async (_, d) =>
    prompts.push(d.name),
  );
  assert.deepEqual(prompts, ["test", "build"]);
  assert.deepEqual(
    result.map((r) => r.status),
    ["passed", "failed"],
  );
});

test("confirmed editor bindings, locked changes and exact utility decisions", async (t) => {
  const { plan } = await import("../lib/batch.mjs");
  const root = await mkdtemp(path.join(tmpdir(), "utility-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = "Save.tsx",
    code = '<button className="hover:bg-old hover:bg-old-dark"/>';
  await writeFile(path.join(root, file), code);
  await writeFile(path.join(root, "tokens.css"), ":root{--old:red;--new:red}");
  const inv = await inventory(root);
  const row = { name: "--new", semantic: "primary action" };
  const framework = {
    schema: "governui.framework/2",
    project: inv.project,
    baseline: "shared",
    authorization: "framework-only-no-code-writes",
    confirmation: { revision: 1, confirmedAt: "2026-01-01", categoryVersions: [{ id: "color", version: 1 }] },
    categories: [{ id: "color", version: 1, locked: true, history: [{ rows: [row] }], rows: [row] }],
  };
  const spec = {
    schema: "uitokenforge.spec/2",
    project: inv.project,
    version: "2",
    frameworkBaseline: "shared",
    canonicalTokens: { "--new": { role: "cta", property: "background", frameworkHash: digest(row) } },
    tailwindAllowedKeys: ["hover:bg-new"],
    legacyTokens: {
      "hover:bg-old": { tier: "T0", replacement: "hover:bg-new", token: "--new", role: "cta" },
    },
  };
  const offset = code.indexOf("hover:");
  const states = Object.values(checklist)
    .flat()
    .map((state) => ({
      id: state,
      state,
      reason: "fixture",
      ...(["light", "dark"].includes(state)
        ? {
            file,
            ref: file,
            offset,
            line: 1,
            anchor: "<button",
            theme: state,
            condition: "hover",
            token: "--old",
            target: "--new",
            role: "cta",
            property: "background-color",
          }
        : { na: true, basis: "fixture" }),
    }));
  const m = {
    schema: "governui.batch/1",
    project: inv.project,
    source: inv.source,
    token: "--old",
    framework,
    spec,
    origin: "B",
    confirmed: digest(spec),
    functions: [{ page: "home", module: "header", feature: "save", states }],
    edits: [{ file, offset, from: "hover:bg-old", to: "hover:bg-new", role: "cta", visual: "unchanged" }],
  };
  const scope = review(inv, m).cards[0].scope;
  m.decisions = { [scope]: { choice: "change", reason: "approved semantics" } };
  const p = plan(inv, m);
  assert.deepEqual(p.blocks, []);
  assert.equal(p.files[0].after, code.replace("hover:bg-old", "hover:bg-new"));
  m.decisions[scope].choice = "keep";
  assert.equal(plan(inv, m).files.length, 0);
  m.previous = { ...spec, canonicalTokens: { "--new": { property: "text", locked: true } } };
  assert.ok(plan(inv, m).blocks.includes("locked token --new"));
  framework.project = "other";
  assert.ok(plan(inv, m).blocks.includes("unconfirmed framework"));
  framework.categories[0].version++;
  assert.ok(plan(inv, m).blocks.includes("stale category color"));
});
