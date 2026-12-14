# UITokenForge v2 Sweep Contract

`sweep` is the specification-driven, zero-blindspot UI governance mode introduced in UITokenForge v2. It complements v1 discovery (`library` / `framework` / `artifacts`) when a repository already has a confirmed atomic design specification.

## 0. Auto-Discovery & Initialization (`sweep init`)

```bash
node scripts/govern.mjs sweep init <repo>                  # read-only profile preview
node scripts/govern.mjs sweep init <repo> --out <dir>      # write spec.json + registry.json (refuses overwrite without --force)
```

`sweep init` inspects any frontend repository (single-app or monorepo) without executing project code:
- Detects module boundaries (`apps/*`, `packages/*`, or `src/pages/*`, `src/features/*`, `src/*`).
- Detects Tailwind setup (`route-a-scoped`, `route-b-global`, `tailwind-v4-css`, or `none`).
- Detects dark-theme mechanisms (`.dark`, `[data-theme="dark"]`, `prefers-color-scheme: dark`).
- Extracts candidate canonical color tokens and numeric primitive scales from CSS definition files.

## 1. Specification Contract (`spec.json`)

Schema: `uitokenforge.spec/2`

```json
{
  "schema": "uitokenforge.spec/2",
  "project": "ojo",
  "version": "1.1",
  "tokenDefinitionFiles": ["packages/components/src/styles/tokens.css"],
  "tailwindConfigFiles": ["tailwind.config.ts", "packages/components/tailwind.preset.ts"],
  "tailwindAllowedKeys": [],
  "modules": [
    { "name": "Dashboard", "paths": ["apps/dashboard/**"] },
    { "name": "Canvas", "paths": ["apps/canvas/**"] }
  ],
  "canonicalTokens": {
    "--color-background-page": { "property": "background", "requireDark": true },
    "--color-text-primary": { "property": "text", "requireDark": true },
    "--color-icon-primary": { "property": "icon", "requireDark": true },
    "--color-stroke-primary": { "property": "stroke", "requireDark": true },
    "--color-action-primary-surface-default": { "property": "action", "requireDark": false },
    "--color-functional-success": { "property": "functional", "requireDark": false }
  },
  "primitives": ["--color-neutral-0", "--color-alpha-black-8"],
  "legacyTokens": {
    "--bg-primary": { "replacement": "--color-background-surface-primary", "tier": "T0" },
    "bg-color-bg-1": { "replacement": "bg-color-background-surface-primary", "tier": "T0" }
  },
  "scales": {},
  "policies": {
    "focusRing": "suppress-on-action-controls",
    "enforceCrossProperty": true,
    "checkDarkTheme": true,
    "checkTailwindPalette": true,
    "checkUnknownTailwindTokens": true,
    "tailwindTokenPrefix": "color-",
    "t1ColorPatterns": []
  }
}
```

## 2. Memory Registry (`registry.json`)

Schema: `uitokenforge.registry/2` (committed inside the target repository).

- `ignoredPaths`: glob patterns permanently skipped by `sweep` (deprecated directories, debug overlays, games).
- `exceptions`: approved decorative/content exceptions (`{ id, paths?, values?, ruleIds?, reason }`).
- `decisions`: previously resolved T2 semantic choices (`{ id, paths?, match, resolution, reason }`), automatically promoted to T0 or resolved on future scans.

## 3. Severity / Processing-Cost Tiers

| Tier | Meaning | Action |
|---|---|---|
| `P0` | Broken styles (undefined `var(--*)`, non-existent Tailwind token class, missing `.dark` override) | Must fix; CI fails on any new P0 |
| `T0` | Zero-ambiguity deterministic violations (1:1 legacy token, direct primitive in UI, cross-property misuse, forbidden focus ring) | Safe for deterministic batch replacement |
| `T1` | Repeatable batch patterns (Tailwind palette state colors, brand color shifts) | Clustered by pattern for one-shot approval |
| `T2` | Genuine semantic ambiguity (`bg-black`, `bg-white`, unknown raw hex/rgb) | Presented as choices; decisions saved to `registry.json` |

## 4. Modular Ratchet Baseline (`uitokenforge.ratchet/2`)

- Tracks `{ p0, t0, t1, t2, total }` per module.
- Modules at `0` are locked at `0`.
- Non-zero modules may only decrease or stay flat; any increase fails `sweep check`.
- Any new `P0` finding fails `sweep check` regardless of module count.
