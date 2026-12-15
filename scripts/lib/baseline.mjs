import { POLICY_HASH } from "./rules.mjs";
import { generatedAt, sha, stableSort } from "./utils.mjs";

export function createBaseline(report) {
  return {
    schemaVersion: 1,
    policyHash: POLICY_HASH,
    acceptedAt: generatedAt(),
    repoId: report.repoId,
    reportId: report.reportId,
    findings: report.findings.map((finding) => ({
      fingerprint: finding.fingerprint,
      ruleId: finding.ruleId,
      severity: finding.severity,
      file: finding.file,
      evidence: finding.evidence,
    })),
  };
}

// A fingerprint identifies a class of findings. Each occurrence consumes one
// baseline slot, so duplicating an existing violation is still a new issue.
export function compareOccurrences(current, previous) {
  const remaining = new Map();
  for (const item of previous) {
    if (!remaining.has(item.fingerprint)) remaining.set(item.fingerprint, []);
    remaining.get(item.fingerprint).push(item);
  }
  const unchanged = [], added = [];
  for (const item of current) {
    const match = remaining.get(item.fingerprint)?.pop();
    (match ? unchanged : added).push(item);
  }
  return { unchanged, added, stale: [...remaining.values()].flat() };
}

export function compareBaseline(report, baseline) {
  const { unchanged, added, stale } = compareOccurrences(report.findings, baseline.findings ?? []);
  return {
    schemaVersion: 1,
    repoId: report.repoId,
    baselineRepoId: baseline.repoId ?? null,
    policyHash: POLICY_HASH,
    baselinePolicyHash: baseline.policyHash ?? null,
    policyDrift: baseline.policyHash !== POLICY_HASH,
    repoMismatch: Boolean(baseline.repoId && baseline.repoId !== report.repoId),
    unchanged: stableSort(unchanged, (item) => item.fingerprint),
    new: stableSort(added, (item) => item.fingerprint),
    stale: stableSort(stale, (item) => item.fingerprint),
    gateFindings: stableSort(added.filter((item) => item.severity === "high" && item.confidence >= 0.9), (item) => item.fingerprint),
    comparisonId: sha(`${report.reportId}:${baseline.reportId ?? "unknown"}:${POLICY_HASH}`, 24),
  };
}
