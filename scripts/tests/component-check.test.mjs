import assert from "node:assert/strict";
import test from "node:test";
import { cp, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import {
  compareComponents,
  pruneBaseline,
  componentSnapshot,
  componentProject,
  classifyLayoutSlotToken,
} from "../lib/component-check.mjs";
import { componentReport } from "../lib/component-ownership.mjs";
import { sweepRepository } from "../lib/sweep/engine.mjs";
import { SPEC_SCHEMA } from "../lib/sweep/schema.mjs";
const fixture = "scripts/tests/fixtures/component-gate";
const file = "scripts/tests/baselines/button.json";
const baseline = JSON.parse(await readFile(file));
async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(fixture, dir, { recursive: true });
  const page = path.join(dir, "Page.tsx");
  const original = await readFile(page, "utf8");
  const scan = async () =>
    componentSnapshot(
      await componentReport(dir, { contract: "contract.json", scope: "." }),
      await componentProject(dir),
    );
  const run = (code, flags = [], entry = "dist/cli.js") => {
    const p = spawnSync(
      process.execPath,
      [entry, "components", dir, "--contract", "contract.json", "--json", "--baseline", file, ...flags],
      { encoding: "utf8" },
    );
    assert.equal(p.status, code, p.stderr + p.stdout.slice(0, 350));
    return JSON.parse(p.stdout);
  };
  return { dir, page, original, scan, run };
}
test("OC6 stable line moves, duplicates, scoped exceptions, expiration and ratchet", async (t) => {
  const { page, original, scan } = await setup(t);
  await writeFile(page, "\n\n" + original);
  const moved = await scan();
  const same = compareComponents(moved, baseline);
  assert.equal(same.unchanged.length, 1);
  assert.equal(same.status, "review");
  assert.equal(same.gaps.length, 1);
  await writeFile(page, original.replace(/<Button className="[^"]+" \/>/, "$&$&$&"));
  const more = await scan();
  const grant = {
    fingerprint: baseline.findings[0].fingerprint,
    project: baseline.identity.project,
    policy: baseline.policy,
    count: 1,
    approvedBy: "UI",
    reason: "legacy",
    reviewWhen: "next release",
    expiresAt: "2027-01-01T00:00:00Z",
  };
  const until = Date.parse(grant.expiresAt);
  const live = compareComponents(more, baseline, [grant], until - 1);
  assert.equal(live.new.length, 2);
  assert.equal(live.exempt.length, 1);
  assert.equal(live.blocked.length, 1);
  assert.equal(compareComponents(more, baseline, [grant], until).blocked.length, 2);
  for (const invalid of [
    { count: 0 },
    { reason: " " },
    { expiresAt: "2026-02-31T00:00:00Z" },
    { project: "x" },
    { policy: "x" },
  ])
    assert.throws(() => compareComponents(more, baseline, [{ ...grant, ...invalid }]), /exception/);
  assert.equal(pruneBaseline(more, baseline).findings.length, 1);
  await writeFile(page, original.replace("rounded-lg", ""));
  const fixed = await scan();
  assert.equal(compareComponents(fixed, baseline).stale.length, 1);
  assert.equal(compareComponents(moved, pruneBaseline(fixed, baseline)).blocked.length, 1);
  assert.throws(() => compareComponents(moved, { ...baseline, findings: [] }), /Corrupt/);
});
test("OC6 CLI trial, enforce, refresh, malformed scan and contract drift", async (t) => {
  const { dir, page, original, run } = await setup(t);
  await writeFile(page, original.replace("rounded-lg", "hover:rounded-lg"));
  const result = run(0);
  assert.equal(result.blocked.length, 1);
  assert.equal(result.stale.length, 1);
  assert.equal(run(2, ["--enforce"], "scripts/govern.mjs").status, "violations");
  assert.equal(run(0, ["--emit-baseline"]).findings.length, 0);
  await writeFile(page, original + "\nconst broken = <Button ");
  assert.equal(run(1).status, "failed");
  await writeFile(page, original);
  const css = path.join(dir, "invalid.css");
  await writeFile(css, ".broken {");
  assert.equal(run(1).status, "failed");
  await rm(css);
  const contract = path.join(dir, "contract.json");
  const policy = JSON.parse(await readFile(contract));
  policy.states.push("disabled");
  await writeFile(contract, JSON.stringify(policy));
  assert.match(run(1).reason, /Contract changed/);
  await rm(contract);
  assert.equal(run(1).status, "failed");
});
test("OC6 review indirect, conditional and dynamic declarations separately", async (t) => {
  const { dir, page, original, scan } = await setup(t);
  await writeFile(
    page,
    original
      .replace('className="ml-auto rounded-lg"', 'className="hook"')
      .replace(
        "<Button className={styles}",
        '<Button className={styles ? "rounded-full" : "rounded-sm"} /><Button className={styles}',
      ),
  );
  await writeFile(path.join(dir, "page.css"), ".hook:hover {border-radius:10px}");
  const result = compareComponents(await scan(), baseline);
  assert.equal(result.blocked.length, 0);
  assert.ok(result.review.some((x) => x.declaration === "page.css"));
  assert.equal(result.status, "review");
});

test("OC6 nested class props do not prove root ownership violations", async (t) => {
  const { page, original, scan } = await setup(t);
  await writeFile(page, original.replace('className="ml-auto rounded-lg"', 'iconClassName="rounded-lg"'));
  const check = compareComponents(await scan(), baseline);
  assert.equal(check.unchanged.length, 0);
  assert.equal(check.blocked.length, 0);
  assert.ok(check.review.some((item) => item.classProp === "iconClassName"));
});

test("T3 AST + CSS component boundary guards catch overrides/pollution/takeovers with 0 false positives", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-t3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const writeFiles = async (files) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await import("node:fs/promises").then((fs) => fs.mkdir(path.dirname(full), { recursive: true }));
      await writeFile(full, content, "utf8");
    }
  };

  await writeFiles({
    "packages/ui/Button.css": `
      /* Owner CSS inside ownerPaths must NOT be flagged */
      .ds-wrap button { background: var(--color-surface); border-radius: 8px; }
    `,
    "src/tokens.css": `
      :root { --color-surface: #ffffff; }
      .dark { --color-surface: #111111; }
    `,
    "src/pages/BadPage.tsx": `
      import { Button, Input as DSInput } from "@acme/ui";
      import * as UI from "@acme/ui";

      export function BadPage(rest: Record<string, unknown>) {
        return (
          <div>
            <Button className="bg-red-500" />
            <DSInput style={{ color: "var(--color-surface)" }} />
            <UI.Button {...rest} />
            <Button layoutClassName="w-full shrink-0 bg-red-500 p-4 rounded-xl shadow-md text-lg opacity-50" />
          </div>
        );
      }
    `,
    "src/pages/GoodPage.tsx": `
      import { Button } from "@acme/ui";

      function LocalButton(props: any) {
        return <button {...props} />;
      }

      export function GoodPage(props: any) {
        // Comment mentioning <Button className="bg-red-500" {...props} /> must be ignored
        return (
          <div>
            {/* <Button {...props} style={{ color: "red" }} /> */}
            <Button variant="primary" />
            <Button layoutClassName="w-full shrink-0 ml-auto md:col-span-2 self-end" />
            <button className="p-4 bg-red-500" {...props}>Native</button>
            <LocalButton className="p-4" {...props}>Local</LocalButton>
          </div>
        );
      }
    `,
    "src/pages/BadPage.css": `
      .my-page button { background: var(--color-surface); }
      .my-page [data-ds-button] { border-radius: 99px; }
      button { color: var(--color-surface) !important; }
      .toolbar [aria-label="Submit"] { display: none; }
      .modal [title="关闭"] { opacity: 0.5; }
    `,
    "src/pages/GoodPage.css": `
      /* Pure layout positioning on button is allowed */
      .my-page button { margin-left: auto; width: 100%; }
      /* State/presence attributes are NOT locale copy hooks */
      .panel [aria-hidden="true"] { display: none; }
      .panel [aria-label] { cursor: pointer; }
      .panel [data-state="open"] { display: block; }
    `,
  });

  // Direct unit checks on layout token classifier
  assert.equal(classifyLayoutSlotToken("w-full").allowed, true);
  assert.equal(classifyLayoutSlotToken("shrink-0").allowed, true);
  assert.equal(classifyLayoutSlotToken("ml-auto").allowed, true);
  assert.equal(classifyLayoutSlotToken("md:col-span-2").allowed, true);
  assert.equal(classifyLayoutSlotToken("bg-red-500").allowed, false);
  assert.equal(classifyLayoutSlotToken("p-4").allowed, false);
  assert.equal(classifyLayoutSlotToken("rounded-xl").allowed, false);

  const spec = {
    schema: SPEC_SCHEMA,
    project: "t3-test",
    version: "2.0",
    tokenDefinitionFiles: ["src/tokens.css"],
    canonicalTokens: {
      "--color-surface": { property: "background", requireDark: true },
    },
    components: {
      packageEntries: ["@acme/ui"],
      forbiddenVisualProps: ["className", "style"],
      layoutProp: "layoutClassName",
      forbidSpreadBypass: true,
      ownerPaths: ["packages/ui/**"],
    },
    policies: {
      checkDarkTheme: true,
      checkTailwindPalette: false,
      checkTailwindCascade: false,
      checkComponentOverrides: true,
      checkLocaleAttrHook: true,
    },
  };

  const report = await sweepRepository(dir, { specObject: spec });
  const byRule = (ruleId) => report.findings.filter((f) => f.ruleId === ruleId);

  // True positives in BadPage.tsx
  const overrideProps = byRule("component.visual-override-prop");
  assert.equal(overrideProps.length, 3);
  assert.ok(overrideProps.every((f) => f.tier === "T0" && f.file === "src/pages/BadPage.tsx"));
  assert.ok(overrideProps.some((f) => f.value === "<Button className>"));
  assert.ok(overrideProps.some((f) => f.value === "<DSInput style>"));
  assert.ok(overrideProps.some((f) => f.value === "<UI.Button {...rest}>"));

  const slotPollutions = byRule("component.layout-slot-pollution");
  assert.equal(slotPollutions.length, 1);
  assert.equal(slotPollutions[0].tier, "T0");
  assert.equal(slotPollutions[0].file, "src/pages/BadPage.tsx");
  assert.match(slotPollutions[0].value, /bg-red-500/);
  assert.match(slotPollutions[0].value, /p-4/);
  assert.match(slotPollutions[0].value, /rounded-xl/);
  assert.match(slotPollutions[0].value, /shadow-md/);
  assert.match(slotPollutions[0].value, /text-lg/);
  assert.match(slotPollutions[0].value, /opacity-50/);
  assert.ok(!slotPollutions[0].value.includes("w-full"));
  assert.ok(!slotPollutions[0].value.includes("shrink-0"));

  // True positives in BadPage.css
  const takeovers = byRule("css.control-visual-takeover");
  assert.equal(takeovers.length, 3);
  assert.ok(takeovers.every((f) => f.tier === "T0" && f.file === "src/pages/BadPage.css"));

  const localeHooks = byRule("css.locale-attr-hook");
  assert.equal(localeHooks.length, 2);
  assert.ok(localeHooks.every((f) => f.tier === "T0" && f.file === "src/pages/BadPage.css"));
  assert.ok(localeHooks.some((f) => f.value === '[aria-label="Submit"]'));
  assert.ok(localeHooks.some((f) => f.value === '[title="关闭"]'));

  // Zero false positives in GoodPage.tsx, GoodPage.css, and packages/ui/Button.css
  assert.equal(report.findings.filter((f) => f.file === "src/pages/GoodPage.tsx").length, 0);
  assert.equal(report.findings.filter((f) => f.file === "src/pages/GoodPage.css").length, 0);
  assert.equal(report.findings.filter((f) => f.file === "packages/ui/Button.css").length, 0);
});
