import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sweepRepository } from "../lib/sweep/engine.mjs";
import { applySweepFixes } from "../lib/sweep/fixer.mjs";
import { formatHtmlDashboard, formatMarkdownReport, formatTerminalReport } from "../lib/sweep/format.mjs";
import { discoverProject, formatInitTerminal, writeInitArtifacts } from "../lib/sweep/init.mjs";
import { compareRatchetBaseline, createRatchetBaseline } from "../lib/sweep/ratchet.mjs";
import { REGISTRY_SCHEMA, SPEC_SCHEMA } from "../lib/sweep/schema.mjs";

async function createTempRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-sweep-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

const SAMPLE_SPEC = {
  schema: SPEC_SCHEMA,
  project: "ojo-test",
  version: "1.1",
  tokenDefinitionFiles: ["packages/ui/tokens.css"],
  tailwindConfigFiles: ["tailwind.config.ts"],
  modules: [
    { name: "Dashboard", paths: ["apps/dashboard/**"] },
    { name: "Canvas", paths: ["apps/canvas/**"] },
    { name: "SharedUI", paths: ["packages/ui/**"] },
  ],
  canonicalTokens: {
    "--color-background-page": { property: "background", requireDark: true },
    "--color-background-surface-primary": { property: "background", requireDark: true },
    "--color-background-surface-inverse": { property: "background", requireDark: true },
    "--color-text-primary": { property: "text", requireDark: true },
    "--color-stroke-primary": { property: "stroke", requireDark: true },
    "--color-action-primary-surface-default": { property: "action", requireDark: false },
  },
  primitives: ["--color-neutral-0", "--color-neutral-900", "--color-alpha-black-8"],
  legacyTokens: {
    "--bg-primary": { replacement: "--color-background-surface-primary", tier: "T0" },
    "bg-color-bg-1": { replacement: "bg-color-background-surface-primary", tier: "T0" },
  },
  policies: {
    focusRing: "suppress-on-action-controls",
    enforceCrossProperty: true,
    checkDarkTheme: true,
    checkTailwindPalette: true,
    checkUnknownTailwindTokens: true,
    tailwindTokenPrefix: "color-",
    t1ColorPatterns: [
      {
        id: "legacy-blue-to-purple",
        pattern: "#3b82f6|#2563eb",
        suggestion: "var(--color-action-primary-surface-default)",
        reason: "Migrate legacy blue focus/selection to brand purple",
      },
    ],
  },
};

test("sweep v2 detects P0/T0/T1/T2 via TS AST, CSS scopes, and Tailwind config", async () => {
  const repo = await createTempRepo({
    "packages/ui/tailwind.preset.ts": `
      export const preset = {
        theme: {
          extend: {
            colors: {
              color: {
                background: {
                  page: "var(--color-background-page)",
                  surface: {
                    primary: "var(--color-background-surface-primary)",
                    inverse: "var(--color-background-surface-inverse)",
                  },
                },
                text: {
                  primary: "var(--color-text-primary)",
                },
              },
            },
          },
        },
      };
    `,
    "tailwind.config.ts": `
      import { preset } from "./packages/ui/tailwind.preset";
      export default { presets: [preset] };
    `,
    "packages/ui/tokens.css": `
      :root {
        --color-neutral-0: #FFFFFF;
        --color-neutral-900: #17171C;
        --color-background-page: var(--color-neutral-0);
        --color-background-surface-primary: var(--color-neutral-0);
        --color-text-primary: var(--color-neutral-900);
        --color-stroke-primary: var(--color-alpha-black-8);
        --bg-primary: var(--color-neutral-0);
      }
      .dark {
        --color-background-page: var(--color-neutral-900);
        --color-background-surface-primary: var(--color-neutral-900);
        /* intentionally missing --color-text-primary in .dark to trigger P0 */
      }
    `,
    "apps/dashboard/src/Card.tsx": `
      import { cn } from "./utils";
      const badgeClass = "bg-amber-500/12 text-slate-700";
      export function Card({ active }: { active: boolean }) {
        return (
          <div className={cn(
            "bg-color-bg-1",
            active ? "bg-color-fill-1" : "bg-color-text-primary",
            "bg-black text-white"
          )}>
            <button className="focus-visible:ring-2 focus:outline-none">Save</button>
            <input className="focus-visible:ring-2" />
            <svg viewBox="0 0 24 24"><path d="M0 0 L10 10" fill="currentColor" /></svg>
            <span style={{ color: "#3b82f6", borderColor: "#123456" }}>Hi</span>
          </div>
        );
      }
    `,
    "apps/canvas/src/Canvas.css": `
      .panel {
        background: var(--bg-primary);
        color: var(--color-neutral-900);
        border-color: var(--color-nonexistent-border);
      }
      /* comment with #ff0000 should be ignored */
    `,
    "apps/canvas/src/lounge/PuzzleBobbleGame.tsx": `
      export const Game = () => <div className="bg-red-500 text-[#ff00ff]" />;
    `,
  });

  try {
    const registry = {
      schema: REGISTRY_SCHEMA,
      project: "ojo-test",
      ignoredPaths: ["**/lounge/**"],
      exceptions: [
        {
          id: "approved-hex",
          paths: ["apps/dashboard/**"],
          values: ["#123456"],
          reason: "Decorative preview swatch",
        },
      ],
      decisions: [
        {
          id: "cta-black-inverse",
          paths: ["apps/dashboard/**"],
          match: "bg-black",
          resolution: "bg-color-background-surface-inverse",
          reason: "Dashboard dark CTA uses inverse surface",
        },
      ],
    };

    const report = await sweepRepository(repo, { specObject: SAMPLE_SPEC, registryObject: registry });

    // Ignored path must produce zero findings
    assert.equal(report.findings.filter((f) => f.file.includes("lounge")).length, 0);

    // Exception #123456 suppressed
    assert.equal(report.suppressedByRegistry.length, 1);
    assert.equal(report.suppressedByRegistry[0].exceptionId, "approved-hex");

    // P0: missing .dark for --color-text-primary, unknown Tailwind bg-color-fill-1, undefined --color-nonexistent-border
    const p0Rules = report.findings.filter((f) => f.tier === "P0").map((f) => `${f.ruleId}:${f.value}`);
    assert.ok(p0Rules.includes("p0.missing-dark-theme:--color-text-primary"));
    assert.ok(p0Rules.includes("p0.unknown-tailwind-token:bg-color-fill-1"));
    assert.ok(p0Rules.includes("p0.undefined-css-var:--color-nonexistent-border"));

    // T0: legacy bg-color-bg-1 & --bg-primary, direct primitive --color-neutral-900, cross-property bg-color-text-primary,
    // forbidden focus ring on <button> (NOT on <input>), and decision-resolved bg-black
    const t0Rules = report.findings.filter((f) => f.tier === "T0").map((f) => `${f.ruleId}:${f.value}`);
    assert.ok(t0Rules.includes("t0.legacy-token:bg-color-bg-1"));
    assert.ok(t0Rules.includes("t0.legacy-token:--bg-primary"));
    assert.ok(t0Rules.includes("t0.direct-primitive:--color-neutral-900"));
    assert.ok(t0Rules.includes("t0.cross-property-misuse:bg-color-text-primary"));
    assert.ok(t0Rules.includes("t0.forbidden-focus-ring:focus-visible:ring-2"));
    assert.equal(report.findings.filter((f) => f.ruleId === "t0.forbidden-focus-ring").length, 1);
    assert.ok(t0Rules.includes("t0.decision-resolved:bg-black"));

    // T1: Tailwind palette bg-amber-500/12 & text-slate-700, plus custom pattern #3b82f6
    const t1Rules = report.findings.filter((f) => f.tier === "T1").map((f) => `${f.ruleId}:${f.value}`);
    assert.ok(t1Rules.includes("t1.tailwind-palette-color:bg-amber-500/12"));
    assert.ok(t1Rules.includes("t1.tailwind-palette-color:text-slate-700"));
    assert.ok(t1Rules.includes("t1.pattern-matched-color:#3b82f6"));

    // T2: text-white remains T2 because only bg-black had a decision
    const t2Rules = report.findings.filter((f) => f.tier === "T2").map((f) => `${f.ruleId}:${f.value}`);
    assert.ok(t2Rules.includes("t2.ambiguous-bw-color:text-white"));

    // Formatters render cleanly
    assert.match(formatTerminalReport(report), /Module Scoreboard:/);
    assert.match(formatMarkdownReport(report), /## Module Scoreboard/);
    assert.match(formatHtmlDashboard(report), /UITokenForge v2 Sweep/);

    // Scoped fixer dry-run & write on Dashboard
    const dryRun = await applySweepFixes(repo, report, { write: false, tiers: ["T0"] });
    assert.ok(dryRun.replacementsApplied >= 3);
    const written = await applySweepFixes(repo, report, { write: true, tiers: ["T0"] });
    assert.equal(written.write, true);

    const cardAfter = await readFile(path.join(repo, "apps/dashboard/src/Card.tsx"), "utf8");
    assert.ok(cardAfter.includes("bg-color-background-surface-primary"));
    assert.ok(cardAfter.includes("bg-color-background-surface-inverse"));
    assert.ok(!cardAfter.includes("bg-color-bg-1"));

    // Ratchet baseline: accept after fix, then verify regression detection
    const afterReport = await sweepRepository(repo, { specObject: SAMPLE_SPEC, registryObject: registry });
    const baseline = createRatchetBaseline(afterReport);
    const passCheck = compareRatchetBaseline(afterReport, baseline);
    assert.equal(passCheck.passed, true);

    // Introduce a new P0 + increase count -> ratchet must fail
    await writeFile(
      path.join(repo, "apps/canvas/src/Canvas.css"),
      `.panel { color: var(--color-another-broken-var); border-color: var(--color-nonexistent-border); }\n`,
      "utf8"
    );
    const regressedReport = await sweepRepository(repo, { specObject: SAMPLE_SPEC, registryObject: registry });
    const failCheck = compareRatchetBaseline(regressedReport, baseline);
    assert.equal(failCheck.passed, false);
    assert.ok(failCheck.violations.some((v) => v.type === "new-p0-finding"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("sweep v2 Route A: scoped Tailwind adapters, primitive blocking, and strict canonical whitelist", async () => {
  const repo = await createTempRepo({
    "tailwind.config.ts": `
      export default {
        theme: {
          extend: {
            backgroundColor: {
              page: "var(--color-background-page)",
              "surface-primary": "var(--color-background-surface-primary)",
              "raw-neutral": "var(--color-neutral-900)",
            },
            textColor: {
              primary: "var(--color-text-primary)",
              secondary: "var(--color-text-secondary)",
            },
            borderColor: {
              primary: "var(--color-stroke-primary)",
            },
            colors: {
              muted: "hsl(var(--muted))",
            },
          },
        },
      };
    `,
    "src/tokens.css": `
      :root {
        --color-neutral-900: #17171C;
        --color-background-page: #FAFAFA;
        --color-background-surface-primary: #FFFFFF;
        --color-text-primary: #000000;
        --color-text-secondary: rgb(0 0 0 / 50%);
        --color-stroke-primary: rgb(0 0 0 / 8%);
        --muted: 0 0% 96%;
      }
      .dark {
        --color-background-page: #17171C;
        --color-background-surface-primary: #2A2A2A;
        --color-text-primary: #FAFAFA;
        --color-text-secondary: rgb(255 255 255 / 70%);
        --color-stroke-primary: rgb(255 255 255 / 8%);
      }
    `,
    "src/Page.tsx": `
      export function Page() {
        return (
          <div className="bg-page bg-surface-primary text-primary border-primary">
            <span className="bg-secondary text-page bg-raw-neutral bg-muted">Test</span>
          </div>
        );
      }
    `,
  });

  try {
    const routeASpec = {
      schema: SPEC_SCHEMA,
      project: "ojo-route-a",
      version: "1.1",
      tokenDefinitionFiles: ["src/tokens.css"],
      tailwindConfigFiles: ["tailwind.config.ts"],
      canonicalTokens: {
        "--color-background-page": { property: "background", requireDark: true },
        "--color-background-surface-primary": { property: "background", requireDark: true },
        "--color-text-primary": { property: "text", requireDark: true },
        "--color-text-secondary": { property: "text", requireDark: true },
        "--color-stroke-primary": { property: "stroke", requireDark: true },
      },
      primitives: ["--color-neutral-900"],
      policies: {
        strictCanonicalTailwind: true,
        focusRing: "suppress-on-action-controls",
      },
    };

    const report = await sweepRepository(repo, { specObject: routeASpec });
    const summary = report.findings.map((f) => `${f.tier}:${f.ruleId}:${f.value}`);

    // Valid Route A classes produce 0 findings (bg-page, bg-surface-primary, text-primary, border-primary)
    assert.ok(!summary.some((s) => s.endsWith(":bg-page") || s.endsWith(":bg-surface-primary") || s.endsWith(":text-primary") || s.endsWith(":border-primary")));

    // Cross-scope misuse in Route A (bg-secondary only exists in textColor, text-page only exists in backgroundColor) -> P0!
    assert.ok(summary.includes("P0:p0.unknown-tailwind-token:bg-secondary"));
    assert.ok(summary.includes("P0:p0.unknown-tailwind-token:text-page"));

    // Primitive exposed via Tailwind config -> T0
    assert.ok(summary.includes("T0:t0.direct-primitive:bg-raw-neutral"));

    // Legacy shadcn key bg-muted -> binds --muted (not in canonicalTokens) -> T1
    assert.ok(summary.includes("T1:t1.non-canonical-tailwind-token:bg-muted"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("sweep init discovers single-app layout, Tailwind v4/scoped config, dark theme, and protects existing files", async () => {
  const repo = await createTempRepo({
    "package.json": JSON.stringify({ name: "@acme/web-portal" }),
    "tailwind.config.ts": `
      export default {
        theme: {
          extend: {
            backgroundColor: { page: "var(--color-background-page)" },
            textColor: { primary: "var(--color-text-primary)" },
          },
        },
      };
    `,
    "src/styles/tokens.css": `
      :root {
        --color-neutral-0: #FFFFFF;
        --color-neutral-900: #111111;
        --color-background-page: var(--color-neutral-0);
        --color-text-primary: var(--color-neutral-900);
        --color-stroke-primary: rgb(0 0 0 / 8%);
      }
      .dark {
        --color-background-page: var(--color-neutral-900);
        --color-text-primary: var(--color-neutral-0);
      }
    `,
    "src/pages/home/Home.tsx": `export const Home = () => <div className="bg-page text-primary" />;`,
    "src/pages/settings/Settings.tsx": `export const Settings = () => <div className="bg-page" />;`,
    "docs/guide.md": `# Guide`,
  });

  const outDir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-init-out-"));
  try {
    const discovery = await discoverProject(repo);
    assert.equal(discovery.profile.project, "web-portal");
    assert.equal(discovery.profile.layout, "single-app");
    assert.equal(discovery.profile.tailwind.style, "route-a-scoped");
    assert.equal(discovery.profile.themes.hasDarkTheme, true);
    assert.ok(discovery.spec.modules.some((m) => m.name === "src/pages/home"));
    assert.ok(discovery.spec.modules.some((m) => m.name === "src/pages/settings"));
    assert.ok(discovery.spec.primitives.includes("--color-neutral-0"));
    assert.equal(discovery.spec.canonicalTokens["--color-background-page"].property, "background");
    assert.equal(discovery.spec.canonicalTokens["--color-background-page"].requireDark, true);
    assert.equal(discovery.spec.canonicalTokens["--color-stroke-primary"].requireDark, false);
    assert.ok(discovery.registry.ignoredPaths.includes("docs/**"));
    assert.match(formatInitTerminal(discovery), /UITokenForge v2 Init — web-portal/);

    // Write artifacts and verify overwrite protection
    const written = await writeInitArtifacts(discovery, outDir);
    assert.ok(written.specFile.endsWith("spec.json"));
    await assert.rejects(() => writeInitArtifacts(discovery, outDir), /Refusing to overwrite/);
    const forced = await writeInitArtifacts(discovery, outDir, { force: true });
    assert.ok(forced.registryFile.endsWith("registry.json"));
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  }
});
