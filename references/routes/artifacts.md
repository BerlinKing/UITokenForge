# Route: Offline HTML Workbenches & Products A/B/C/D

Load this playbook **only** when the user explicitly requests an offline HTML workbench, scan report, atomic framework editor, visual matrix, implementation history, or full project-wide inventory. Do **not** generate HTML for routine color, diff, or Sweep questions.

## 1. Choose the requested artifact (zero, one, or several)

A pilot never authorizes a project-wide workflow. Generate only what was requested:

| Product | Entry | Purpose | Primary Command / Reference |
| --- | --- | --- | --- |
| **A: 扫描报告** | `scan.html` (`style-library.html`) | Factual inventory, module/element locations, evidence-backed clues (no cleanup decisions) | `govern.mjs library <repo> --out <tmp-dir>` · `recon` |
| **B: 原子 Token 规范** | `token-spec.html` | Global editable taxonomy, semantic names, typed bindings, whole-framework confirmation | `scripts/framework.mjs` · [atomic-framework.md](../atomic-framework.md) |
| **C: 治理审计** | `governance-audit.html` | Contextual proposals against confirmed B, grouped manual decisions, batch history | `scripts/artifacts.mjs` · [artifact-workflow.md](../artifact-workflow.md) |
| **D: 治理报告** | `governance-report.html` | Final agreed-scope conclusion, actual diffs, residuals, visual regression evidence | `scripts/artifacts.mjs` · `regression` |

## 2. Mandatory pre-read contracts

- Before generating **any** HTML: read [fixed-html.md](../fixed-html.md). Use shipped `assets/artifacts/` templates via documented scripts; never recreate per-repository page styles or include remote scripts/fonts/styles.
- Before producing/updating A/B/C/D interfaces: read [artifact-workflow.md](../artifact-workflow.md).
- For detailed per-product rules (A inventory order, B color workflow & unified editor, C evidence graph & semantic fingerprint, D visual matrix, extraction rules): read [artifact-contracts.md](../artifact-contracts.md).
- For the 9-step project-wide workflow, capability boundaries, legacy commands, and completion checklist: read [optional-workflows.md](../optional-workflows.md).

## 3. Core artifact guardrails

- Output Product A outside the target repository (e.g., `mktemp -d`).
- Keep raw observations read-only; never claim legacy `review`/`implement` schema 2→1 pipelines are compatible without a tested converter (see [implementation-schema.md](../implementation-schema.md)).
- Always verify offline compliance (no remote requests, valid embedded scripts, template version/style hash present) before returning HTML deliverables.
