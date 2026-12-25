---
name: ui-token-forge
description: Map frontend product modules, inventory real atomic styles, define a shared semantic Token framework, and govern approved module batches with contextual mappings and visual verification. Use for local color questions, UI change checks, design proposals, style-library inventory, design-system standardization, Token migration, or visual regression.
---

# UITokenForge

> **Plugin runtime setup:** The CLI scripts live at the plugin root (`<plugin-root>/scripts/govern.mjs`, which is `../../scripts/govern.mjs` relative to this `SKILL.md`). On first run after installing from Git, if `<plugin-root>/node_modules` does not exist yet, install production dependencies once with `npm ci --omit=dev --prefix <plugin-root>`.
Use the [shared governance rules](../../prompts/system.md). In this Skill, `<skill-root>` refers to `<plugin-root>`, where the local CLI lives at `<skill-root>/scripts/govern.mjs` (and `<skill-root>/scripts/batch.mjs`).

## Global Guardrails (Always Apply)

1. **Host runtime only:** Use the host model and call local commands directly. Standalone CLI prompt templates are private to that runtime; never start a second model session or request an API key.
2. **Read-only by default:** Keep task data in memory. Never write a task file, configuration, report, or baseline inside a read-only project.
3. **Honest evidence:** Report uncertainty where static evidence ends. Separate `observed`, `inferred`, `runtime-verified`, and `unverified` items. Static analysis cannot prove runtime/visual equivalence; equal color values, duplicate bytes, or zero static matches never justify merge or deletion.
4. **Strict write authorization:** Preserve user intent and locks. Never treat a discovered file, generated default, preview fingerprint, spec, historical decision, or exported file as write approval. All source edits, baseline writes, asset deletions, and restorations require separate explicit user approval in a trusted interactive terminal—never enter confirmation codes or invoke legacy write flags through the Agent.
5. **Transitional gaps over fake exemptions:** When a required standard component capability does not exist yet, record a compliant transitional fallback under `registry.json` `gaps` (still passing all token, dual-theme, focus, and component-override redlines) instead of inflating `completed` or permanent `exceptions`.
6. **Stop at the user's question:** Answer with conclusion, location, impact, and limitations. Do not generate HTML workbenches or full inventories unless explicitly requested.

## Intent Router

Read **only** the matching route playbook(s) below before running commands. Do not load unrelated workflows up front.

| User intent / trigger signals | Route playbook (read first) | Primary read-only entry |
| --- | --- | --- |
| Local color question, element trace, Token reverse-lookup, design-system check, Git diff impact, module/product boundary map | [investigate.md](../../references/routes/investigate.md) | `govern.mjs plan` · `token` · `design` · `changes` · `map` |
| Multi-module CSS/Tailwind migration, confirmed `spec.json` Sweep audit, Tailwind 3 cascade traps, ratchet PR gate, contract sync, dead CSS | [sweep-govern.md](../../references/routes/sweep-govern.md) | `govern.mjs sweep` · `verify-cascade` · `verify-contract` · `dead-css` |
| Draft a Token batch, preview source migration, run visual regression comparison, recovery / rollback | [migrate-verify.md](../../references/routes/migrate-verify.md) | `batch.mjs draft` · `govern.mjs migrate preview` |
| Component style ownership (`Button`, etc.), incremental ownership gate (O6), O4 isolated rehearsal, icon/SVG asset retirement | [components-assets.md](../../references/routes/components-assets.md) | `govern.mjs components` · `asset inspect` |
| Offline HTML workbench, scan report, atomic framework editor, visual matrix, or Products A/B/C/D deliverables | [artifacts.md](../../references/routes/artifacts.md) | `govern.mjs library` · `recon` |

## Cross-Route Escalation

- **Combined "inspect + modify" requests:** Always complete read-only scoping ([investigate.md](../../references/routes/investigate.md) or [sweep-govern.md](../../references/routes/sweep-govern.md)) and report impact, exclusions, and gaps **before** loading [migrate-verify.md](../../references/routes/migrate-verify.md) for preview.
- **Unresolved scope or drift:** If a scope excludes callers, a Git comparison is blocked, or source drifts after preview, stop and disclose the gap rather than reusing prior approvals.
- **L2 references:** Detailed contracts and CLI docs are linked inside each route playbook (see [docs/cli.md](../../docs/cli.md), [docs/plan.md](../../docs/plan.md), [docs/migration-playbook.md](../../docs/migration-playbook.md), and [references/sweep-contract.md](../../references/sweep-contract.md)).
