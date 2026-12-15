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
} from "../lib/component-check.mjs";
import { componentReport } from "../lib/component-ownership.mjs";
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
