# Route: Controlled Migration, Batch Execution & Visual Verification

Use this playbook **only after** read-only investigation or Sweep scoping has established facts, impact, and gaps—and the user asks to draft a batch, preview source edits, or run visual verification.

## 1. Draft a Token batch (`batch.mjs draft`)

```bash
node <skill-root>/scripts/batch.mjs draft <repo> --token-name <name>
```

- Review the generated JSON in memory; do not write task files into a read-only repository.
- Check every group in the [coverage contract](../../docs/PRD.md#22-产品地图与-token-双向追踪) (popovers, permissions, lazy UI, error states, both themes) and check `fragileSourceTests`.
- Trace aliases and independent callers. A source location without a working trigger stays yellow. Require explicit evidence for every exemption.

## 2. Preview migrations (`migrate preview` / `batch.mjs preview`)

```bash
# Single-token or targeted migration preview
node <skill-root>/scripts/govern.mjs migrate preview <repo> --old <old> --new <new> --url <loopback-url> [--only 1,3]

# Reviewed TSX batch manifest preview
node <skill-root>/scripts/govern.mjs migrate preview <repo> --spec <project-relative-batch.json>
node <skill-root>/scripts/batch.mjs preview <repo> <manifest.json>
```

- Present exact changes, excluded positions, untested paths, and gaps.
- See [migration and recovery](../../docs/cli.md#按预览选择迁移位置) and [local batch workflow](../../docs/cli.md#本地批次).

## 3. Terminal approval & recovery boundary (strict)

- Approval belongs exclusively to the user in a trusted interactive terminal.
- **Never** enter confirmation codes on the user's behalf, **never** treat semantic decisions, specs, or preview fingerprints as write approval, and **never** invoke legacy write flags through the Agent.
- A fingerprint binds a preview to exact source state and conveys **no permission**.
- If an interactive terminal is unavailable, stop at `preview` and report exact planned changes, untested paths, and the recovery command.

## 4. Visual verification & regression diff

Before approving or accepting a visual change, check:
- Reviewed states (default, loading, empty, error, hover, focus, selected, open-overlay, nested states that exist), themes, viewports, motion preference, and privacy masks.
- Read `visual.cases` and local `visual.report` for both **changed** and **retained** controls.
- Keep screenshots and diff images local; never upload or fabricate runtime views.
- Report four categories separately: **missing evidence**, **visual differences**, **engineering checks**, and **human acceptance**. Missing or inaccessible states stay `unverified` and cannot be counted as visually safe.

## L2 references

- [Visual Comparisons](../../docs/cli.md#实景对照与差异图) · [Visual Regression Schema](../visual-regression-schema.md) · [Execution & Recovery](../../docs/cli.md#执行与恢复)
