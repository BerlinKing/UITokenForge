import { generatedAt } from "../utils.mjs";
import { RATCHET_SCHEMA } from "./schema.mjs";

function p0Fingerprint(f) {
  return `${f.ruleId}|${f.file}|${f.value}`;
}

export function createRatchetBaseline(report) {
  const modules = {};
  for (const m of report.modules) {
    modules[m.module] = {
      p0: m.p0,
      t0: m.t0,
      t1: m.t1,
      t2: m.t2,
      total: m.total,
      locked: m.total === 0,
    };
  }
  const p0Fingerprints = [...new Set(
    report.findings
      .filter((f) => f.tier === "P0" && f.ruleId !== "token.retired-resurrection" && f.ruleId !== "stylesheet.frozen-unauthorized-import")
      .map(p0Fingerprint)
  )].sort();

  const frozenStylesheets = {};
  for (const fs of report.governance?.frozenStylesheets ?? []) {
    frozenStylesheets[fs.path] = {
      exists: Boolean(fs.exists),
      lineCount: fs.lineCount ?? 0,
      allowedImporters: [...(fs.allowedImporters ?? [])].sort(),
      actualImporters: [...(fs.actualImporters ?? [])].sort(),
      controlSelectorFingerprints: [...(fs.controlSelectorFingerprints ?? [])].sort(),
    };
  }

  return {
    schema: RATCHET_SCHEMA,
    project: report.project,
    specVersion: report.specVersion,
    scope: report.scope,
    acceptedAt: generatedAt(),
    totals: { ...report.totals },
    retiredTokensCount: report.governance?.retiredTokensCount ?? 0,
    frozenStylesheets,
    modules,
    p0Fingerprints,
  };
}

export function compareRatchetBaseline(report, baseline) {
  if (!baseline || baseline.schema !== RATCHET_SCHEMA) {
    throw new Error(`Invalid ratchet baseline: expected schema "${RATCHET_SCHEMA}"`);
  }

  const violations = [];
  const moduleDeltas = [];
  const baselineModules = baseline.modules ?? {};
  const currentByModule = new Map(report.modules.map((m) => [m.module, m]));
  const allModuleNames = [...new Set([...Object.keys(baselineModules), ...currentByModule.keys()])].sort();

  for (const name of allModuleNames) {
    const base = baselineModules[name] ?? null;
    const curr = currentByModule.get(name) ?? { module: name, p0: 0, t0: 0, t1: 0, t2: 0, total: 0 };
    const prevTotal = base ? base.total : 0;
    const delta = curr.total - prevTotal;
    const locked = Boolean(base?.locked || (base && base.total === 0));

    moduleDeltas.push({
      module: name,
      previous: prevTotal,
      current: curr.total,
      delta,
      locked,
      regressed: (locked && curr.total > 0) || (base ? curr.total > base.total : curr.total > 0),
    });

    if (locked && curr.total > 0) {
      violations.push({
        type: "locked-module-regressed",
        module: name,
        message: `Locked clean module "${name}" regressed from 0 to ${curr.total}`,
      });
    } else if (base && curr.total > base.total) {
      violations.push({
        type: "module-count-increased",
        module: name,
        message: `Module "${name}" violations increased from ${base.total} to ${curr.total} (+${delta})`,
      });
    } else if (!base && curr.total > 0) {
      violations.push({
        type: "new-module-with-violations",
        module: name,
        message: `New module "${name}" introduced ${curr.total} violation(s)`,
      });
    }
  }

  // Unexemptable retired token resurrections ALWAYS fail ratchet regardless of baseline
  const retiredFindings = report.findings.filter((f) => f.ruleId === "token.retired-resurrection");
  for (const f of retiredFindings) {
    violations.push({
      type: "retired-token-resurrection",
      module: f.module,
      file: f.file,
      line: f.line,
      ruleId: f.ruleId,
      message: `Retired token "${f.value}" resurrected at ${f.file}:${f.line} (cannot be exempted by baseline)`,
    });
  }

  // Unexemptable unauthorized frozen stylesheet imports ALWAYS fail ratchet
  const unauthorizedFrozenFindings = report.findings.filter((f) => f.ruleId === "stylesheet.frozen-unauthorized-import");
  for (const f of unauthorizedFrozenFindings) {
    violations.push({
      type: "frozen-unauthorized-import",
      module: f.module,
      file: f.file,
      line: f.line,
      ruleId: f.ruleId,
      message: `Unauthorized import of frozen stylesheet "${f.value}" at ${f.file}:${f.line}`,
    });
  }

  // Frozen stylesheets monotonic shrink check: allowedImporters may never expand; new control selectors forbidden
  const baseFrozen = baseline.frozenStylesheets ?? {};
  for (const fs of report.governance?.frozenStylesheets ?? []) {
    const prev = baseFrozen[fs.path];
    if (!prev) continue;
    const prevAllowed = new Set(prev.allowedImporters ?? []);
    const addedImporters = (fs.allowedImporters ?? []).filter((imp) => !prevAllowed.has(imp));
    for (const added of addedImporters) {
      violations.push({
        type: "frozen-allowlist-expanded",
        file: fs.path,
        message: `Frozen stylesheet "${fs.path}" expanded allowedImporters with "${added}" (allowlist may only shrink)`,
      });
    }
    if (fs.forbidNewControlSelectors) {
      const prevCtrl = new Set(prev.controlSelectorFingerprints ?? []);
      const addedCtrl = (fs.controlSelectorFingerprints ?? []).filter((fp) => !prevCtrl.has(fp));
      for (const fp of addedCtrl) {
        violations.push({
          type: "frozen-new-control-selector",
          file: fs.path,
          message: `Frozen stylesheet "${fs.path}" introduced new control visual selector "${fp}"`,
        });
      }
    }
  }

  const knownP0 = new Set(baseline.p0Fingerprints ?? []);
  const newP0Findings = report.findings.filter(
    (f) =>
      f.tier === "P0" &&
      f.ruleId !== "token.retired-resurrection" &&
      f.ruleId !== "stylesheet.frozen-unauthorized-import" &&
      !knownP0.has(p0Fingerprint(f))
  );
  for (const f of newP0Findings) {
    violations.push({
      type: "new-p0-finding",
      module: f.module,
      file: f.file,
      line: f.line,
      ruleId: f.ruleId,
      message: `New P0 ${f.ruleId} at ${f.file}:${f.line} (${f.value})`,
    });
  }

  return {
    schema: "uitokenforge.ratchet-check/2",
    checkedAt: generatedAt(),
    project: report.project,
    passed: violations.length === 0,
    totalDelta: report.totals.total - (baseline.totals?.total ?? 0),
    previousTotal: baseline.totals?.total ?? 0,
    currentTotal: report.totals.total,
    newP0Count: newP0Findings.length + retiredFindings.length + unauthorizedFrozenFindings.length,
    moduleDeltas,
    violations,
  };
}

export function formatRatchetTerminal(result) {
  const lines = [];
  const status = result.passed ? "PASS" : "FAIL";
  const sign = result.totalDelta > 0 ? `+${result.totalDelta}` : `${result.totalDelta}`;
  lines.push(`Ratchet Check [${status}] — ${result.project}: ${result.previousTotal} -> ${result.currentTotal} (${sign})`);
  lines.push("");
  for (const m of result.moduleDeltas) {
    const d = m.delta > 0 ? `+${m.delta}` : `${m.delta}`;
    const tag = m.regressed ? " [REGRESSED]" : m.current === 0 ? " [LOCKED 0]" : m.delta < 0 ? " [IMPROVED]" : "";
    lines.push(`  ${m.module.padEnd(28)} ${String(m.previous).padStart(4)} -> ${String(m.current).padStart(4)} (${d.padStart(4)})${tag}`);
  }
  if (result.violations.length > 0) {
    lines.push("");
    lines.push(`Violations (${result.violations.length}):`);
    for (const v of result.violations) {
      lines.push(`  - [${v.type}] ${v.message}`);
    }
  }
  return lines.join("\n");
}
