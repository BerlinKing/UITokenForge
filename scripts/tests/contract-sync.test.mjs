import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatContractSyncTerminal, verifyContract } from "../lib/contract-sync.mjs";
import { SPEC_SCHEMA } from "../lib/sweep/schema.mjs";

const GOVERN_CLI = fileURLToPath(new URL("../govern.mjs", import.meta.url));

async function createTempRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-contract-sync-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

function makeSyncedSpec() {
  return {
    schema: SPEC_SCHEMA,
    project: "sync-demo",
    version: "2.0",
    tokenDefinitionFiles: ["packages/ui/src/tokens.css"],
    canonicalTokens: {
      "--color-surface-primary": { property: "background", requireDark: true },
      "--color-text-primary": { property: "text", requireDark: true },
    },
    primitives: ["--color-neutral-0", "--color-neutral-900"],
    retiredTokens: ["--legacy-surface-v1"],
    contractSync: {
      machineContractFile: "packages/ui/design-system.json",
      componentEntryFiles: ["packages/ui/src/index.ts"],
    },
  };
}

const BASE_FILES = {
  "packages/ui/src/tokens.css": `
    :root {
      --color-neutral-0: #ffffff;
      --color-neutral-900: #111111;
      --color-surface-primary: var(--color-neutral-0);
      --color-text-primary: var(--color-neutral-900);
    }
    .dark {
      --color-surface-primary: var(--color-neutral-900);
      --color-text-primary: var(--color-neutral-0);
    }
  `,
  "packages/ui/src/Button.tsx": `
    export type ButtonProps = { label: string };
    export function Button({ label }: ButtonProps) { return label; }
    export const buttonHelper = () => "helper";
  `,
  "packages/ui/src/Input.tsx": `
    export const Input = () => null;
  `,
  "packages/ui/src/index.ts": `
    export * from "./Button";
    export { Input } from "./Input";
  `,
  "packages/ui/design-system.json": JSON.stringify(
    {
      tokens: [
        "--color-surface-primary",
        "--color-text-primary",
        "--color-neutral-0",
        "--color-neutral-900",
      ],
      components: [{ name: "Button" }, { name: "Input" }],
    },
    null,
    2
  ),
};

test("T4 verify-contract passes with exit code 0 when tokens, retired list, exports, and machine contract are synced", async () => {
  const repo = await createTempRepo({
    ...BASE_FILES,
    "spec.json": JSON.stringify(makeSyncedSpec(), null, 2),
  });

  try {
    const result = await verifyContract(repo, { specPath: path.join(repo, "spec.json") });
    assert.equal(result.passed, true);
    assert.equal(result.summary.totalIssues, 0);
    assert.equal(result.stats.exportedComponentsFound, 2);
    assert.match(formatContractSyncTerminal(result), /Contract Sync Verification \[PASS\]/);

    const cli = spawnSync(
      process.execPath,
      [GOVERN_CLI, "verify-contract", repo, "--spec", path.join(repo, "spec.json"), "--json"],
      { encoding: "utf8" }
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).passed, true);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("T4 verify-contract detects unregistered source tokens, ghost tokens, retired conflicts, and contract/export drift with exit code 2", async () => {
  const driftedSpec = makeSyncedSpec();
  // Ghost token declared in spec but missing from CSS
  driftedSpec.canonicalTokens["--color-ghost-border"] = { property: "stroke", requireDark: false };
  // Retired token conflicting with canonicalTokens AND defined in CSS
  driftedSpec.retiredTokens.push("--color-text-primary");

  const repo = await createTempRepo({
    ...BASE_FILES,
    "packages/ui/src/tokens.css": `
      :root {
        --color-neutral-0: #ffffff;
        --color-neutral-900: #111111;
        --color-surface-primary: var(--color-neutral-0);
        --color-text-primary: var(--color-neutral-900);
        --color-unsynced-accent: #5144e9;
        --legacy-surface-v1: #cccccc;
      }
    `,
    "packages/ui/src/Dialog.tsx": `
      export function Dialog() { return null; }
    `,
    "packages/ui/src/index.ts": `
      export * from "./Button";
      export { Dialog } from "./Dialog";
    `,
    "packages/ui/design-system.json": JSON.stringify(
      {
        tokens: ["--color-surface-primary", "--color-stale-in-contract"],
        components: ["Button", "Input"],
      },
      null,
      2
    ),
    "spec.json": JSON.stringify(driftedSpec, null, 2),
  });

  try {
    const result = await verifyContract(repo, { specPath: path.join(repo, "spec.json") });
    assert.equal(result.passed, false);

    // 1. Unregistered source token (--color-unsynced-accent)
    assert.equal(result.diffs.unregisteredSourceTokens.length, 1);
    assert.equal(result.diffs.unregisteredSourceTokens[0].token, "--color-unsynced-accent");
    assert.equal(result.diffs.unregisteredSourceTokens[0].file, "packages/ui/src/tokens.css");
    assert.ok(result.diffs.unregisteredSourceTokens[0].line > 1);

    // 2. Ghost token (--color-ghost-border)
    assert.equal(result.diffs.ghostTokens.length, 1);
    assert.equal(result.diffs.ghostTokens[0].token, "--color-ghost-border");

    // 3. Retired conflicts: --legacy-surface-v1 in CSS, --color-text-primary in canonicalTokens & CSS
    assert.ok(
      result.diffs.retiredConflicts.some(
        (c) => c.token === "--legacy-surface-v1" && c.conflictWith === "tokenDefinitionFiles" && c.line > 1
      )
    );
    assert.ok(
      result.diffs.retiredConflicts.some(
        (c) => c.token === "--color-text-primary" && c.conflictWith === "canonicalTokens"
      )
    );
    assert.ok(
      result.diffs.retiredConflicts.some(
        (c) => c.token === "--color-text-primary" && c.conflictWith === "tokenDefinitionFiles"
      )
    );

    // 4. Machine contract token drift & component export drift
    assert.ok(result.diffs.machineContractTokens.extraInContract.some((x) => x.token === "--color-stale-in-contract"));
    assert.ok(result.diffs.machineContractTokens.missingInContract.some((x) => x.token === "--color-neutral-0"));
    assert.ok(result.diffs.componentExports.missingInContract.some((x) => x.component === "Dialog"));
    assert.ok(result.diffs.componentExports.missingInExports.some((x) => x.component === "Input"));

    const terminal = formatContractSyncTerminal(result);
    assert.match(terminal, /Contract Sync Verification \[FAIL\]/);
    assert.match(terminal, /--color-unsynced-accent/);
    assert.match(terminal, /--color-ghost-border/);
    assert.match(terminal, /--legacy-surface-v1/);
    assert.match(terminal, /Dialog/);

    // CLI returns non-zero exit code 2
    const cli = spawnSync(
      process.execPath,
      [GOVERN_CLI, "verify-contract", repo, "--spec", path.join(repo, "spec.json"), "--json"],
      { encoding: "utf8" }
    );
    assert.equal(cli.status, 2);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.passed, false);
    assert.ok(parsed.summary.totalIssues >= 6);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
