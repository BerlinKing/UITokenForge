---
name: ui-token-forge
description: Map frontend product modules, inventory real atomic styles, define a shared semantic Token framework, and govern approved module batches with contextual mappings and visual verification. Use for local color questions, UI change checks, design proposals, style-library inventory, design-system standardization, Token migration, or visual regression.
---

# UITokenForge

## Start with the user's question

Use the [shared governance rules](prompts/system.md). For color questions, choose color for text, background-color for surfaces or border-color for outlines. Locate an unpinned control by label in JSX first. Ask only if the control is ambiguous. The standalone CLI prompt templates are private to that runtime. In the Skill, use the host model and call the local commands below directly. Do not start a second model session or request an API key.

Translate the request into a structured task. Select the smallest relevant investigation. Run `node <skill-dir>/scripts/govern.mjs plan <repo> --task '<JSON>'` for a read-only summary. Add `--json` for replayable evidence. See [task inputs and examples](docs/plan.md). Keep task data in memory. Never write a task file, configuration, report or baseline in a read-only project.

- Use `trace` for a known JSX/TSX element, `diagnose` for a page, `changes` for a Git comparison and `regression` for historical governance. Start locally. Inspect only relevant callers, styles and states. Report uncertainty when static evidence ends.
- Use `establish` to infer conventions, `migrate` to check a specification candidate, `optimize` for a visual change, `design` for new styles, `icons` for asset investigation and `brands` for brand boundaries. Preserve the user's intent and locks. Never treat a discovered file, generated defaults or past decisions as approval.
- For a change check, run `node <skill-dir>/scripts/govern.mjs changes <git-root> [--base <revision>] [--staged] [--scope <path>] [--json]`. Report the comparison and missing coverage. Separate static observations from confirmed violations. A blocked comparison cannot establish a clean result.
- For a project boundary or shared impact investigation, run `node <skill-dir>/scripts/govern.mjs map <repo> [--scope <path>] [--recon <element-scope.json>] [--previous <map.json>] [--json]`. Show the initial scope before global governance, then highlight changes. Directory candidates, static calls and verified runtime states have different evidence levels. A module-only map can miss outside consumers. Before advising on shared Token removal, run a root map within the authorized scope and report dynamic gaps by file and line. If the scope excludes callers, report the missing area.
- Distinguish observed evidence from proposed next steps. A plan alone does not scan a diff, render a preview or apply edits. Answer with the conclusion, location, impact and limitations. Stop once the question is answered. No HTML or full inventory is required. Use the optional workflows below only for selected deliverables. Obtain separate authorization for each kind of write.

## Investigate product states and consumers

Use the existing host for reasoning. Execute only the agreed local tools. For a selected Token start with `node <skill-dir>/scripts/batch.mjs draft <root> --token-name` and review the JSON in memory. Check every group in the [coverage contract](docs/PRD.md#22-产品地图与-token-双向追踪), including popovers, permissions, lazy UI, error states and both themes. Trace aliases and independent callers. Keep missing evidence visible. A source location without a working trigger stays yellow. Require explicit evidence for every exemption.

Use `node <skill-dir>/scripts/batch.mjs preview <root> <manifest.json>` for an existing user-selected manifest. Follow the [batch guide](docs/cli.md) for browser, migration and asset work. Approval belongs to the user at the interactive terminal. Never enter approval challenges on their behalf, treat semantic decisions as write approval, or invoke legacy write flags through the Agent. If a terminal is unavailable, stop at preview. Report actual changes, untested paths and the recovery command.

## Optional deliverables

Consult [workflow details](references/optional-workflows.md) only when the task needs an editor, scan report, visual matrix, implementation history or full inventory. Read the [fixed HTML contract](references/fixed-html.md) before generating any HTML. Use [Sweep](references/sweep-contract.md) only for an explicitly confirmed spec. Preserve the original project and present version conflicts and missing adapters before planning migration.
