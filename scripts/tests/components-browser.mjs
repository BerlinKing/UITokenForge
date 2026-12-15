import { chromium } from "playwright";
import { rm, readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { sample, contract } from "./component-sample.mjs";
import { componentReport } from "../lib/component-ownership.mjs";
import { componentHtml } from "../lib/component-report.mjs";
const { root } = await sample();
const browser = await chromium.launch();
try {
  const r = await componentReport(root, { contract }),
    page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e));
  const example = async (f) => readFile(root + "/" + f, "utf8");
  const css = (await example("lib/base.css")) + (await example("app.css"));
  const cases = {
    follows: "follows",
    independent: "independent",
    override: "override",
    unknown: "unknown",
    conditional: "override",
  };
  for (const [id, result] of Object.entries(cases))
    assert.equal(r.sites.find((s) => s.props.id === id).prediction, result);
  await page.setContent(
    "<style>" +
      css +
      '</style><button class="standard" id="follows">A</button><button class="independent" id="independent">B</button><button class="standard hook" id="override" style="border-radius:22px">C</button><button class="standard" id="unknown">D</button><div class="panel"><button class="standard hook" id="conditional">E</button></div>',
  );
  for (const dark of [false, true])
    for (const hover of [false, true]) {
      await page.evaluate((d) => document.documentElement.classList.toggle("dark", d), dark);
      await page.locator(hover ? "#conditional" : "#follows").hover();
      for (const value of ["8px", "14px"]) {
        const actual = await page.evaluate((v) => {
          document.documentElement.style.setProperty("--radius", v);
          return [...document.querySelectorAll("button")].map((el) => getComputedStyle(el).borderRadius);
        }, value);
        assert.deepEqual(actual, [value, "6px", "22px", value, dark && hover ? "18px" : value]);
      }
    }
  r.gaps.push({ reason: "</script><script>window.leak=true</script>" });
  await page.setContent(componentHtml(r));
  assert.equal(await page.evaluate(() => window.leak), undefined);
  await page.locator("#q").fill("Desk.tsx");
  await page.locator("#filter").selectOption("override");
  await page.locator("summary").first().click();
  assert.match(await page.locator("section").innerText(), /border-radius/);
  await page.getByText("迁移建议", { exact: false }).first().click();
  await page.locator("#filter").selectOption("keep");
  assert.equal(await page.locator("summary").count(), 1);
  await page.getByText("项目组件", { exact: false }).first().click();
  await page.locator("#q").fill("other.tsx");
  assert.equal(await page.locator("summary").count(), 1);
  await page.setViewportSize({ width: 390, height: 840 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log("OC4 · 2 themes × 2 states × 2 radii, static groups and offline report passed");
} finally {
  await browser.close();
  await rm(root, { recursive: true, force: true });
}
