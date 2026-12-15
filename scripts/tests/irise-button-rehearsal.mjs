// Explicit, project-specific acceptance. Run against a trusted local checkout
// with its installed React, Tailwind and Vite dependencies. No dev server.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import ts from "typescript";
import { chromium } from "playwright";
import { digest } from "../lib/coverage.mjs";
import { componentComparison } from "../lib/component-comparison.mjs";
import { componentReport } from "../lib/component-ownership.mjs";
import { createRehearsal, previewRehearsal, componentBatch } from "../lib/component-batch.mjs";

const ir = path.resolve(process.argv[2]),
  lib = "packages/components",
  src = lib + "/src",
  owner = src + "/components/Button.tsx";
const pages = ["all-projects/AllProjectsPage", "all-skills/AllSkillsPage"].map(
  (p) => "apps/canvas/src/components/" + p + ".tsx",
);
const icon = "packages/react-icons/src/icons/ChevronLeftIcon.tsx";
const files = [
  ...pages,
  owner,
  src + "/lib/utils.ts",
  src + "/index.ts",
  lib + "/package.json",
  icon,
  lib + "/tailwind.preset.mjs",
  src + "/styles/primary.css",
  src + "/styles/tokens.css",
];
const original = () => files.map((f) => digest(readFileSync(path.join(ir, f), "utf8")));
const before = original();
const dir = await createRehearsal(ir, files),
  root = path.join(dir, "copy");
console.log("Rehearsal", dir);
const read = (f) => readFileSync(path.join(root, f), "utf8");
const contract = {
  schema: "governui.component/1",
  version: 1,
  id: "pilot.Button",
  name: "Button",
  layer: "L2",
  origin: "O4 isolated ghost/icon trial",
  source: owner,
  parts: ["root"],
  styles: [],
  states: ["default", "hover", "focus-visible", "active"],
  axes: {},
  combinations: [],
  claims: [{ part: "root", owner: "pilot.Button", owned: ["border-radius"], layout: ["margin"] }],
};
const scan = await componentReport(root, { contract });
const targets = pages.map(
  (file) =>
    scan.sites.find((s) => s.file === file && s.props.size === "icon" && s.props.variant === "ghost")?.id,
);
const scenarios = ["light", "dark"].flatMap((theme) =>
  [390, 1280].flatMap((width) => contract.states.map((state) => ({ theme, width, state }))),
);
const spec = { contract, scope: pages, targets, retain: ["retained"], scenarios };
const preview = await previewRehearsal(dir, spec);
console.log("Preview", preview.changes, preview.blocked);
assert.equal(preview.changes.length, 2);
assert.ok(preview.changes.every((e) => pages.includes(e.file) && e.from === " rounded-full" && e.to === ""));
assert.deepEqual(preview.blocked, []);
const req = createRequire(path.join(ir, lib, "package.json"));
const { build } = createRequire(req.resolve("vite"))("esbuild");
const canvas = createRequire(path.join(ir, "apps/canvas/package.json"));
const tailwind = canvas("tailwindcss"),
  postcss = canvas("postcss");
const preset = (await import(pathToFileURL(path.join(root, lib, "tailwind.preset.mjs")))).default;

function extract(file) {
  const sf = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const items = [];
  function visit(n) {
    if (ts.isJsxElement(n) && n.openingElement.tagName.getText(sf) === "Button") items.push(n.getText(sf));
    ts.forEachChild(n, visit);
  }
  visit(sf);
  assert.equal(items.length, 1);
  assert.match(items[0], /onClick=\{handleBack\}/);
  assert.match(items[0], /backToDashboardAriaLabel/);
  return items[0];
}
const browser = await chromium.launch();
let round = 0;
async function capture(copy, request) {
  assert.equal(copy, root);
  const fixture = `import React from 'react';import {createRoot} from 'react-dom/client';
 import {Button} from './${owner}';import {ChevronLeftIcon} from './${icon}';
 const I18n={t:key=>key.endsWith("backToDashboardAriaLabel")?"返回工作台":"unexpected"};
 const handleBack=()=>window.calls++;
 window.calls=0;
 createRoot(document.getElementById("root")).render(<main>
 ${pages.map(extract).join("\n")}
 <Button type="button" size="md" variant="primary" onClick={handleBack}>保留按钮</Button>
 </main>);`;
  const output = await build({
    stdin: { contents: fixture, loader: "tsx", resolveDir: copy },
    nodePaths: [path.join(ir, lib, "node_modules")],
    write: false,
    bundle: true,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const css = (
    await postcss([
      tailwind({ presets: [preset], content: [{ raw: fixture + read(owner), extension: "tsx" }] }),
    ]).process("@tailwind base;@tailwind utilities;", { from: undefined })
  ).css;
  const page = await browser.newPage({ reducedMotion: "reduce", deviceScaleFactor: 1 });
  try {
    await page.route("**/*", (r) => r.abort());
    await page.setContent(
      "<style>" +
        css +
        read(src + "/styles/primary.css") +
        read(src + "/styles/tokens.css") +
        'main{display:flex;gap:28px;padding:28px;background:var(--color-background-surface-primary);color:var(--color-text-primary)}*{transition:none!important;animation:none!important}</style><div id="root"></div>',
    );
    await page.addScriptTag({ content: output.outputFiles[0].text });
    await page.waitForSelector("button");
    assert.equal(await page.getByRole("button", { name: "返回工作台", exact: true }).count(), 2);
    const controls = [...request.targets, ...request.retain],
      rows = [];
    for (const scene of request.scenarios) {
      await page.setViewportSize({ width: scene.width, height: 240 });
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        document.documentElement.className = t;
      }, scene.theme);
      for (const [i, control] of controls.entries()) {
        const el = page.locator("button").nth(i);
        await page.mouse.move(2, 2);
        await page.evaluate(() => {
          document.activeElement.blur();
          window.calls = 0;
        });
        if (scene.state === "hover" || scene.state === "active") await el.hover();
        if (scene.state === "active") await page.mouse.down();
        if (scene.state === "focus-visible") {
          await el.focus();
          await page.keyboard.press("Tab");
          await page.keyboard.press("Shift+Tab");
          assert.ok(await el.evaluate((e) => e.matches(":focus-visible")));
        }
        const snapshot = await el.evaluate((e) => {
          const style = getComputedStyle(e);
          return {
            name: e.getAttribute("aria-label") ?? e.textContent,
            focused: e === document.activeElement,
            styles: Object.fromEntries(
              [
                "borderRadius",
                "width",
                "height",
                "padding",
                "color",
                "backgroundColor",
                "boxShadow",
                "fontSize",
                "outline",
                "opacity",
                "transform",
              ].map((k) => [k, style[k]]),
            ),
          };
        });
        if (i < 2) assert.equal(snapshot.styles.borderRadius, "9999px");
        const box = await el.boundingBox();
        const png = await page.screenshot({
          clip: { x: box.x - 6, y: box.y - 6, width: box.width + 12, height: box.height + 12 },
        });
        if (scene.state === "active") await page.mouse.up();
        else if (scene.state === "focus-visible") await page.keyboard.press("Enter");
        else await el.click();
        const clicks = await page.evaluate(() => window.calls);
        assert.equal(clicks, 1);
        rows.push({ ...snapshot, control, scene, box, png, clicks });
      }
    }
    console.log("Chromium", ++round, rows.length);
    return rows;
  } finally {
    await page.close();
  }
}
try {
  const approve = async (kind, details) =>
    ["browser", "apply", "rollback", "resume"].includes(kind) &&
    details.changes.length === 2 &&
    details.changes.every(
      (e) =>
        pages.includes(e.file) &&
        (kind === "rollback"
          ? e.to === " rounded-full" && e.from === ""
          : e.from === " rounded-full" && e.to === ""),
    );
  const opts = { approve, capture };
  const prepared = await componentBatch("prepare", dir, { spec, fingerprint: preview.fingerprint }, opts);
  const { id } = prepared;
  console.log("Journal ID", id);
  await assert.rejects(
    componentBatch("apply", dir, id, {
      ...opts,
      onProgress: () => {
        throw Error("power loss");
      },
    }),
    /power loss/,
  );
  const partial = await componentBatch("status", dir, id);
  assert.deepEqual(
    partial.states.map((x) => x.state),
    ["after", "before"],
  );
  const applied = await componentBatch("resume", dir, id, opts);
  assert.equal(applied.status, "verified");
  assert.equal(applied.comparison.length, 48);
  const again = await previewRehearsal(dir, spec);
  assert.equal(again.changes.length, 0);
  assert.deepEqual(again.blocked, []);
  assert.deepEqual(again.unchanged, targets);
  const modified = path.join(root, pages[0]),
    saved = read(pages[0]);
  await writeFile(modified, saved + "\n// simulated manual edit\n");
  await assert.rejects(componentBatch("rollback", dir, id, opts), /drift/);
  assert.ok(read(pages[0]).endsWith("// simulated manual edit\n"));
  await writeFile(modified, saved);
  const restored = await componentBatch("rollback", dir, id, opts);
  assert.equal(restored.status, "rolled-back");
  assert.deepEqual(
    files.map((f) => digest(read(f))),
    before,
  );
  assert.deepEqual(original(), before);
  const record = JSON.parse(await readFile(applied.journal, "utf8"));
  const html = await componentComparison(applied.journal);
  await writeFile(path.join(dir, "comparison.html"), html, { mode: 0o600 });
  const evidencePage = await browser.newPage({ viewport: { width: 390, height: 840 } });
  await evidencePage.setContent(html);
  assert.equal(await evidencePage.locator("details").count(), 48);
  await evidencePage.locator("summary").first().click();
  assert.equal(
    await evidencePage
      .locator("img")
      .evaluateAll((images) => images.filter((i) => i.naturalWidth === 0).length),
    0,
  );
  assert.ok(await evidencePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await evidencePage.close();
  const report = {
    id,
    source: preview.source,
    preview,
    partial,
    applied,
    again,
    manualEditProtected: true,
    restored,
    baseline: record.manifest.baseline,
    post: record.post,
  };
  await writeFile(path.join(dir, "acceptance.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log("OC5 PASS", applied.status, restored.status, applied.checks);
} finally {
  await browser.close();
}
