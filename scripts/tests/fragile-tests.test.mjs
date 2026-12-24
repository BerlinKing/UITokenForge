import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { batch } from "../lib/batch.mjs";
import { formatFragileTestsTerminal, scanFragileSourceTests } from "../lib/fragile-tests.mjs";
import { formatMap, productMap } from "../lib/product-map.mjs";

async function createTempRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-fragile-tests-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

test("T7 fragile-tests detects readFileSync/?raw CSS & regex class assertions, ignores behavioral tests, and integrates into map + batch draft", async () => {
  const repo = await createTempRepo({
    "src/styles/theme.css": `
      :root { --color-action: #5144e9; }
      .legacy-btn { color: var(--color-action); }
    `,
    "src/pages/Home.tsx": `
      import "../styles/theme.css";
      export function Home() {
        return <button className="legacy-btn">Save</button>;
      }
    `,
    "src/__tests__/theme.test.ts": `
      import { readFileSync } from "node:fs";
      import { expect, it } from "vitest";

      it("keeps legacy button selector in theme.css", () => {
        const css = readFileSync("src/styles/theme.css", "utf8");
        expect(css).toMatch(/\\.legacy-btn/);
        expect(css).toContain("--color-action");
      });
    `,
    "src/__tests__/rawImport.test.ts": `
      import themeRaw from "../styles/theme.css?raw";
      import { expect, it } from "vitest";

      it("checks raw css import", () => {
        expect(themeRaw).toContain("bg-color-bg-1");
      });
    `,
    "src/__tests__/behavioral.test.tsx": `
      import { readFileSync } from "node:fs";
      import { expect, it } from "vitest";

      it("reads json fixture and checks behavioral role", () => {
        const fixture = JSON.parse(readFileSync("fixtures/user.json", "utf8"));
        expect(fixture.name).toBe("Alice");
      });
    `,
  });

  try {
    // 1. Direct scanner check
    const warnings = await scanFragileSourceTests(repo, {
      targetCssFiles: ["src/styles/theme.css"],
      targetTokens: ["--color-action"],
    });
    assert.equal(warnings.length, 2);
    assert.ok(warnings.every((w) => w.kind === "fragile-source-test"));
    assert.ok(warnings.some((w) => w.file === "src/__tests__/theme.test.ts" && w.signals.includes("readFileSync")));
    assert.ok(warnings.some((w) => w.file === "src/__tests__/rawImport.test.ts" && w.signals.includes("raw-import")));
    // Behavioral + JSON fixture test produces 0 false positives!
    assert.ok(!warnings.some((w) => w.file === "src/__tests__/behavioral.test.tsx"));
    assert.match(formatFragileTestsTerminal(warnings), /\[fragile-source-test\] src\/__tests__\/theme\.test\.ts/);

    // 2. Integrated in productMap + formatMap
    const mapped = await productMap(repo, { scope: "." });
    assert.equal(mapped.fragileSourceTests.length, 2);
    assert.equal(mapped.summary.fragileSourceTests, 2);
    assert.match(formatMap(mapped), /脆弱源码测试预警 2 项（fragile-source-test）/);

    // 3. Integrated in batch("draft", ...)
    const drafted = await batch("draft", repo, { token: "--color-action" });
    assert.ok(Array.isArray(drafted.fragileSourceTests));
    assert.equal(drafted.fragileSourceTests.length, 2);
    assert.ok(drafted.fragileSourceTests.some((w) => w.file === "src/__tests__/theme.test.ts"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
