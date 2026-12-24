#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { auditRepository } from "./lib/audit.mjs";
import { reconRepository, writeRecon } from "./lib/element-recon.mjs";
import { compareBaseline, createBaseline } from "./lib/baseline.mjs";
import { validateReviewBrief } from "./lib/brief.mjs";
import { formatContractSyncTerminal, verifyContract } from "./lib/contract-sync.mjs";
import { formatDeadCssTerminal, scanDeadCss } from "./lib/dead-css.mjs";
import { submitGovernance } from "./lib/delivery.mjs";
import { implementGovernance } from "./lib/implementation.mjs";
import { extractStyleLibrary, styleLibraryFromReport } from "./lib/library.mjs";
import { librarySummary, writeStyleLibrary } from "./lib/library-report.mjs";
import { createGovernanceSnapshot } from "./lib/governance-snapshot.mjs";
import { createVisualRegression, writeVisualRegression } from "./lib/regression.mjs";
import { terminalSummary, writeReportArtifacts } from "./lib/report.mjs";
import { buildTokenContract } from "./lib/token-contract.mjs";
import { inspectSweepGaps, sweepRepository } from "./lib/sweep/engine.mjs";
import { applySweepFixes } from "./lib/sweep/fixer.mjs";
import { formatGapsTerminal, formatHtmlDashboard, formatMarkdownReport, formatTerminalReport } from "./lib/sweep/format.mjs";
import { discoverProject, formatInitTerminal, writeInitArtifacts } from "./lib/sweep/init.mjs";
import { compareRatchetBaseline, createRatchetBaseline, formatRatchetTerminal } from "./lib/sweep/ratchet.mjs";
import { formatVerifyCascadeTerminal, verifyCascadeForFile } from "./lib/sweep/tailwind-cascade.mjs";
import { readJson } from "./lib/utils.mjs";

function usage() {
  return `Usage:
  govern.mjs asset inspect|delete <repo> <name> [--plan <id>]
  govern.mjs asset status|restore <repo> <backup-id>
  govern.mjs migrate preview|verify|apply <repo> --old --new [--spec <reviewed-batch.json>] [--only 1,3] [--url <url> | --serve-port <port>] [--checks test,build] [--plan <id>]
  govern.mjs token <repo> --variable [--to --target] [--scope <path>] [--spec <relative.json>] [--json]
  govern.mjs tailwind <repo> --preset <path> --tokens <path> [--scope <path>] [--compiled-stdin] [--json | --patch]
  govern.mjs components <repo> [--scope <path>] [--name Button] [--owner <file>] [--contract <file.json>] [--json | --html]
  govern.mjs components <repo> --contract <file.json> (--emit-baseline [--baseline <file.json>] | --baseline <file.json> [--exceptions <file.json>] [--enforce] [--json])
  govern.mjs design <repo> [--scope <path>] [--spec <relative.json>] [--filter <term>] [--json]
  govern.mjs map <repo> [--scope <path>] [--recon <element-scope.json>] [--previous <map.json>] [--json]
  govern.mjs changes <repo> [--scope <path>] [--base <revision>] [--staged] [--json]
  govern.mjs plan <repo> --task '<JSON>' [--json]
  govern.mjs library <repo> --out <directory>
  govern.mjs review <repo> --out <directory>
  govern.mjs recon <repo> --scope <element-scope.json> --out <directory> [--typescript <typescript.js>]
  govern.mjs snapshot <repo> --out <snapshot.json>
  govern.mjs implement <repo> --decisions <decisions.json> --contract <token-contract.json> --out <directory> [--write] [--allow-runtime-delete] [--allow-cross-file-merge]
  govern.mjs regression --before <snapshot.json> --after <snapshot.json> --manifest <visual-manifest.json> --out <directory>
  govern.mjs submit <repo> --ledger <implementation-ledger.json> --out <directory> [--base <branch>] [--branch <branch>] [--create]
  govern.mjs audit <repo> [--json]
  govern.mjs report <repo> --out <directory>  # alias of library
  govern.mjs baseline accept <repo> --out <baseline.json>
  govern.mjs baseline status <repo> --baseline <baseline.json> [--json]
  govern.mjs check <repo> --baseline <baseline.json> [--json]
  govern.mjs brief validate <review-brief.json>
  govern.mjs decisions validate <govern-ui-decisions.json>
  govern.mjs sweep init <repo> [--out <dir>] [--force] [--json]
  govern.mjs sweep <repo> [--spec <spec.json>] [--registry <registry.json>] [--scope <dir>] [--json] [--md <file>] [--html [file]] [--out <dir>]
  govern.mjs sweep accept <repo> --out <ratchet.json> [--spec <spec.json>] [--registry <registry.json>] [--scope <dir>]
  govern.mjs sweep check <repo> --baseline <ratchet.json> [--spec <spec.json>] [--registry <registry.json>] [--scope <dir>] [--json]
  govern.mjs sweep fix <repo> [--spec <spec.json>] [--registry <registry.json>] [--scope <dir>] [--tiers T0] [--write] [--json]
  govern.mjs sweep gaps <repo> [--spec <spec.json>] [--registry <registry.json>] [--gap <gapId>] [--status open|resolved|wont-fix|all] [--json]
  govern.mjs sweep verify-cascade <file> [--cwd <dir>] [--repo <dir>] [--json]
  govern.mjs verify-contract <repo> --spec <spec.json> [--machine-contract <file>] [--component-entry <file>] [--json]
  govern.mjs dead-css <repo> [--scope <path>] [--json]`;
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return null;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function validateDecisions(value) {
  const errors = [];
  if (value?.schemaVersion !== 4) errors.push("schemaVersion must be 4");
  if (typeof value?.reportId !== "string" || !value.reportId) errors.push("reportId is required");
  if (typeof value?.repoId !== "string" || !value.repoId) errors.push("repoId is required");
  if (value?.status !== "draft") errors.push("status must remain draft until the user explicitly authorizes implementation");
  if (!Array.isArray(value?.batchApprovals)) errors.push("batchApprovals must be an array");
  if (!Array.isArray(value?.tokenLifecycleDecisions)) errors.push("tokenLifecycleDecisions must be an array");
  if (value?.directStyleDecisions != null && !Array.isArray(value.directStyleDecisions)) errors.push("directStyleDecisions must be an array when present");
  for (const [index, decision] of (value?.tokenLifecycleDecisions ?? []).entries()) {
    if (typeof decision.lifecycleId !== "string" || !decision.lifecycleId) errors.push(`tokenLifecycleDecisions[${index}].lifecycleId is required`);
    if (!new Set(["migrate", "merge", "delete"]).has(decision.action)) errors.push(`tokenLifecycleDecisions[${index}].action is invalid`);
  }
  for (const [index, decision] of (value?.directStyleDecisions ?? []).entries()) {
    if (typeof decision.directStyleId !== "string" || !decision.directStyleId) errors.push(`directStyleDecisions[${index}].directStyleId is required`);
    if (!new Set(["migrate", "scope", "create", "verify"]).has(decision.action)) errors.push(`directStyleDecisions[${index}].action is invalid`);
  }
  return { valid: errors.length === 0, errors };
}

async function main() {
  const args = process.argv.slice(2);
  const [command, subcommand] = args;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  if (command === "asset") {
    const { assetCli } = await import("./lib/asset-command.mjs");
    return assetCli(args.slice(1));
  }
  if (command === "migrate") {
    const { migrationCli } = await import("./lib/migration.mjs");
    return migrationCli(args.slice(1));
  }
  if (command === "components" || command === "map" || command === "changes" || command === "design" || command === "tailwind" || command === "token") {
    const { runLocal } = await import("./lib/local-command.mjs");
    await runLocal(args);
    return;
  }

  if (command === "plan") {
    if (!subcommand || args[2] !== "--task" || !args[3] || args.length > 5 || (args.length === 5 && args[4] !== "--json")) {
      throw new Error("Expected plan <repo> --task '<JSON>' [--json] (read-only)");
    }
    const { planTask, formatPlan } = await import("./lib/plan.mjs");
    const plan = await planTask(subcommand, JSON.parse(args[3]));
    if (args[4] === "--json" || plan.task.delivery === "json") printJson(plan);
    else process.stdout.write(`${formatPlan(plan)}\n`);
    return;
  }

  if (command === "audit") {
    if (!subcommand) throw new Error("audit requires a repository path");
    const report = await auditRepository(subcommand);
    if (args.includes("--json")) printJson(report);
    else process.stdout.write(`${terminalSummary(report)}\n`);
    return;
  }

  if (command === "library" || command === "report") {
    if (!subcommand) throw new Error(`${command} requires a repository path`);
    const output = option(args, "--out");
    if (!output) throw new Error(`${command} requires --out <directory>`);
    const library = await extractStyleLibrary(subcommand);
    const moduleMapFile = option(args, '--module-map');
    if (moduleMapFile) {
      const map = await readJson(path.resolve(moduleMapFile));
      if (map.schema !== 'governui.module-map/1' || map.project !== library.project.name || !Array.isArray(map.modules) || map.modules.some(m => typeof m.name !== 'string' || !Array.isArray(m.sourceBoundaries) || m.sourceBoundaries.some(p => typeof p !== 'string' || !p))) throw new Error('Invalid module map or project mismatch');
      library.moduleMap = map;
    }
    const files = await writeStyleLibrary(library, output);
    process.stdout.write(`${librarySummary(library)}\n`);
    printJson(files);
    return;
  }

  if (command === "review") {
    if (!subcommand) throw new Error("review requires a repository path");
    const output = option(args, "--out");
    if (!output) throw new Error("review requires --out <directory>");
    const repoRoot = path.resolve(subcommand);
    const report = await auditRepository(repoRoot, { collectOptions: { includeAssetDirectories: true }, includeRawValues: true });
    const library = await styleLibraryFromReport(report, repoRoot);
    const tokenContract = buildTokenContract(library);
    const files = await writeReportArtifacts(report, output, { tokenContract, styleLibrary: library });
    process.stdout.write(`${terminalSummary(report)}\n`);
    printJson(files);
    return;
  }

  if (command === "recon") {
    const scope = option(args, "--scope");
    const output = option(args, "--out");
    if (!subcommand || !scope || !output) throw new Error("recon requires <repo> --scope <element-scope.json> --out <directory>");
    const report = await reconRepository(path.resolve(subcommand), await readJson(scope), { typescript: option(args, "--typescript") });
    printJson({ summary: report.summary, files: await writeRecon(report, output) });
    return;
  }

  if (command === "snapshot") {
    if (!subcommand) throw new Error("snapshot requires a repository path");
    const output = option(args, "--out");
    if (!output) throw new Error("snapshot requires --out <snapshot.json>");
    const snapshot = createGovernanceSnapshot(await extractStyleLibrary(subcommand));
    const absolute = path.resolve(output);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    process.stdout.write(`Governance snapshot written to ${absolute}\n`);
    return;
  }

  if (command === "implement") {
    if (!subcommand) throw new Error("implement requires a repository path");
    const decisionsFile = option(args, "--decisions");
    const contractFile = option(args, "--contract");
    const output = option(args, "--out");
    if (!decisionsFile || !contractFile || !output) throw new Error("implement requires --decisions <decisions.json> --contract <token-contract.json> --out <directory>");
    printJson(await implementGovernance({
      repoRoot: subcommand,
      decisionsFile,
      contractFile,
      outputDir: output,
      write: args.includes("--write"),
      allowDirty: args.includes("--allow-dirty"),
      allowRuntimeDelete: args.includes("--allow-runtime-delete"),
      allowCrossFileMerge: args.includes("--allow-cross-file-merge"),
    }));
    return;
  }

  if (command === "regression") {
    const beforePath = option(args, "--before");
    const afterPath = option(args, "--after");
    const manifestPath = option(args, "--manifest");
    const output = option(args, "--out");
    if (!beforePath || !afterPath || !manifestPath || !output) throw new Error("regression requires --before <snapshot.json> --after <snapshot.json> --manifest <visual-manifest.json> --out <directory>");
    const [before, after, manifest] = await Promise.all([readJson(path.resolve(beforePath)), readJson(path.resolve(afterPath)), readJson(path.resolve(manifestPath))]);
    const regression = await createVisualRegression(before, after, manifest, path.dirname(path.resolve(manifestPath)));
    printJson(await writeVisualRegression(regression, output));
    return;
  }

  if (command === "submit") {
    if (!subcommand) throw new Error("submit requires a repository path");
    const ledgerFile = option(args, "--ledger");
    const output = option(args, "--out");
    if (!ledgerFile || !output) throw new Error("submit requires --ledger <implementation-ledger.json> --out <directory>");
    printJson(await submitGovernance({
      repoRoot: subcommand,
      ledgerFile,
      outputDir: output,
      base: option(args, "--base") || "main",
      branch: option(args, "--branch"),
      title: option(args, "--title"),
      commitMessage: option(args, "--commit-message"),
      create: args.includes("--create"),
    }));
    return;
  }

  if (command === "baseline" && subcommand === "accept") {
    const repo = args[2];
    const output = option(args, "--out");
    if (!repo || !output) throw new Error("baseline accept requires <repo> --out <baseline.json>");
    const report = await auditRepository(repo);
    const baseline = createBaseline(report);
    const absolute = path.resolve(output);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
    process.stdout.write(`Baseline accepted at ${absolute}\n`);
    return;
  }

  if ((command === "baseline" && subcommand === "status") || command === "check") {
    const repo = command === "check" ? subcommand : args[2];
    const baselinePath = option(args, "--baseline");
    if (!repo || !baselinePath) throw new Error(`${command === "check" ? "check" : "baseline status"} requires <repo> --baseline <baseline.json>`);
    const [report, baseline] = await Promise.all([auditRepository(repo), readJson(path.resolve(baselinePath))]);
    const comparison = compareBaseline(report, baseline);
    if (args.includes("--json")) printJson(comparison);
    else {
      process.stdout.write([
        `Unchanged: ${comparison.unchanged.length}`,
        `New: ${comparison.new.length}`,
        `Stale: ${comparison.stale.length}`,
        `Gate findings: ${comparison.gateFindings.length}`,
        `Policy drift: ${comparison.policyDrift ? "yes" : "no"}`,
        `Repository mismatch: ${comparison.repoMismatch ? "yes" : "no"}`,
      ].join("\n") + "\n");
    }
    if (command === "check" && (comparison.gateFindings.length || comparison.policyDrift || comparison.repoMismatch)) process.exitCode = 2;
    return;
  }

  if (command === "decisions" && subcommand === "validate") {
    const file = args[2];
    if (!file) throw new Error("decisions validate requires a JSON file");
    const result = validateDecisions(await readJson(path.resolve(file)));
    printJson(result);
    if (!result.valid) process.exitCode = 2;
    return;
  }

  if (command === "dead-css") {
    if (!subcommand) throw new Error("dead-css requires a repository path");
    const report = await scanDeadCss(subcommand, { scope: option(args, "--scope") });
    if (args.includes("--json")) printJson(report);
    else process.stdout.write(`${formatDeadCssTerminal(report)}\n`);
    return;
  }

  if (command === "verify-contract") {
    if (!subcommand) throw new Error("verify-contract requires a repository path");
    const specPath = option(args, "--spec");
    if (!specPath) throw new Error("verify-contract requires --spec <spec.json>");
    const machineContractFile = option(args, "--machine-contract");
    const componentEntry = option(args, "--component-entry");
    const result = await verifyContract(subcommand, {
      specPath,
      ...(machineContractFile ? { machineContractFile } : {}),
      ...(componentEntry ? { componentEntryFiles: componentEntry.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
    });
    if (args.includes("--json")) printJson(result);
    else process.stdout.write(`${formatContractSyncTerminal(result)}\n`);
    if (!result.passed) process.exitCode = 2;
    return;
  }

  if (command === "sweep") {
    if (subcommand === "verify-cascade") {
      const targetFile = args[2];
      if (!targetFile) throw new Error("sweep verify-cascade requires a file path");
      const result = await verifyCascadeForFile(targetFile, {
        cwd: option(args, "--cwd") || process.cwd(),
        repoRoot: option(args, "--repo"),
      });
      if (args.includes("--json")) printJson(result);
      else process.stdout.write(`${formatVerifyCascadeTerminal(result)}\n`);
      if (!result.passed) process.exitCode = 2;
      return;
    }

    const isAction = subcommand === "init" || subcommand === "accept" || subcommand === "check" || subcommand === "fix" || subcommand === "gaps";
    const repo = isAction ? args[2] : subcommand;
    if (!repo) throw new Error("sweep requires a repository path");

    if (subcommand === "init") {
      const discovery = await discoverProject(repo);
      const outDir = option(args, "--out");
      const written = outDir
        ? await writeInitArtifacts(discovery, outDir, { force: args.includes("--force") })
        : null;
      if (args.includes("--json")) printJson({ ...discovery, written });
      else process.stdout.write(`${formatInitTerminal(discovery, written)}\n`);
      return;
    }

    const sweepOpts = {
      specPath: option(args, "--spec"),
      registryPath: option(args, "--registry"),
      scope: option(args, "--scope"),
    };

    if (subcommand === "accept") {
      const output = option(args, "--out");
      if (!output) throw new Error("sweep accept requires --out <ratchet.json>");
      const report = await sweepRepository(repo, sweepOpts);
      const baseline = createRatchetBaseline(report);
      const absolute = path.resolve(output);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
      process.stdout.write(`Ratchet baseline written to ${absolute} (total: ${baseline.totals.total})\n`);
      return;
    }

    if (subcommand === "check") {
      const baselinePath = option(args, "--baseline");
      if (!baselinePath) throw new Error("sweep check requires --baseline <ratchet.json>");
      const [report, baseline] = await Promise.all([
        sweepRepository(repo, sweepOpts),
        readJson(path.resolve(baselinePath)),
      ]);
      const comparison = compareRatchetBaseline(report, baseline);
      if (args.includes("--json")) printJson(comparison);
      else process.stdout.write(`${formatRatchetTerminal(comparison)}\n`);
      if (!comparison.passed) process.exitCode = 2;
      return;
    }

    if (subcommand === "gaps") {
      const gapsResult = await inspectSweepGaps(repo, {
        ...sweepOpts,
        gapId: option(args, "--gap"),
        status: option(args, "--status") || "all",
      });
      if (args.includes("--json")) printJson(gapsResult);
      else process.stdout.write(`${formatGapsTerminal(gapsResult)}\n`);
      if (gapsResult.summary.withRedlineViolations > 0) process.exitCode = 2;
      return;
    }

    if (subcommand === "fix") {
      const tiersArg = option(args, "--tiers");
      const tiers = tiersArg ? tiersArg.split(",").map((s) => s.trim()).filter(Boolean) : ["T0"];
      const write = args.includes("--write");
      const report = await sweepRepository(repo, sweepOpts);
      const result = await applySweepFixes(repo, report, { write, tiers });
      if (args.includes("--json")) printJson(result);
      else {
        process.stdout.write(
          `Sweep Fix (${write ? "WRITE" : "DRY-RUN"}, tiers=${result.tiers.join(",")}): ` +
          `${result.replacementsApplied} replacements across ${result.filesChanged} files (skipped: ${result.skippedCount})\n`
        );
        for (const d of result.diffs) {
          process.stdout.write(`  ${d.file} (${d.changes.length} changes)\n`);
        }
      }
      return;
    }

    const report = await sweepRepository(repo, sweepOpts);
    const outDir = option(args, "--out");
    const mdFile = option(args, "--md");
    const htmlFlagIndex = args.indexOf("--html");
    const htmlNext = htmlFlagIndex >= 0 ? args[htmlFlagIndex + 1] : null;
    const htmlFile = htmlFlagIndex >= 0 && htmlNext && !htmlNext.startsWith("--") ? htmlNext : null;
    const wantsHtml = htmlFlagIndex >= 0;

    if (outDir) {
      const absOut = path.resolve(outDir);
      await mkdir(absOut, { recursive: true });
      await writeFile(path.join(absOut, "sweep-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
      await writeFile(path.join(absOut, "sweep-report.md"), `${formatMarkdownReport(report)}\n`, "utf8");
      if (wantsHtml && !htmlFile) {
        await writeFile(path.join(absOut, "sweep-dashboard.html"), formatHtmlDashboard(report), "utf8");
      }
    }
    if (mdFile) {
      const absMd = path.resolve(mdFile);
      await mkdir(path.dirname(absMd), { recursive: true });
      await writeFile(absMd, `${formatMarkdownReport(report)}\n`, "utf8");
    }
    if (htmlFile) {
      const absHtml = path.resolve(htmlFile);
      await mkdir(path.dirname(absHtml), { recursive: true });
      await writeFile(absHtml, formatHtmlDashboard(report), "utf8");
    } else if (wantsHtml && !outDir) {
      throw new Error("--html requires either a file path or --out <dir>");
    }

    if (args.includes("--json")) printJson(report);
    else process.stdout.write(`${formatTerminalReport(report)}\n`);
    return;
  }

  if (command === "brief" && subcommand === "validate") {
    const file = args[2];
    if (!file) throw new Error("brief validate requires a JSON file");
    const result = validateReviewBrief(await readJson(path.resolve(file)));
    printJson(result);
    if (!result.valid) process.exitCode = 2;
    return;
  }

  throw new Error(`Unknown command\n${usage()}`);
}

main().catch((error) => {
  process.stderr.write(`govern-ui: ${error.message}\n`);
  process.exitCode = 1;
});
