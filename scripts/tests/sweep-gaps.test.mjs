import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspectSweepGaps, sweepRepository } from "../lib/sweep/engine.mjs";
import {
  formatGapsTerminal,
  formatHtmlDashboard,
  formatMarkdownReport,
  formatTerminalReport,
} from "../lib/sweep/format.mjs";
import { REGISTRY_SCHEMA, SPEC_SCHEMA, validateRegistry } from "../lib/sweep/schema.mjs";

const GOVERN_CLI = fileURLToPath(new URL("../govern.mjs", import.meta.url));

async function createTempRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-gaps-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

test("T5 schema validates registry.gaps entries and rejects invalid fallbackType, status, or duplicates", () => {
  const valid = validateRegistry({
    schema: REGISTRY_SCHEMA,
    project: "demo",
    gaps: [
      {
        id: "gap-date-range",
        location: "apps/dashboard/analytics",
        missingCapability: "DateRangePicker with presets",
        fallbackType: "atomic-token-local",
        fallbackPaths: ["apps/dashboard/src/RangeFilter.tsx"],
        owner: "ds-team",
        status: "open",
      },
      {
        id: "gap-tag-input",
        location: "apps/dashboard/settings",
        missingCapability: "MultiTagInput",
        fallbackType: "nearest-component",
        fallbackPaths: ["apps/dashboard/src/TagField.tsx"],
        owner: "ds-team",
        status: "resolved",
        resolvedBy: "TagInput@2.1.0",
      },
    ],
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.registry.gaps.length, 2);
  assert.equal(valid.registry.gaps[1].resolvedBy, "TagInput@2.1.0");

  const invalid = validateRegistry({
    schema: REGISTRY_SCHEMA,
    project: "demo",
    gaps: [
      {
        id: "g1",
        location: "",
        missingCapability: "Picker",
        fallbackType: "custom-hack",
        fallbackPaths: [],
        owner: "",
        status: "paused",
      },
      {
        id: "g1",
        location: "x",
        missingCapability: "Dup",
        fallbackType: "atomic-token-local",
        fallbackPaths: ["a.tsx"],
        owner: "u",
        status: "open",
      },
    ],
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.length >= 5);
});

test("T5 compliant transitional gaps pass gate while isolated from completed/exceptions, and redline violations still block", async () => {
  const repo = await createTempRepo({
    "packages/ui/tokens.css": `
      :root {
        --color-surface-primary: #ffffff;
        --color-text-primary: #111111;
      }
      .dark {
        --color-surface-primary: #17171c;
        --color-text-primary: #fafafa;
      }
    `,
    "apps/dashboard/src/CleanGap.tsx": `
      import { Button } from "@acme/ui";
      export function CleanRangeFilter() {
        return (
          <div style={{ backgroundColor: "var(--color-surface-primary)", color: "var(--color-text-primary)" }}>
            <Button layoutClassName="w-full shrink-0" />
          </div>
        );
      }
    `,
    "apps/dashboard/src/ViolatingGap.tsx": `
      import { Button } from "@acme/ui";
      export function BadRangeFilter() {
        return (
          <div style={{ backgroundColor: "#ff0000" }}>
            <Button className="bg-red-500" />
          </div>
        );
      }
    `,
    "apps/clean/src/DonePage.tsx": `
      export const DonePage = () => <div style={{ color: "var(--color-text-primary)" }} />;
    `,
  });

  const spec = {
    schema: SPEC_SCHEMA,
    project: "gaps-demo",
    version: "2.0",
    tokenDefinitionFiles: ["packages/ui/tokens.css"],
    modules: [
      { name: "Dashboard", paths: ["apps/dashboard/**"] },
      { name: "CleanModule", paths: ["apps/clean/**"] },
    ],
    canonicalTokens: {
      "--color-surface-primary": { property: "background", requireDark: true },
      "--color-text-primary": { property: "text", requireDark: true },
    },
    components: {
      packageEntries: ["@acme/ui"],
      forbiddenVisualProps: ["className", "style"],
      layoutProp: "layoutClassName",
    },
    policies: {
      checkDarkTheme: true,
      checkTailwindPalette: false,
      checkComponentOverrides: true,
    },
  };

  try {
    // 1. Only compliant gap present -> 0 redline findings, isolated open gap (NOT in exceptions, NOT marked CLEAN)
    const compliantRegistry = {
      schema: REGISTRY_SCHEMA,
      project: "gaps-demo",
      ignoredPaths: ["apps/dashboard/src/ViolatingGap.tsx"],
      exceptions: [],
      decisions: [],
      gaps: [
        {
          id: "gap-date-range",
          location: "apps/dashboard/analytics",
          missingCapability: "DateRangePicker",
          fallbackType: "atomic-token-local",
          fallbackPaths: ["apps/dashboard/src/CleanGap.tsx"],
          owner: "ds-team",
          status: "open",
        },
      ],
    };

    const compliantReport = await sweepRepository(repo, {
      specObject: spec,
      registryObject: compliantRegistry,
    });
    assert.equal(compliantReport.totals.total, 0);
    assert.equal(compliantReport.totals.suppressed, 0);
    assert.equal(compliantReport.gaps.total, 1);
    assert.equal(compliantReport.gaps.open, 1);
    assert.equal(compliantReport.gaps.compliantOpen, 1);
    assert.equal(compliantReport.gaps.violatingOpen, 0);
    assert.equal(compliantReport.gaps.items[0].compliant, true);
    assert.deepEqual(compliantReport.gaps.items[0].matchedFiles, ["apps/dashboard/src/CleanGap.tsx"]);

    const dashRow = compliantReport.modules.find((m) => m.module === "Dashboard");
    const cleanRow = compliantReport.modules.find((m) => m.module === "CleanModule");
    assert.equal(dashRow.total, 0);
    assert.equal(dashRow.openGaps, 1);
    assert.equal(cleanRow.openGaps, 0);

    // Terminal / MD / HTML clearly isolate transitional gaps from [CLEAN] and exceptions
    const term = formatTerminalReport(compliantReport);
    assert.match(term, /Dashboard.*\[OPEN GAPS: 1\]/);
    assert.match(term, /CleanModule.*\[CLEAN\]/);
    assert.match(term, /Transitional Gaps \(isolated from completed & exceptions/);
    assert.match(formatMarkdownReport(compliantReport), /## Transitional Gaps/);
    assert.match(formatHtmlDashboard(compliantReport), /Transitional gaps: 1 open \/ 1 total/);

    // 2. Violating gap file -> redlines STILL trigger T0/T2 findings!
    const mixedRegistry = {
      schema: REGISTRY_SCHEMA,
      project: "gaps-demo",
      ignoredPaths: [],
      exceptions: [],
      decisions: [],
      gaps: [
        {
          id: "gap-clean",
          location: "apps/dashboard/analytics",
          missingCapability: "DateRangePicker",
          fallbackType: "atomic-token-local",
          fallbackPaths: ["apps/dashboard/src/CleanGap.tsx"],
          owner: "ds-team",
          status: "open",
        },
        {
          id: "gap-violating",
          location: "apps/dashboard/filters",
          missingCapability: "FilterBar",
          fallbackType: "nearest-component",
          fallbackPaths: ["apps/dashboard/src/ViolatingGap.tsx"],
          owner: "ds-team",
          status: "open",
        },
      ],
    };

    const mixedReport = await sweepRepository(repo, { specObject: spec, registryObject: mixedRegistry });
    assert.ok(mixedReport.findings.some((f) => f.file === "apps/dashboard/src/ViolatingGap.tsx" && f.ruleId === "t2.raw-color-literal"));
    assert.ok(mixedReport.findings.some((f) => f.file === "apps/dashboard/src/ViolatingGap.tsx" && f.ruleId === "component.visual-override-prop"));
    assert.equal(mixedReport.gaps.compliantOpen, 1);
    assert.equal(mixedReport.gaps.violatingOpen, 1);

    // 3. sweep gaps subcommand & API
    await writeFile(path.join(repo, "spec.json"), JSON.stringify(spec, null, 2), "utf8");
    await writeFile(path.join(repo, "registry.json"), JSON.stringify(mixedRegistry, null, 2), "utf8");

    const singleGap = await inspectSweepGaps(repo, {
      specPath: path.join(repo, "spec.json"),
      registryPath: path.join(repo, "registry.json"),
      gapId: "gap-clean",
    });
    assert.equal(singleGap.gaps.length, 1);
    assert.equal(singleGap.gaps[0].compliant, true);
    assert.deepEqual(singleGap.gaps[0].backfillBatch.files, ["apps/dashboard/src/CleanGap.tsx"]);
    assert.match(formatGapsTerminal(singleGap), /gap-clean \(COMPLIANT\)/);

    // CLI exits 0 for compliant filtered gap, exits 2 when violating gap is included
    const okCli = spawnSync(
      process.execPath,
      [
        GOVERN_CLI, "sweep", "gaps", repo,
        "--spec", path.join(repo, "spec.json"),
        "--registry", path.join(repo, "registry.json"),
        "--gap", "gap-clean",
        "--json",
      ],
      { encoding: "utf8" }
    );
    assert.equal(okCli.status, 0, okCli.stderr);
    assert.equal(JSON.parse(okCli.stdout).summary.withRedlineViolations, 0);

    const failCli = spawnSync(
      process.execPath,
      [
        GOVERN_CLI, "sweep", "gaps", repo,
        "--spec", path.join(repo, "spec.json"),
        "--registry", path.join(repo, "registry.json"),
        "--json",
      ],
      { encoding: "utf8" }
    );
    assert.equal(failCli.status, 2);
    assert.equal(JSON.parse(failCli.stdout).summary.withRedlineViolations, 1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
