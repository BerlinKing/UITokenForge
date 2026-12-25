# Optional deliverables and historical formats

All script paths are relative to the Skill root. Never run legacy write commands in Agent sessions.

- Detailed A/B/C/D specifications, Color workflow, Product B editor rules, and extraction rules live in [artifact-contracts.md](artifact-contracts.md).
- Graphic/icon asset retirement gates live in [asset-deprecation.md](asset-deprecation.md).
- Spec-driven v2 Sweep mode lives in [routes/sweep-govern.md](routes/sweep-govern.md) and [sweep-contract.md](sweep-contract.md).

## Choose the mode

Products A/B/C/D are distinct views of the same versioned project evidence and decisions, not independent sources of truth. Generate only requested products; a pilot does not authorize a project-wide workflow.

**Fixed presentation:** Read [fixed-html.md](fixed-html.md) before generating HTML. Use shipped `assets/artifacts/` templates via documented scripts; never recreate per-repository styles. Verify template version/style hash; report missing packages instead of improvising a layout.

- **Product A (扫描报告)**: factual inventory, module/element locations and evidence-backed clues (no cleanup decisions). Entry: `scan.html` (`style-library.html`) via `library`; `recon` supplies detail.
- **Product B (设计原子 Token 规范)**: global editable taxonomy, semantic names, typed bindings, themes/states and confirmed revisions. Entry: `token-spec.html` via `scripts/framework.mjs`.
- **Product C (治理审计)**: contextual proposals against confirmed B, grouped manual decisions and batch history. Entry: `governance-audit.html` via `scripts/artifacts.mjs`.
- **Product D (治理报告)**: final agreed-scope conclusion, actual diffs, residuals and verification coverage. Entry: `governance-report.html` via `scripts/artifacts.mjs`; `regression` supplies visual evidence.
- Read [artifact-workflow.md](artifact-workflow.md) before producing or updating these interfaces.

## Optional project-wide workflow

An optional full project workflow runs through **module discovery -> global reconnaissance -> shared framework and source bindings -> approved module batches -> cross-module closure -> durable delivery**. Start with atoms, not component or molecule construction.

1. Read repository instructions, locate frontend roots, and inspect working trees without cleaning or rewriting them. Read [module-governance.md](module-governance.md). Derive a module map from routes, entrypoints, imports, and product functions; ask the user to confirm uncertain boundaries.
2. Perform one read-only, project-wide reconnaissance within agreed repositories and generate Product A outside the target repository:
   ```bash
   output_dir="$(mktemp -d)"
   node <skill-root>/scripts/govern.mjs library <repo> --out "$output_dir"
   ```
3. Read [element-reconnaissance.md](element-reconnaissance.md). Refine the map to **module -> functional area -> subfunction -> meaningful UI element**. Keep complete element inventory separate from the issue list; inspect caller props and visibility guards; use `recon` for a bounded TSX pilot and disclose scope/runtime gaps.
4. Read [foundation-decision-guide.md](foundation-decision-guide.md), [atomic-framework.md](atomic-framework.md), and [delivery-contract.md](delivery-contract.md). Build the complete global atomic framework, confirm the entire framework once, and pin category versions and source-binding revisions.
5. Agree a cadence (pause after each batch by default) and select a small **module x related styles x real page states** slice. Reconcile source evidence with the locked framework and surface only real ambiguity.
6. Preview exact mappings, lifecycle actions, files, affected modules/states, expected benefit, exceptions, and rollback boundary. Capture source and visual baselines before changes. Framework confirmation or exported JSON is not code-change authorization.
7. Implement only authorized actions via the [local batch gate](../docs/cli.md). Verify target definitions, adapters, and consumers; keep old aliases until all consumers are migrated and verified. Source drift, failed checks, or scope expansion stops affected work for replanning.
8. After **every scan/review/execution round**, return the reconciled round receipt from [module-governance.md](module-governance.md): completed, changed-but-awaiting-acceptance, needs-user-decision, excluded, retained-exception, blocked, and queued.
9. At cross-module closure, re-scan agreed scope, remove only qualified rollout aliases, reconcile residuals/exceptions/unverified states, and deliver according to [delivery-contract.md](delivery-contract.md). Never call a partial scope or unverified project fully governed. Draft PRs and Git/remote operations require separate authorization.

## Capability boundary

- The module map, project contract, and execution receipts remain agent-maintained. `recon` validates an analyst-authored element scope; `scripts/framework.mjs` generates the standalone definition editor; `implement` does not consume or enforce framework confirmations. Existing commands do not implement a persistent web service, automatic product boundary confirmation, runtime state execution, or a browser-to-Codex execution bridge.
- `review` emits a source-derived draft; its target names are unconfirmed proposals until reconciled.
- Experimental `review`/`implement` helpers are incompatible (schema 2 vs schema 1) until a tested converter or executor update exists; never bypass validation. See [implementation-schema.md](implementation-schema.md).
- Offline HTML exports remain supported; saving an HTML file alone does not reliably carry edited form state—use explicit chat confirmation plus JSON export/import when no connected workbench exists.
- The `report` command remains a compatibility alias for `library`.

## Commands

```text
library <repo> --out <directory> [--module-map <module-map.json>]  # scan.html + style-library.html
recon <repo> --scope <element-scope.json> --out <directory> [--typescript <typescript.js>]  # module-recon.html
review <repo> --out <directory>   # design-review.html + govern-ui-token-contract.json
snapshot <repo> --out <snapshot.json>
implement <repo> --decisions <decisions.json> --contract <token-contract.json> --out <directory> [--write]
regression --before <snapshot.json> --after <snapshot.json> --manifest <visual-manifest.json> --out <directory>
submit <repo> --ledger <implementation-ledger.json> --out <directory> [--create]
report <repo> --out <directory>   # compatibility alias of library
audit <repo> [--json]             # internal source data
```

## Completion standard

Before returning, apply only the checks for the selected deliverables:

- **HTML deliverables**: file exists with no unresolved template placeholders; embedded script parses with zero remote scripts/styles/fonts; Chinese/English switching and mobile layout work.
- **Four-artifact interface**: A owns facts, B owns standards, C owns audit/execution history, D owns final scoped conclusion; approval alone never yields applied/verified status; report legacy generator gaps honestly.
- **`library` / `recon`**: all atomic sections, alias chains, readable SVG previews, honest evidence levels, deduplicated shared roots, inactive/unsupported branches exposed, zero target-source writes.
- **`review` / `regression`**: framework completeness preserved with empty observations; screenshots embedded offline; before/after/diff views and unverified states explicit.
- **`implement` / `submit`**: approved action IDs match; blocked actions untouched; before/after snapshots exist; only ledger files staged on a non-base branch with Draft PR.
- Never claim browser-computed styles, runtime theme activation, accessibility, or interaction behavior was verified unless separately rendered and inspected.
