// Explicit local acceptance on a trusted installed checkout. Build in memory.
// Render only the shared component, never execute a business application.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { componentReport } from "../lib/component-ownership.mjs";
import { imageHash } from "../lib/visual.mjs";

const root = path.resolve(process.argv[2]),
  report = JSON.parse(readFileSync(process.argv[3], "utf8"));
const snapshot = await componentReport(root, {
  name: "Button",
  owner: "packages/components/src/components/Button.tsx",
});
assert.equal(snapshot.version, report.version, "Refresh the ownership report before measuring");
assert.equal(snapshot.selected.id, report.selected.id);
const lib = path.join(root, "packages/components"),
  app = path.join(root, "apps/canvas");
const req = createRequire(path.join(lib, "package.json"));
const { build } = createRequire(req.resolve("vite"))("esbuild");
const canvas = createRequire(path.join(app, "package.json"));
const tailwind = canvas("tailwindcss"),
  postcss = canvas("postcss");
const preset = (await import(pathToFileURL(path.join(lib, "tailwind.preset.mjs")))).default;
const source = path.join(root, report.selected.file);
const axis = (k) => [...new Set(report.standards.filter((f) => f.axis === k).map((f) => f.variant))];
const variants = axis("variant"),
  sizes = axis("size");
const entry = `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {Button} from './Button';
const app=createRoot(document.querySelector('section'));
window.show=({theme,scale,props,icon,state})=>{
 document.documentElement.dataset.theme=theme;
 document.documentElement.className=theme;
 document.documentElement.style.fontSize=scale+'px';
 const content=icon?<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path stroke="currentColor" strokeWidth="1.5" d="M2 8h12M8 2v12"/></svg>:'Create';
 flushSync(()=>app.render(<Button key={Math.random()} {...props} disabled={state==='disabled'} isLoading={state==='loading'} aria-label="Create" onClick={()=>window.hits++}>{content}</Button>));
 window.hits=0;
};`;
const bundle = await build({
  stdin: { contents: entry, resolveDir: path.dirname(source), loader: "tsx" },
  bundle: true,
  write: false,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
});
const css = (
  await postcss([
    tailwind({ presets: [preset], content: [{ raw: readFileSync(source, "utf8"), extension: "tsx" }] }),
  ]).process("@tailwind base;@tailwind utilities;", { from: undefined })
).css;
const themeCSS = ["primary", "tokens", "compat"]
  .map((f) => readFileSync(path.join(lib, "src/styles", f + ".css"), "utf8"))
  .join("\n");
const browser = await chromium.launch(),
  images = {},
  matrix = [];
try {
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width: 240, height: 82 },
      reducedMotion: "reduce",
      deviceScaleFactor: 1,
    });
    await page.route("**/*", (r) => r.abort());
    await page.setContent(
      "<style>" +
        css +
        themeCSS +
        "button:hover{--qa-hover:1}button:active{--qa-active:1}button:focus-visible{--qa-focus:1}body{background:var(--color-background-surface-primary);color:var(--color-text-primary);font-family:var(--font-ui-current),sans-serif}section{display:grid;place-items:center;height:82px;margin:auto;width:196px}*{animation:none!important;transition:none!important}</style><section></section>",
    );
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    async function measure(group, key, props, state = "default", scale = 16, icon = false) {
      await page.mouse.move(1, 1);
      await page.evaluate((input) => window.show(input), { theme, scale, props, state, icon });
      if (state === "focus-visible")
        await page.locator("section").evaluate((e) => {
          e.tabIndex = -1;
          e.focus();
        });
      if (state === "focus-visible") await page.keyboard.press("Tab");
      if (state === "hover" || state === "active") await page.locator("button").hover({ timeout: 2500 });
      if (state === "active") await page.mouse.down();
      const result = await page.evaluate(() => {
        const b = document.querySelector("button"),
          style = getComputedStyle(b);
        const styles = Object.fromEntries(
          [
            "height",
            "width",
            "minHeight",
            "paddingLeft",
            "paddingRight",
            "borderRadius",
            "borderWidth",
            "borderColor",
            "color",
            "backgroundColor",
            "opacity",
            "fontSize",
            "fontWeight",
            "lineHeight",
            "columnGap",
            "boxShadow",
            "outline",
            "fontFamily",
          ].map((k) => [k, style[k]]),
        );
        return {
          styles,
          focused: style.getPropertyValue("--qa-focus") === "1",
          active: style.getPropertyValue("--qa-active") === "1",
          hover: style.getPropertyValue("--qa-hover") === "1",
          disabled: b.disabled,
          classes: b.className,
        };
      });
      if (state === "focus-visible") assert.ok(result.focused);
      if (state === "active") assert.ok(result.active);
      if (state === "hover") assert.ok(result.hover, JSON.stringify({ key, props, result }));
      if (state === "disabled" || state === "loading") {
        assert.ok(result.disabled);
        await page.mouse.click(120, 41);
        assert.equal(await page.evaluate(() => window.hits), 0);
      }
      let image;
      if (scale === 16) {
        const png = await page.screenshot();
        image = imageHash(png);
        images[image] ??= png.toString("base64");
      }
      if (state === "active") await page.mouse.up();
      matrix.push({ group, key, props, theme, state, scale, image, ...result });
    }
    for (const variant of variants) {
      for (const atomic of [undefined, true, ...(variant === "secondary" ? [false] : [])]) {
        for (const state of ["default", "hover", "active", "focus-visible", "disabled", "loading"]) {
          await measure("variant", variant, { variant, size: "md", atomic }, state);
        }
      }
    }
    for (const size of sizes) {
      const icon = /icon|chevron|^xs$/i.test(size);
      for (const atomic of [undefined, true])
        for (const scale of [16, 20])
          await measure("size", size, { variant: "primary", size, atomic }, "default", scale, icon);
    }
    for (const props of [{ fullWidth: true }, { fullWidth: true, size: "md" }, { floating: true }])
      for (const atomic of [undefined, true])
        for (const scale of [16, 20])
          await measure("combination", JSON.stringify(props), { ...props, atomic }, "default", scale);
    await page.close();
    console.log(theme, matrix.length);
  }
  writeFileSync(
    process.argv[4],
    JSON.stringify({ version: report.version, variants, sizes, matrix, images }),
    { mode: 0o600 },
  );
} finally {
  await browser.close();
}
