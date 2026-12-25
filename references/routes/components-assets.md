# Route: Component Style Ownership & Asset Retirement

Use this playbook for component ownership audits (`Button`, `Input`, etc.), incremental component baseline gates (O6), isolated component migration rehearsals (O4), and graphic/icon asset deprecation (`asset inspect`).

## 1. Component ownership investigation (`components`)

```bash
node <skill-root>/scripts/govern.mjs components <repo> --name Button [--scope <directory>] [--owner <source-file>] [--contract <file.json>] [--json]
```

- Use paths relative to the scope.
- Inspect independent definitions before selecting a canonical source.
- Report static predictions separately from measured states, include unresolved consumers, keep full evidence local, and **never** use this command to authorize a rewrite.
- See [component investigation](../../docs/cli.md#组件样式所有权).

## 2. Incremental ownership gate (O6)

```bash
node <skill-root>/scripts/govern.mjs components <repo> --contract <contract.json> --baseline <reviewed.json> [--enforce] [--emit-baseline] --json
```

- Report `existing`, `new`, `resolved`, `exempt`, `review`, and `scan gaps` separately.
- Always trial without `--enforce` before enabling enforcement.
- Exit codes: `1` = check failure, `2` = unapproved new violations.
- Never auto-accept new debt. Use `--emit-baseline` with the prior baseline only to retire resolved entries. Keep reports local.
- See [incremental ownership checks](../../docs/cli.md#o6-组件增量检查).

## 3. Isolated component rehearsal (O4)

- Component migration decisions are advisory.
- For a requested isolated rehearsal, follow the [O4 rehearsal guide](../../docs/cli.md#o4-隔离迁移与恢复).
- The rehearsal fixture authorizes **only** the two literal removals inside its temporary copy; never infer approval for edits in the real source checkout.

## 4. Asset retirement qualification (`asset inspect`)

```bash
node <skill-root>/scripts/govern.mjs asset inspect <repo> <name>
```

- Cite references, exports, build evidence, unresolved paths, and replacement candidates.
- Duplicate bytes or zero static matches alone **cannot** justify deletion.
- Apply the 7-gate qualification rules in [asset-deprecation.md](../asset-deprecation.md) and classify outcomes into `keep`, `migrate`, `merge`, `delete`, or `verify-external`.
- Only a supported internal SVG with an explicit plan may proceed to a user-approved isolated trial.
- Actual deletion and manual restoration require **separate terminal approvals**. Always preserve the backup ID and follow [asset status and recovery](../../docs/cli.md#资产清理与恢复).

## L2 references

- [Asset Deprecation Qualification](../asset-deprecation.md) · [Icon Resolution](../icon-resolution.md) · [CLI Reference](../../docs/cli.md#组件样式所有权)
