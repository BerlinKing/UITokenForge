import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sweepRepository } from "../lib/sweep/engine.mjs";
import { formatMarkdownReport, formatTerminalReport } from "../lib/sweep/format.mjs";
import { discoverProject, formatInitTerminal } from "../lib/sweep/init.mjs";
import { SPEC_SCHEMA, validateSpec } from "../lib/sweep/schema.mjs";

async function createTempRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-scoped-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

test("T6 schema validates scopedDomains and rejects invalid prefixes or empty allowedPaths", () => {
  const ok = validateSpec({
    schema: SPEC_SCHEMA,
    project: "scoped-demo",
    scopedDomains: [
      {
        name: "commerce",
        prefix: "--commerce-",
        tokenDefinitionFiles: ["packages/ui/commerce.css"],
        allowedPaths: ["apps/web/src/features/commerce/**"],
        requireDark: true,
      },
    ],
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.spec.scopedDomains.length, 1);
  assert.equal(ok.spec.scopedDomains[0].requireDark, true);

  const bad = validateSpec({
    schema: SPEC_SCHEMA,
    project: "scoped-demo",
    scopedDomains: [
      { name: "commerce", prefix: "commerce-", allowedPaths: [] },
      { name: "", prefix: "--m-", allowedPaths: ["a/**"] },
    ],
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 2);
});

test("T6 scopedDomains allows valid dual-theme domain usage, flags missing dark (P0), and blocks cross-boundary leaks (T0)", async () => {
  const repo = await createTempRepo({
    "tailwind.config.ts": `
      export default {
        theme: {
          extend: {
            colors: {
              "surface-primary": "var(--color-surface-primary)",
              "commerce-gold": "var(--commerce-gold-accent)",
            },
          },
        },
      };
    `,
    "packages/ui/tokens.css": `
      :root {
        --color-surface-primary: #ffffff;
      }
      .dark {
        --color-surface-primary: #17171c;
      }
    `,
    "packages/ui/commerce-tokens.css": `
      :root {
        --commerce-gold-accent: #d4af37;
        --commerce-missing-dark: #f59e0b;
      }
      .dark {
        --commerce-gold-accent: #f2cf66;
      }
    `,
    "apps/web/src/features/commerce/PricingBanner.tsx": `
      export function PricingBanner() {
        return (
          <div className="bg-commerce-gold" style={{ borderColor: "var(--commerce-gold-accent)" }}>
            Pro Plan
          </div>
        );
      }
    `,
    "apps/web/src/features/commerce/PricingBanner.css": `
      .pricing-banner {
        color: var(--commerce-gold-accent);
      }
    `,
    "apps/web/src/features/editor/EditorToolbar.tsx": `
      export function EditorToolbar() {
        return (
          <div className="bg-commerce-gold" style={{ color: "var(--commerce-gold-accent)" }}>
            Editor
          </div>
        );
      }
    `,
    "apps/web/src/features/editor/EditorToolbar.css": `
      .editor-toolbar {
        background: var(--commerce-gold-accent);
      }
    `,
  });

  try {
    const spec = {
      schema: SPEC_SCHEMA,
      project: "scoped-demo",
      version: "2.0",
      tokenDefinitionFiles: ["packages/ui/tokens.css"],
      tailwindConfigFiles: ["tailwind.config.ts"],
      canonicalTokens: {
        "--color-surface-primary": { property: "background", requireDark: true },
      },
      scopedDomains: [
        {
          name: "commerce",
          prefix: "--commerce-",
          tokenDefinitionFiles: ["packages/ui/commerce-tokens.css"],
          allowedPaths: ["apps/web/src/features/commerce/**"],
          requireDark: true,
        },
      ],
      policies: {
        checkDarkTheme: true,
        strictCanonicalTailwind: true,
        checkTailwindPalette: false,
      },
    };

    const report = await sweepRepository(repo, { specObject: spec });

    // 1. Valid commerce usage inside allowedPaths produces 0 findings (CSS, TSX, and Tailwind adapter)
    assert.equal(report.findings.filter((f) => f.file.startsWith("apps/web/src/features/commerce/")).length, 0);

    // 2. Missing .dark definition for --commerce-missing-dark triggers P0
    const missingDark = report.findings.filter((f) => f.ruleId === "p0.missing-dark-theme");
    assert.equal(missingDark.length, 1);
    assert.equal(missingDark[0].tier, "P0");
    assert.equal(missingDark[0].value, "--commerce-missing-dark");

    // 3. Ordinary editor page referencing --commerce-gold-accent triggers T0 token.scoped-domain-leak
    const leaks = report.findings.filter((f) => f.ruleId === "token.scoped-domain-leak");
    assert.equal(leaks.length, 3);
    assert.ok(leaks.every((f) => f.tier === "T0"));
    assert.ok(leaks.some((f) => f.file === "apps/web/src/features/editor/EditorToolbar.tsx" && f.value === "bg-commerce-gold"));
    assert.ok(leaks.some((f) => f.file === "apps/web/src/features/editor/EditorToolbar.tsx" && f.value === "--commerce-gold-accent"));
    assert.ok(leaks.some((f) => f.file === "apps/web/src/features/editor/EditorToolbar.css" && f.value === "--commerce-gold-accent"));

    // Report summaries & formatters surface scoped domains
    assert.equal(report.governance.scopedDomainsCount, 1);
    assert.equal(report.governance.scopedDomains[0].leakCount, 3);
    assert.match(formatTerminalReport(report), /Scoped Domains \(1\): commerce\(--commerce-/);
    assert.match(formatMarkdownReport(report), /\*\*Scoped Domains\*\*:/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("T6 sweep init auto-detects secondary business domains (commerce/marketing) and suggests scopedDomains", async () => {
  const repo = await createTempRepo({
    "package.json": JSON.stringify({ name: "multi-domain-app" }),
    "src/styles/tokens.css": `
      :root {
        --color-surface-primary: #ffffff;
        --commerce-gold-bg: #fef3c7;
        --commerce-gold-text: #92400e;
      }
      .dark {
        --color-surface-primary: #17171c;
        --commerce-gold-bg: #451a03;
        --commerce-gold-text: #fde68a;
      }
    `,
    "src/features/commerce/UpgradeCard.tsx": `export const UpgradeCard = () => <div />;`,
    "src/features/marketing/HeroBanner.tsx": `export const HeroBanner = () => <div />;`,
  });

  try {
    const discovery = await discoverProject(repo);
    assert.ok(discovery.profile.suggestedScopedDomains.some((d) => d.name === "commerce" && d.prefix === "--commerce-"));
    assert.ok(discovery.profile.suggestedScopedDomains.some((d) => d.name === "marketing" && d.prefix === "--marketing-"));
    // Commerce has both tokens + directory -> populated directly in spec.scopedDomains and excluded from global canonicalTokens
    assert.ok(discovery.spec.scopedDomains.some((d) => d.name === "commerce" && d.allowedPaths.includes("src/features/commerce/**")));
    assert.equal(discovery.spec.canonicalTokens["--commerce-gold-bg"], undefined);
    assert.ok(discovery.spec.canonicalTokens["--color-surface-primary"]);
    assert.match(formatInitTerminal(discovery), /Suggested Scoped Domains:/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
