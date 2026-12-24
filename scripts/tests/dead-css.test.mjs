import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatDeadCssTerminal, scanDeadCss } from "../lib/dead-css.mjs";

const GOVERN_CLI = fileURLToPath(new URL("../govern.mjs", import.meta.url));

async function createTempRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-dead-css-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

test("T7 dead-css identifies unused selectors & orphan @keyframes while downgrading dynamic concatenation to needs-review", async () => {
  const repo = await createTempRepo({
    "src/styles/legacy.css": `
      .used-card { display: flex; }
      .dead-panel { padding: 12px; }
      .dead-panel:hover { opacity: 0.9; }
      .badge-primary { color: red; }
      .badge-warning { color: orange; }
      .item-active { font-weight: bold; }

      @keyframes spin-used {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }
      @keyframes orphan-bounce {
        0% { transform: translateY(0); }
        100% { transform: translateY(-4px); }
      }
      @keyframes tw-used-pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.5; }
      }
      .spinner { animation: spin-used 1s linear infinite; }
    `,
    "src/components/Card.module.css": `
      .usedMod { display: block; }
      .dynamicMod { display: grid; }
    `,
    "tailwind.config.ts": `
      export default {
        theme: {
          extend: {
            animation: {
              "custom-pulse": "tw-used-pulse 2s ease-in-out infinite",
            },
          },
        },
      };
    `,
    "src/components/Card.tsx": `
      import styles from "./Card.module.css";

      export function Card({ variant, activeKey }: { variant: string; activeKey: string }) {
        return (
          <div className={\`used-card badge-\${variant} \${activeKey}-active\`}>
            <span className="spinner" />
            <div className={styles.usedMod} />
            <div className={styles[activeKey]} />
          </div>
        );
      }
    `,
  });

  try {
    const report = await scanDeadCss(repo, { scope: "src" });

    // 1. Static used classes (.used-card, .spinner, .usedMod) must NOT be reported as dead or needs-review
    const allFlaggedClasses = [
      ...report.deadClassCandidates.map((c) => c.className),
      ...report.needsReviewClasses.map((c) => c.className),
    ];
    assert.ok(!allFlaggedClasses.includes("used-card"));
    assert.ok(!allFlaggedClasses.includes("spinner"));
    assert.ok(!allFlaggedClasses.includes("usedMod"));

    // 2. Truly zero-reference static class (.dead-panel) -> dead-candidate (reviewRequired: true)
    assert.equal(report.deadClassCandidates.length, 1);
    assert.equal(report.deadClassCandidates[0].className, "dead-panel");
    assert.equal(report.deadClassCandidates[0].status, "dead-candidate");
    assert.equal(report.deadClassCandidates[0].reviewRequired, true);

    // 3. Dynamic template concatenation (`badge-${variant}`, `${activeKey}-active`) & computed CSS module (`styles[activeKey]`) -> needs-review (NOT dead-candidate!)
    const reviewNames = report.needsReviewClasses.map((c) => c.className).sort();
    assert.deepEqual(reviewNames, ["badge-primary", "badge-warning", "dynamicMod", "item-active"]);
    assert.ok(report.needsReviewClasses.every((c) => c.status === "needs-review" && c.reviewRequired === true));

    // 4. Orphan @keyframes (orphan-bounce) detected; used keyframes (spin-used, tw-used-pulse) excluded
    assert.equal(report.orphanKeyframes.length, 1);
    assert.equal(report.orphanKeyframes[0].name, "orphan-bounce");
    assert.equal(report.orphanKeyframes[0].reviewRequired, true);

    const terminal = formatDeadCssTerminal(report);
    assert.match(terminal, /Dead Class Candidates \(1/);
    assert.match(terminal, /\.dead-panel/);
    assert.match(terminal, /Needs Review — Dynamic Class Concatenation \(4\)/);
    assert.match(terminal, /Orphan @keyframes Candidates \(1/);
    assert.match(terminal, /@keyframes orphan-bounce/);

    // 5. CLI command govern.mjs dead-css <repo> --scope src --json
    const cli = spawnSync(
      process.execPath,
      [GOVERN_CLI, "dead-css", repo, "--scope", "src", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(cli.status, 0, cli.stderr);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.schema, "uitokenforge.dead-css/1");
    assert.equal(parsed.stats.deadClassCandidates, 1);
    assert.equal(parsed.stats.needsReviewClasses, 4);
    assert.equal(parsed.stats.orphanKeyframes, 1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
