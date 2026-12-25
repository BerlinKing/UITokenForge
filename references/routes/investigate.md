# Route: Read-Only Investigation & Impact Analysis

Use this playbook for color tracing, page diagnosis, Token reverse-lookup, design-system inspection, Git diff impact checks, and module/product mapping. All commands below are **read-only**.

> Command root: `<skill-root>` is `<skill-dir>` for root skill installs, or `<plugin-root>` (`../..`) for marketplace plugin installs.

## 1. Local color questions & minimal `plan`

- Choose `color` for text, `background-color` for surfaces, or `border-color` for outlines.
- Locate an unpinned control by label in JSX first; ask only if the control is ambiguous.
- Translate the request into a structured task and run the smallest relevant investigation (see [task inputs and examples](../../docs/plan.md)):

```bash
node <skill-root>/scripts/govern.mjs plan <repo> --task '<JSON>' [--json]
```

Task types:
- **Inspect:** `trace` (known JSX/TSX element), `diagnose` (page), `changes` (Git comparison), `regression` (historical governance). Start locally; inspect only relevant callers, styles, and states.
- **Evaluate:** `establish` (infer conventions), `migrate` (check spec candidate), `optimize` (visual change), `design` (new styles), `icons` (asset investigation), `brands` (brand boundaries). Preserve user intent and locks.

## 2. Token reverse-lookup (`token`)

```bash
node <skill-root>/scripts/govern.mjs token <repo> --variable [--to --target] [--scope <path>] [--spec <relative.json>] [--json]
```

- Report shared declarations separately from page usage paths.
- Distinguish static candidates from browser evidence; list unresolved references and exclusions explicitly.
- Check every group in the [coverage contract](../../docs/PRD.md#22-产品地图与-token-双向追踪) (popovers, permissions, lazy UI, error states, both themes). Trace aliases and independent callers; a source location without a working trigger stays yellow.
- Neither a preview nor zero static matches authorizes migration or deletion.

## 3. Design-system inspection (`design`)

```bash
node <skill-root>/scripts/govern.mjs design <repo> [--scope <path>] [--filter <term>] [--spec <scope-relative.json>] [--json]
```

- Compare component variants and states, cite declaration lines, and separate theme bindings, local overrides, draft rules, and verified batch records.
- Keep unresolved conditions visible; never infer approval from frequency or matching colors.

## 4. Incremental Git diff check (`changes`)

```bash
node <skill-root>/scripts/govern.mjs changes <git-root> [--base <revision>] [--staged] [--scope <path>] [--json]
```

- Report both the comparison and missing coverage.
- Separate static observations from confirmed violations. A blocked comparison cannot establish a clean result.

## 5. Product map & shared boundary impact (`map`)

```bash
node <skill-root>/scripts/govern.mjs map <repo> [--scope <path>] [--recon <element-scope.json>] [--previous <map.json>] [--json]
```

- Show the initial scope before global governance, then highlight changes.
- Separate directory candidates, static calls, and verified runtime states as distinct evidence levels.
- A module-only map can miss outside consumers. Before advising on shared Token removal, run a root map within the authorized scope and report dynamic gaps by file and line; if the scope excludes callers, report the missing area.
- Check `fragileSourceTests` (`readFileSync` / `?raw` CSS regex tests) from `map` before recommending stylesheet refactoring or deletion.

## Escalation

- If the user asks to apply changes after reviewing facts, switch to [migrate-verify.md](migrate-verify.md) for preview and terminal approval.
- If the repository has a confirmed `spec.json` for large-scale governance, switch to [sweep-govern.md](sweep-govern.md).
