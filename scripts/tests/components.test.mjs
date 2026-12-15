import { test } from "node:test";
import assert from "node:assert/strict";
import { rm, readdir, readFile, symlink } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chat } from "../../dist/agent.js";
import { componentReport, formatComponents } from "../lib/component-ownership.mjs";
import { validateContract } from "../lib/component-registry.mjs";
import { sample, contract } from "./component-sample.mjs";
async function setup(t) {
  const project = await sample();
  t.after(() => rm(project.root, { recursive: true, force: true }));
  return project;
}
const run = (root) => componentReport(root, { contract: "contract.json" });
test("OC1 resolves package, re-export, aliases and pure forwarders without merging independent controls", async (t) => {
  const { root, put } = await setup(t);
  const r = await run(root),
    a = r.sites.find((s) => s.props.id === "follows");
  assert.equal(a.target, "lib/Button.tsx#Button");
  assert.deepEqual(a.chain, ["lib/Forward.tsx#Forward"]);
  assert.ok(a.via.includes("lib/public.ts"));
  assert.equal(r.components.find((c) => c.name === "Other").forwards, undefined);
  assert.equal(r.candidates.length, 2);
  assert.equal(r.summary.radius.independent, 1);
  assert.ok(r.gaps.some((x) => x.reason === "dynamic-import"));
  assert.ok(r.gaps.some((x) => x.reason === "unresolved-import"));
  assert.equal((await componentReport(root)).selected, undefined);
  const scoped = await componentReport(root, { scope: "pages" });
  assert.equal(scoped.candidates.length, 0);
  await put("lib/base.css", ".standard{border-radius:12px}");
  const changed = await run(root);
  assert.notEqual(changed.version, r.version);
  assert.ok(changed.standards.some((f) => f.value === "12px"));
  await symlink("lib", path.join(root, "linked"));
  await assert.rejects(componentReport(root, { scope: "linked" }));
  await assert.rejects(componentReport(root, { contract: "../contract.json" }));
});
test("contract conflicts, missing axes and invalid parts never establish an owner", async (t) => {
  const { root } = await setup(t);
  assert.throws(() => validateContract({ ...contract, parts: ["icon"] }));
  assert.throws(() => validateContract({ ...contract, version: 0 }));
  const r = await componentReport(root, {
    contract: {
      ...contract,
      axes: { ...contract.axes, size: ["md", "lg"] },
      claims: [...contract.claims, { ...contract.claims[0], owner: "other" }],
    },
  });
  assert.equal(r.status, "candidate");
  assert.ok(r.gaps.some((g) => g.reason === "contract-axis-conflict"));
  assert.ok(r.findings.some((i) => i.conflict === "root/height"));
});
test("OC2 and OC3 retain style conditions, layout boundaries, shared sites and competing declarations", async (t) => {
  const { root } = await setup(t),
    r = await run(root);
  assert.equal(r.status, "declared");
  for (const [key, n] of Object.entries(r.summary.rules)) assert.ok(n > 0, key);
  assert.equal(r.native.length, 1);
  assert.equal(r.summary.rules.C01, 1);
  assert.equal(r.summary.rules.C04, 1);
  assert.equal(r.summary.rules.C07, 1);
  assert.equal(r.summary.instances, null);
  const site = (id) => r.sites.find((s) => s.props.id === id);
  assert.deepEqual(site("follows").bindings, []);
  assert.deepEqual(
    r.sites
      .find((s) => s.bindings.some((b) => b.value.startsWith("rounded-")))
      .bindings.map((b) => b.property),
    ["border-radius"],
  );
  assert.ok(r.findings.some((i) => i.variable === "--radius" && i.rules.includes("C06")));
  assert.ok(r.findings.some((i) => i.state === "md:hover" && i.property === "padding"));
  assert.ok(r.findings.some((i) => i.value === "h-12" && i.sites.length === 2));
  assert.ok(site("conditional").bindings.some((b) => b.mode === "dark" && b.state === "hover"));
  assert.ok(site("conditional").bindings.some((b) => b.important));
  assert.equal(site("conditional").bindings.filter((b) => b.property === "background").length, 2);
  assert.ok(!site("override").bindings.some((b) => b.state === "hover"));
  assert.equal(site("unknown").prediction, "unknown");
  assert.equal(r.verification, "static");
});
test("CLI, Skill and local chat agree, do not write and do not call provider", async (t) => {
  const { root } = await setup(t);
  const snapshot = async () =>
    Promise.all(
      (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((d) => d.isFile())
        .map(async (d) => [d.name, await readFile(path.join(d.parentPath, d.name), "utf8")]),
    );
  const before = await snapshot();
  const args = ["components", root, "--owner", contract.source];
  const cli = (script) => execFileSync(process.execPath, [script, ...args, "--json"], { encoding: "utf8" });
  const report = JSON.parse(cli("dist/cli.js"));
  assert.deepEqual(report, JSON.parse(cli("scripts/govern.mjs")));
  const inputs = ["/components Button " + contract.source, "/exit"],
    log = [];
  await chat(
    {
      root,
      allowNetwork: true,
      model: "mock",
      notice: (s) => log.push(s),
      prompt: async () => inputs.shift(),
    },
    () => {},
    {
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({
        generate() {
          assert.fail("network");
        },
      }),
    },
  );
  assert.ok(log.includes(formatComponents(report)));
  assert.deepEqual(await snapshot(), before);
});
test("namespace and nested workspace resolve inside their own packages", async (t) => {
  const { root, put } = await setup(t);
  await put(
    "pages/Namespace.tsx",
    'import * as UI from "@samples/controls";export const Page=()=> <UI.Action/>',
  );
  await put("nested/pnpm-workspace.yaml", "packages: []");
  await put("nested/lib/package.json", JSON.stringify({ name: "@samples/controls", main: "./Button.tsx" }));
  await put("nested/lib/Button.tsx", "export const Button=p=><button {...p}/>;");
  await put("nested/Page.tsx", 'import {Button} from "@samples/controls";export const Page=()=> <Button/>');
  const r = await run(root);
  assert.equal(r.sites.find((s) => s.file === "pages/Namespace.tsx").target, "lib/Button.tsx#Button");
  assert.equal(r.sites.find((s) => s.file === "nested/Page.tsx").target, "nested/lib/Button.tsx#Button");
});
test("measurement evidence must identify the snapshot, source and scoped consumer", async (t) => {
  const { attachMeasurements } = await import("../lib/component-ownership.mjs");
  const { root } = await setup(t),
    r = await run(root);
  const sample = {
    site: r.sites.find((s) => s.props.id === "follows").id,
    label: "Default",
    theme: "dark",
    state: "hover",
    property: "border-radius",
    before: "8px",
    after: "12px",
  };
  const evidence = {
    schema: "governui.component-measurements/1",
    version: r.version,
    target: r.selected.id,
    samples: [sample],
  };
  assert.equal(attachMeasurements(r, evidence).measurements[0].prediction, "follows");
  assert.throws(() => attachMeasurements(r, { ...evidence, version: "old" }));
  assert.throws(() => attachMeasurements(r, { ...evidence, samples: [sample, sample] }));
  assert.throws(() => attachMeasurements(r, { ...evidence, samples: [{ ...sample, site: "outside" }] }));
});
test("ancestor variable shadowing is scoped to descendant controls", async (t) => {
  const { root, put } = await setup(t);
  await put(
    "pages/Inherited.tsx",
    `import {Action} from '@samples/controls';
 export const Page=()=> <main><div className="override"><Action id="inside"/></div><Action id="outside"/></main>`,
  );
  await put("override.css", ".override{--radius:24px}");
  const r = await run(root);
  assert.equal(r.sites.find((s) => s.props.id === "inside").prediction, "override");
  assert.equal(r.sites.find((s) => s.props.id === "outside").prediction, "follows");
});
