import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { tailwindPlan } from "../lib/tailwind.mjs";

const options = { scope: "app", tokens: "tokens.css", preset: "preset.mjs" };
const css = String.raw`
.rounded-\[8px\] {border-radius:8px}
.rounded-card {border-radius:var(--radius-card)}
.gap-2 {gap:.5rem}
.gap-space-8 {gap:var(--space-8)}
.font-medium {font-weight:500}
.font-\[number\:var\(--font-weight-medium\)\] {font-weight:var(--font-weight-medium)}
.hover\:rounded-\[8px\]:hover {border-radius:8px}
.hover\:rounded-card:hover {border-radius:var(--radius-card)}
.bg-red-500 {background-color:red}
.text-label {color:var(--legacy-label)}
`;
async function fixture(t) {
  const repo = await mkdtemp(path.join(tmpdir(), "tailwind-plan-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(path.join(repo, "app"));
  await writeFile(
    path.join(repo, options.tokens),
    ":root{--radius-card:8px;--space-8:8px;--font-weight-medium:500}",
  );
  await writeFile(
    path.join(repo, options.preset),
    `throw Error("never execute me");
    export default {theme:{extend:{spacing:{"space-8":"var(--space-8)"},borderRadius:{card:"var(--radius-card)"}}}}`,
  );
  await writeFile(
    path.join(repo, "app/Card.tsx"),
    [
      'const button = cva("font-medium", { variants: { shape: { card: "rounded-[8px]" } } });',
      'const x = <div className={cn(`hover:rounded-[8px] ${enabled ? "gap-2" : "bg-red-500"} bg-${tone}`,',
      '  {"rounded-[8px]": open}, "text-label bg-missing")} />;',
    ].join("\n"),
  );
  return repo;
}

test("Tailwind uses actual shared bindings, preserves states, and keeps rem and color out of patches", async (t) => {
  const repo = await fixture(t);
  const r = await tailwindPlan(repo, { ...options, compiled: Readable.from([css]) });
  assert.equal(r.counts.matched, 4);
  assert.equal(r.counts["review-color"], 1);
  assert.equal(r.counts["not-in-css"], 1);
  assert.equal(r.counts.legacy, 1);
  assert.equal(r.rows.find((x) => x.value === "gap-2").status, "review-rem");
  assert.ok(r.gaps.some((x) => x.reason === "dynamic-class"));
  const cli = spawnSync(
    process.execPath,
    [
      "dist/cli.js",
      "tailwind",
      repo,
      "--scope",
      "app",
      "--preset",
      options.preset,
      "--tokens",
      options.tokens,
      "--compiled-stdin",
      "--patch",
    ],
    { input: css, encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /hover:rounded-card/);
  assert.doesNotMatch(cli.stdout, /gap-space-8/);
  const original = await readFile(path.join(repo, "app/Card.tsx"), "utf8");
  assert.ok(original.includes("font-medium"));
  const applied = spawnSync("git", ["apply", "-"], { cwd: repo, input: cli.stdout, encoding: "utf8" });
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(
    await readFile(path.join(repo, "app/Card.tsx"), "utf8"),
    original
      .replaceAll("rounded-[8px]", "rounded-card")
      .replace('"font-medium"', '"font-[number:var(--font-weight-medium)]"'),
  );
});

test("Tailwind rejects conflicting modes, mismatched selectors, absent compilation and escaping paths", async (t) => {
  const repo = await fixture(t);
  const result = await tailwindPlan(repo, {
    ...options,
    compiled: Readable.from([css.replace("card:hover", "card:active")]),
  });
  assert.equal(result.rows.find((x) => x.value.startsWith("hover:")).status, "review-rule");
  await writeFile(path.join(repo, options.tokens), ":root{--radius-card:8px}.dark{--radius-card:12px}");
  const plan = await tailwindPlan(repo, { ...options, compiled: Readable.from([css]) });
  assert.ok(!plan.rows.some((r) => r.status === "matched"));
  await assert.rejects(tailwindPlan(repo, { ...options, patch: true }));
  await assert.rejects(tailwindPlan(repo, { ...options, tokens: "../outside.css" }));
});

test("Tailwind keeps rem relative and reports duplicate utilities and missing themed classes", async (t) => {
  const repo = await fixture(t);
  await writeFile(path.join(repo, options.tokens), ":root{--space-8:8px;--space-rem-8:0.5rem}");
  await writeFile(
    path.join(repo, options.preset),
    'export default {theme:{extend:{spacing:{"space-8":"var(--space-8)","space-rem-8":"var(--space-rem-8)"}}}}',
  );
  await writeFile(
    path.join(repo, "app/Card.tsx"),
    'const x = <div className="gap-2 bg-avatar dark:bg-panel dark:bg-missing shadow-[0_2px_4px_#123456]" />',
  );
  const compiled = Readable.from([
    String.raw`
    .gap-2{gap:0.5rem}
    .gap-space-rem-8{gap:var(--space-rem-8)}
    .bg-avatar{background-color:var(--surface)}
    .bg-avatar{background-image:var(--gradient)}
    .dark\:bg-panel:is(.dark *){background:var(--surface)}
    .shadow-\[0_2px_4px_\#123456\]{box-shadow:0 2px 4px #123456}
  `,
  ]);
  const plan = await tailwindPlan(repo, { ...options, compiled });
  const lookup = (name) => plan.rows.find((row) => row.value === name);
  assert.equal(lookup("gap-2").to, "gap-space-rem-8");
  assert.equal(lookup("gap-2").status, "matched");
  assert.equal(lookup("bg-avatar").status, "ambiguous-rule");
  assert.equal(lookup("dark:bg-panel").status, "variable");
  assert.equal(lookup("dark:bg-missing").status, "not-in-css");
  assert.equal(plan.counts["review-color"], 1);
});

test("Structural roles require matching compiled rules and never produce edits", async (t) => {
  const repo = await fixture(t);
  await writeFile(
    path.join(repo, "app/Card.tsx"),
    '<div className="w-full text-center p-0 bg-transparent h-auto rounded-none z-[420] duration-300 z-[var(--missing)]" />',
  );
  const input = String.raw`
    .w-full{width:100%}.text-center{text-align:center}.p-0{padding:0px}
    .bg-transparent{background-color:transparent}.h-auto{height:45px}.rounded-none{border-radius:8px}
    .z-\[420\]{z-index:420}.duration-300{transition-duration:300ms}
  `;
  const scan = () => ({ ...options, compiled: Readable.from([input]) });
  const plan = await tailwindPlan(repo, scan());
  assert.deepEqual(plan.counts, {
    layout: 2,
    reset: 1,
    "style-keyword": 1,
    unmapped: 2,
    "review-layer": 1,
    "review-motion": 1,
    "not-in-css": 1,
  });
  assert.equal(await tailwindPlan(repo, { ...scan(), patch: true }), "");
  const uncompiled = await tailwindPlan(repo, options);
  assert.equal(uncompiled.counts.layout, undefined);
});

test("Placeholder prefixes collapse only in the same context with equivalent declarations", async (t) => {
  const repo = await fixture(t);
  await writeFile(path.join(repo, "app/Card.tsx"), '<input className="placeholder:transition-colors"/>');
  const moz = String.raw`.placeholder\:transition-colors::-moz-placeholder{-moz-transition-property:color;transition-property:color;transition-duration:150ms}`;
  const normal = String.raw`.placeholder\:transition-colors::placeholder{transition-property:color;transition-duration:150ms}`;
  const status = async (input) =>
    (await tailwindPlan(repo, { ...options, compiled: Readable.from([input]) })).rows[0].status;
  assert.equal(await status(moz + normal), "transition");
  assert.equal(await status(normal + moz), "transition");
  for (const input of [
    moz + normal + normal,
    moz.replace(":color", ":opacity") + normal,
    moz + normal.replace("150ms", "200ms"),
    moz + "@media print{" + normal + "}",
  ])
    assert.equal(await status(input), "ambiguous-rule");
});

test("Class maps, indexed literals and helper returns are inspected without patching unknown callers", async (t) => {
  const repo = await fixture(t);
  await writeFile(
    path.join(repo, "app/Card.tsx"),
    `
    const sizesClasses = {small:"rounded-[8px]",nested:{large:"bg-red-500"}} as const;
    const toneClass = {primary:"text-label"}[tone];
    const layers = {normal:{overlayClass:"z-[1000]"}};
    function variants() {return cn(active && (pressed ? "font-medium" : "gap-2"))}
  `,
  );
  const scan = () => ({ ...options, compiled: Readable.from([css + String.raw`.z-\[1000\]{z-index:1000}`]) });
  const plan = await tailwindPlan(repo, scan());
  assert.equal(plan.counts["review-context"], 2);
  assert.equal(plan.counts["review-layer"], 1);
  assert.equal(plan.counts.legacy, 1);
  assert.equal(plan.counts["review-color"], 1);
  assert.equal(await tailwindPlan(repo, { ...scan(), patch: true }), "");
});

test("Reports caret, placement, transforms and border style without treating authored dimensions as layout", async (t) => {
  const repo = await fixture(t);
  await writeFile(
    path.join(repo, "app/Card.tsx"),
    '<input className="caret-accent accent-blue-500 right-space-8 top-[12px] after:inset-0 translate-x-0 [border-style:var(--stroke-style-solid)]"/>',
  );
  const compiled = Readable.from([
    String.raw`
    .caret-accent{caret-color:var(--color-caret-accent)}
    .accent-blue-500{accent-color:blue}
    .right-space-8{right:var(--space-8)}
    .top-\[12px\]{top:12px}
    .after\:inset-0::after{content:var(--tw-content);inset:0px}
    .translate-x-0{--tw-translate-x:0px;transform:translate(var(--tw-translate-x), var(--tw-translate-y))}
    .\[border-style\:var\(--stroke-style-solid\)\]{border-style:var(--stroke-style-solid)}
  `,
  ]);
  const report = await tailwindPlan(repo, { ...options, compiled });
  assert.deepEqual(report.counts, { variable: 3, "review-color": 1, unmapped: 1, layout: 2 });
});
