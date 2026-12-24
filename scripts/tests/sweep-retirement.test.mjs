import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sweepRepository } from "../lib/sweep/engine.mjs";
import { formatHtmlDashboard, formatMarkdownReport, formatTerminalReport } from "../lib/sweep/format.mjs";
import { discoverProject, formatInitTerminal } from "../lib/sweep/init.mjs";
import { compareRatchetBaseline, createRatchetBaseline } from "../lib/sweep/ratchet.mjs";
import { REGISTRY_SCHEMA, SPEC_SCHEMA, validateSpec } from "../lib/sweep/schema.mjs";

async function createTempRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-retire-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

test("T2 schema validation accepts valid retiredTokens & frozenStylesheets and rejects malformed entries", () => {
  const valid = validateSpec({
    schema: SPEC_SCHEMA,
    project: "demo",
    retiredTokens: ["--old-bg", "bg-legacy-1"],
    frozenStylesheets: [
      {
        path: "src/styles/legacy.css",
        allowedImporters: ["src/App.tsx"],
        maxLines: 500,
        forbidNewControlSelectors: true,
      },
    ],
  });
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.spec.retiredTokens, ["--old-bg", "bg-legacy-1"]);
  assert.equal(valid.spec.frozenStylesheets.length, 1);
  assert.equal(valid.spec.frozenStylesheets[0].maxLines, 500);

  const invalid = validateSpec({
    schema: SPEC_SCHEMA,
    project: "demo",
    retiredTokens: [123],
    frozenStylesheets: [{ path: "", allowedImporters: "not-array", maxLines: -5 }],
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.length >= 2);
});

test("T2 retiredTokens blocks resurrection in CSS, TSX, and Tailwind config and cannot be exempted by registry or ratchet", async () => {
  const repo = await createTempRepo({
    "tailwind.config.ts": `
      // Comment mentioning --old-bg must be ignored
      export default {
        theme: {
          extend: {
            colors: {
              "legacy-card": "var(--old-surface)",
              "surface-primary": "var(--color-surface-primary)",
            },
          },
        },
      };
    `,
    "src/tokens.css": `
      :root {
        --color-surface-primary: #ffffff;
        --old-surface: #eeeeee;
      }
      .dark {
        --color-surface-primary: #111111;
      }
    `,
    "src/App.css": `
      .box {
        background: var(--old-bg);
      }
    `,
    "src/App.tsx": `
      export function App() {
        return <div className="bg-legacy-card legacy-shadow-v1" style={{ color: "var(--old-text)" }} />;
      }
    `,
  });

  try {
    const spec = {
      schema: SPEC_SCHEMA,
      project: "retire-test",
      version: "2.0",
      tokenDefinitionFiles: ["src/tokens.css"],
      tailwindConfigFiles: ["tailwind.config.ts"],
      canonicalTokens: {
        "--color-surface-primary": { property: "background", requireDark: true },
      },
      retiredTokens: ["--old-bg", "--old-surface", "--old-text", "legacy-shadow-v1", "bg-legacy-card"],
      policies: {
        checkDarkTheme: true,
        checkTailwindPalette: false,
      },
    };

    // Even if registry tries to exempt retired tokens, they MUST remain unexemptable P0!
    const registry = {
      schema: REGISTRY_SCHEMA,
      project: "retire-test",
      exceptions: [
        {
          id: "try-exempt-retired",
          paths: ["**"],
          ruleIds: ["token.retired-resurrection"],
          reason: "Should NOT suppress retired tokens",
        },
      ],
    };

    const report = await sweepRepository(repo, { specObject: spec, registryObject: registry });
    const retired = report.findings.filter((f) => f.ruleId === "token.retired-resurrection");

    assert.ok(retired.every((f) => f.tier === "P0" && f.unexemptable === true));
    // Caught in tailwind.config.ts (only actual string, not comment --old-bg)
    assert.ok(retired.some((f) => f.file === "tailwind.config.ts" && f.value === "--old-surface"));
    assert.ok(!retired.some((f) => f.file === "tailwind.config.ts" && f.value === "--old-bg"));
    // Caught in tokens.css definition (even though it's a tokenDefinitionFile)
    assert.ok(retired.some((f) => f.file === "src/tokens.css" && f.value === "--old-surface"));
    // Caught in App.css var reference
    assert.ok(retired.some((f) => f.file === "src/App.css" && f.value === "--old-bg"));
    // Caught in App.tsx: non-color retired class, color retired class, inline style var
    assert.ok(retired.some((f) => f.file === "src/App.tsx" && f.value === "legacy-shadow-v1"));
    assert.ok(retired.some((f) => f.file === "src/App.tsx" && f.value === "bg-legacy-card"));
    assert.ok(retired.some((f) => f.file === "src/App.tsx" && f.value === "--old-text"));
    // Registry exception did NOT suppress any retired token finding
    assert.equal(report.suppressedByRegistry.filter((f) => f.ruleId === "token.retired-resurrection").length, 0);

    // Ratchet baseline CANNOT grandfather retired token resurrections
    const baseline = createRatchetBaseline(report);
    const ratchetCheck = compareRatchetBaseline(report, baseline);
    assert.equal(ratchetCheck.passed, false);
    assert.ok(ratchetCheck.violations.some((v) => v.type === "retired-token-resurrection"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("T2 frozenStylesheets enforces allowlist, monotonic shrink, maxLines, forbidNewControlSelectors, and clean deletion", async () => {
  const repo = await createTempRepo({
    "src/styles/legacy.css": [
      ".legacy-layout { display: flex; }",
      ".legacy-gap { gap: 8px; }",
      ".legacy-box { margin: 4px; }",
    ].join("\n") + "\n",
    "src/App.tsx": `
      import "./styles/legacy.css";
      export const App = () => <div className="legacy-layout" />;
    `,
    "src/OldPage.tsx": `
      import "./styles/legacy.css";
      export const OldPage = () => <div className="legacy-box" />;
    `,
    "src/NewFeature.tsx": `
      export const NewFeature = () => <div />;
    `,
  });

  try {
    const baseSpec = {
      schema: SPEC_SCHEMA,
      project: "frozen-test",
      version: "2.0",
      retiredTokens: ["--retired-v1"],
      frozenStylesheets: [
        {
          path: "src/styles/legacy.css",
          allowedImporters: ["src/App.tsx", "src/OldPage.tsx"],
          maxLines: 5,
          forbidNewControlSelectors: true,
        },
      ],
      policies: {
        checkDarkTheme: false,
        checkTailwindPalette: false,
      },
    };

    // 1. Clean initial state: both allowed importers import legacy.css, under maxLines, no control selectors
    const initialReport = await sweepRepository(repo, { specObject: baseSpec });
    assert.equal(initialReport.totals.total, 0);
    assert.equal(initialReport.governance.retiredTokensCount, 1);
    assert.equal(initialReport.governance.frozenStylesheetsCount, 1);
    assert.equal(initialReport.governance.totalFrozenRemainingImporters, 2);

    // Reports & init output surface retirement locks
    assert.match(formatTerminalReport(initialReport), /Retirement Locks: 1 retired tokens guarded.*1 frozen stylesheets \(2 remaining importers\)/);
    assert.match(formatMarkdownReport(initialReport), /## Frozen Stylesheets/);
    assert.match(formatHtmlDashboard(initialReport), /Retired tokens guarded: 1/);

    const discovery = await discoverProject(repo);
    assert.match(formatInitTerminal(discovery), /Retirement locks:/);

    const baseline = createRatchetBaseline(initialReport);
    assert.equal(compareRatchetBaseline(initialReport, baseline).passed, true);

    // 2. Unauthorized new importer -> P0 block (even if registry tries to exempt it)
    await writeFile(
      path.join(repo, "src/NewFeature.tsx"),
      `import "./styles/legacy.css";\nexport const NewFeature = () => <div />;\n`,
      "utf8"
    );
    const unauthReport = await sweepRepository(repo, {
      specObject: baseSpec,
      registryObject: {
        schema: REGISTRY_SCHEMA,
        project: "frozen-test",
        exceptions: [{ id: "no-bypass", paths: ["**"], ruleIds: ["stylesheet.frozen-unauthorized-import"], reason: "try" }],
      },
    });
    assert.ok(unauthReport.findings.some((f) => f.tier === "P0" && f.ruleId === "stylesheet.frozen-unauthorized-import" && f.file === "src/NewFeature.tsx"));
    const unauthRatchet = compareRatchetBaseline(unauthReport, baseline);
    assert.equal(unauthRatchet.passed, false);
    assert.ok(unauthRatchet.violations.some((v) => v.type === "frozen-unauthorized-import"));

    // Expanding allowedImporters in spec to sneak in NewFeature.tsx MUST fail ratchet!
    const expandedSpec = {
      ...baseSpec,
      frozenStylesheets: [
        {
          ...baseSpec.frozenStylesheets[0],
          allowedImporters: ["src/App.tsx", "src/OldPage.tsx", "src/NewFeature.tsx"],
        },
      ],
    };
    const expandedReport = await sweepRepository(repo, { specObject: expandedSpec });
    const expandedRatchet = compareRatchetBaseline(expandedReport, baseline);
    assert.equal(expandedRatchet.passed, false);
    assert.ok(expandedRatchet.violations.some((v) => v.type === "frozen-allowlist-expanded"));

    // Revert NewFeature.tsx
    await writeFile(path.join(repo, "src/NewFeature.tsx"), `export const NewFeature = () => <div />;\n`, "utf8");

    // 3. Exceeding maxLines & adding a control visual override selector -> P0 + ratchet fail
    await writeFile(
      path.join(repo, "src/styles/legacy.css"),
      [
        ".legacy-layout { display: flex; }",
        ".legacy-gap { gap: 8px; }",
        ".legacy-box { margin: 4px; }",
        ".page button { background: var(--x); }",
        ".extra-1 { margin: 0; }",
        ".extra-2 { margin: 0; }",
        ".extra-3 { margin: 0; }",
      ].join("\n") + "\n",
      "utf8"
    );
    const bloatedReport = await sweepRepository(repo, { specObject: baseSpec });
    assert.ok(bloatedReport.findings.some((f) => f.tier === "P0" && f.ruleId === "stylesheet.frozen-max-lines-exceeded"));
    assert.ok(bloatedReport.findings.some((f) => f.tier === "P0" && f.ruleId === "stylesheet.frozen-control-selector"));
    const bloatedRatchet = compareRatchetBaseline(bloatedReport, baseline);
    assert.equal(bloatedRatchet.passed, false);
    assert.ok(bloatedRatchet.violations.some((v) => v.type === "frozen-new-control-selector"));

    // Restore legacy.css
    await writeFile(path.join(repo, "src/styles/legacy.css"), `.legacy-layout { display: flex; }\n`, "utf8");

    // 4. Remove import from OldPage.tsx -> stale allowlist T0 prompt; shrink allowlist -> PASS!
    await writeFile(path.join(repo, "src/OldPage.tsx"), `export const OldPage = () => <div />;\n`, "utf8");
    const staleReport = await sweepRepository(repo, { specObject: baseSpec });
    assert.ok(staleReport.findings.some((f) => f.tier === "T0" && f.ruleId === "stylesheet.frozen-stale-allowlist" && f.value === "src/OldPage.tsx"));

    const shrunkSpec = {
      ...baseSpec,
      frozenStylesheets: [
        {
          ...baseSpec.frozenStylesheets[0],
          allowedImporters: ["src/App.tsx"],
        },
      ],
    };
    const shrunkReport = await sweepRepository(repo, { specObject: shrunkSpec });
    assert.equal(shrunkReport.totals.total, 0);
    assert.equal(shrunkReport.governance.totalFrozenRemainingImporters, 1);
    assert.equal(compareRatchetBaseline(shrunkReport, baseline).passed, true);

    // 5. Remove final import, shrink allowlist to [], delete legacy.css -> clean PASS!
    await writeFile(path.join(repo, "src/App.tsx"), `export const App = () => <div />;\n`, "utf8");
    await unlink(path.join(repo, "src/styles/legacy.css"));
    const emptySpec = {
      ...baseSpec,
      frozenStylesheets: [
        {
          ...baseSpec.frozenStylesheets[0],
          allowedImporters: [],
        },
      ],
    };
    const deletedReport = await sweepRepository(repo, { specObject: emptySpec });
    assert.equal(deletedReport.totals.total, 0);
    assert.equal(deletedReport.governance.totalFrozenRemainingImporters, 0);
    assert.equal(deletedReport.governance.frozenStylesheets[0].exists, false);
    assert.equal(compareRatchetBaseline(deletedReport, baseline).passed, true);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
