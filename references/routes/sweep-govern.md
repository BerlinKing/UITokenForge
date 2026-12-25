# Route: Spec-Driven Sweep, Cascade Guards & PR Gates

Use this playbook when planning or executing a multi-module CSS/Tailwind migration, auditing against a confirmed `spec.json`, checking Tailwind 3 compile-time cascade traps, enforcing ratchet PR gates, or verifying multi-artifact contract sync.

Before large-repo migration work, consult [Migration Playbook](../../docs/migration-playbook.md) and [Sweep Contract](../sweep-contract.md).

## 1. Prerequisites & boundaries

- Use `sweep` only for an **explicitly confirmed** atomic design specification.
- Keep project-specific `spec.json`, `registry.json`, and `ratchet.json` inside the target repository; never hardcode project-specific rules inside this Skill.
- Preserve the original project and surface version conflicts or missing adapters before planning migration.

## 2. Core Sweep & Ratchet workflow

```bash
# Discover & initialize contracts (read-only against source code)
node <skill-root>/scripts/govern.mjs sweep init <repo> --out <governance-dir>

# Full sweep report
node <skill-root>/scripts/govern.mjs sweep <repo> --spec <spec.json> --registry <registry.json> --out <report-dir> [--html]

# Lock per-module ratchet baseline (explicit authorization required)
node <skill-root>/scripts/govern.mjs sweep accept <repo> --spec <spec.json> --registry <registry.json> --out <ratchet.json>

# PR gate check (exit code 2 on regression, new P0, retired resurrection, or allowlist expansion)
node <skill-root>/scripts/govern.mjs sweep check <repo> --baseline <ratchet.json> --spec <spec.json> --registry <registry.json>
```

## 3. Tailwind 3 compile-time cascade guard (`verify-cascade`)

Before migrating complex Tailwind 3 `@container`/`@media` rules, `before:`/`after:` arbitrary shorthands (`mask`, `background`, `animation`, `border`, `outline`, `transition`), descendant pseudo-classes (`[&_.child]:hover:`), or inline CSS variable overrides, run:

```bash
node <skill-root>/scripts/govern.mjs sweep verify-cascade <file> --cwd <repo>
```

## 4. Transitional `gaps`, `scopedDomains` & retirement locks

- When a standard component capability is missing, record a compliant transitional fallback under `registry.json` `gaps` rather than `completed` or permanent `exceptions`. Transitional files must still pass all token, dual-theme, focus, and component-override redlines.
- Query and validate backfill batches (exit code 2 if any gap file violates redlines):

```bash
node <skill-root>/scripts/govern.mjs sweep gaps <repo> --spec <spec.json> --registry <registry.json>
```

- Keep dedicated secondary business visual systems isolated via `spec.json` `scopedDomains` (bidirectional boundary enforcement).
- Lock retired tokens and legacy stylesheets with `retiredTokens` (unexemptable `P0`) and monotonic-shrink `frozenStylesheets`.

## 5. Multi-artifact contract sync & dead CSS hygiene

```bash
# Verify zero bidirectional drift across CSS tokens, spec.json, retiredTokens, machine contracts, and TS component exports
node <skill-root>/scripts/govern.mjs verify-contract <repo> --spec <spec.json>

# Scan zero-reference CSS selectors and orphan @keyframes
node <skill-root>/scripts/govern.mjs dead-css <repo> [--scope <path>] [--json]
```

- Before deleting unused CSS or refactoring stylesheets, check `fragileSourceTests` from `map` / `batch draft` alongside `dead-css`.
- Treat `dead-candidate` and `needs-review` strictly as advisory candidates requiring human confirmation—never automatic deletion proof.

## L2 references

- [Sweep Contract](../sweep-contract.md) · [Rules](../rules.md) · [Module Governance](../module-governance.md) · [CLI Reference](../../docs/cli.md#契约一致性守卫与-sweep-编译校验)
