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
  "retiredTokens": ["--legacy-surface-v1", "bg-legacy-card"],
  "frozenStylesheets": [
    {
      "path": "apps/dashboard/src/styles/legacy.css",
      "allowedImporters": ["apps/dashboard/src/App.tsx"],
      "maxLines": 800,
      "forbidNewControlSelectors": true
    }
  ],
  "scopedDomains": [
    {
      "name": "commerce",
      "prefix": "--commerce-",
      "tokenDefinitionFiles": ["packages/components/src/styles/commerce-tokens.css"],
      "allowedPaths": ["apps/dashboard/src/features/commerce/**"],
      "requireDark": true
    }
  ],
  "components": {
    "packageEntries": ["@acme/ui", "@/components/ui"],
    "componentNames": ["Button", "Input", "Dialog"],
    "forbiddenVisualProps": ["className", "style"],
    "layoutProp": "layoutClassName",
    "allowedLayoutClassPatterns": [],
    "forbidSpreadBypass": true,
    "ownerPaths": ["packages/components/**"]
  },
  "contractSync": {
    "machineContractFile": "packages/components/design-system.json",
    "componentEntryFiles": ["packages/components/src/index.ts"],
    "ignoreUnregisteredCssVars": []
  },
  "scales": {},
  "policies": {
    "focusRing": "suppress-on-action-controls",
    "enforceCrossProperty": true,
    "checkDarkTheme": true,
    "checkTailwindPalette": true,
    "checkUnknownTailwindTokens": true,
    "checkTailwindCascade": true,
    "checkComponentOverrides": true,
    "checkLocaleAttrHook": true,
    "tailwindTokenPrefix": "color-",
    "t1ColorPatterns": []
  }
}
```

### Multi-Artifact Contract Sync Verification (`verify-contract`)

```bash
node scripts/govern.mjs verify-contract <repo> --spec <spec.json> [--machine-contract <file>] [--component-entry <file>] [--json]
```

Verifies bidirectional drift across source code, `spec.json`, and external machine-readable contracts (e.g. `design-system.json`), exiting with code `2` on any mismatch:
- **Zero ghost tokens**: every token in `canonicalTokens` / `primitives` must exist in `tokenDefinitionFiles`.
- **Zero unregistered tokens**: every CSS variable in `tokenDefinitionFiles` must be accounted for in `spec.json` (excluding `legacyTokens`, `scopedDomains`, and `ignoreUnregisteredCssVars`).
- **Zero retirement conflicts**: `retiredTokens` must be disjoint from `tokenDefinitionFiles`, `canonicalTokens`, and `primitives`.
- **External contract & component export sync**: when `contractSync.machineContractFile` and `contractSync.componentEntryFiles` are configured, verifies that token lists and exported PascalCase component names stay in lockstep.

### Two-Stage Retirement Locks (`retiredTokens` & `frozenStylesheets`)

- `retiredTokens`: permanent blacklist of retired CSS variables, Tailwind utility classes, or Tailwind color keys. Any reappearance in TS/JS/JSX/TSX, CSS (including `tokenDefinitionFiles`), or Tailwind config triggers an **unexemptable `P0` (`token.retired-resurrection`)** that cannot be suppressed by `registry.json` exceptions or grandfathered by ratchet baselines.
- `frozenStylesheets`: monotonic-shrink containment locks for legacy stylesheets awaiting full removal:
  - Any importer not in `allowedImporters` triggers an unexemptable `P0` (`stylesheet.frozen-unauthorized-import`).
  - `allowedImporters` may only shrink across ratchet baselines (`frozen-allowlist-expanded` fails `sweep check`).
  - Any `allowedImporters` entry that no longer imports the stylesheet emits `T0` (`stylesheet.frozen-stale-allowlist`) so zombie entries are removed.
  - Optional `maxLines` fails with `P0` (`stylesheet.frozen-max-lines-exceeded`) if the stylesheet grows.
  - Optional `forbidNewControlSelectors` flags control visual override selectors (`P0` `stylesheet.frozen-control-selector` and ratchet `frozen-new-control-selector`).
  - Once `allowedImporters` reaches `[]` and the stylesheet is deleted, the lock passes cleanly with 0 findings.

### Tailwind Compile-Time Cascade Verification (`sweep verify-cascade`)

```bash
node scripts/govern.mjs sweep verify-cascade <file> [--cwd <dir>] [--repo <dir>] [--json]
```

Runs static compile-time cascade checks (`tailwind.container-media-order-inversion`, `tailwind.shorthand-resets-longhand`, `tailwind.descendant-pseudo-leak`, `tailwind.inline-var-shadowing`) on `<file>`. When `tailwindcss` is installed in the host project, it also compiles the file's utilities in memory via PostCSS and verifies the actual emitted CSS breakpoint/shorthand order.

## 2. Memory Registry (`registry.json`)

Schema: `uitokenforge.registry/2` (committed inside the target repository).

- `ignoredPaths`: glob patterns permanently skipped by `sweep` (deprecated directories, debug overlays, games).
- `exceptions`: approved permanent decorative/content exceptions (`{ id, paths?, values?, ruleIds?, reason }`).
- `decisions`: previously resolved T2 semantic choices (`{ id, paths?, match, resolution, reason }`), automatically promoted to T0 or resolved on future scans.
- `gaps`: compliant transitional fallback records when a required design-system component/capability does not exist yet (`{ id, location, missingCapability, fallbackType: "nearest-component" | "atomic-token-local", fallbackPaths[], owner, status: "open" | "resolved" | "wont-fix", resolvedBy? }`).
  - **Mandatory redlines**: transitional files in `fallbackPaths` must still pass all token, dual-theme, focus, and component-override redlines (`gaps` never suppress `P0`/`T0`/`T1`/`T2` findings).
  - **Isolated accounting**: `gaps` are tracked separately in reports and module scoreboards — never mixed into `completed` or permanent `exceptions`.
  - **Backfill listing**: run `node scripts/govern.mjs sweep gaps <repo> --spec <spec.json> --registry <registry.json> [--gap <gapId>] [--status open|resolved|wont-fix|all] [--json]` to list matched `fallbackPaths` ready for a backfill replacement batch once the missing component ships.

### Controlled Secondary Business Domains (`scopedDomains`)

- Forward check: files inside `allowedPaths` may consume defined tokens starting with `domain.prefix` (both CSS `var(--...)` and Tailwind adapters). When `requireDark: true`, missing `.dark` overrides trigger `P0` (`p0.missing-dark-theme`).
- Reverse boundary check: consuming any `domain.prefix` token outside `allowedPaths` triggers `T0` (`token.scoped-domain-leak`).
- `sweep init` automatically suggests candidate `scopedDomains` when domain-prefixed CSS variables or business domain directories (e.g. `commerce`, `marketing`, `pricing`) are present.

## 3. Severity / Processing-Cost Tiers

| Tier | Meaning | Action |
|---|---|---|
| `P0` | Broken styles (undefined `var(--*)`, non-existent Tailwind token class, missing `.dark` override, Tailwind cascade inversion/shorthand reset, retired token resurrection, unauthorized frozen stylesheet import/overflow) | Must fix; CI fails on any new P0 (and any retired resurrection) |
| `T0` | Zero-ambiguity deterministic violations (1:1 legacy token, direct primitive in UI, cross-property misuse, forbidden focus ring, descendant pseudo-class leak, stale frozen allowlist entry) | Safe for deterministic batch replacement or allowlist cleanup |
| `T1` | Repeatable batch patterns (Tailwind palette state colors, brand color shifts, inline CSS variable shadowing) | Clustered by pattern for one-shot approval |
| `T2` | Genuine semantic ambiguity (`bg-black`, `bg-white`, unknown raw hex/rgb) | Presented as choices; decisions saved to `registry.json` |

## 4. Modular Ratchet Baseline (`uitokenforge.ratchet/2`)

- Tracks `{ p0, t0, t1, t2, total }` per module, `retiredTokensCount`, and `frozenStylesheets` allowlist/control-selector snapshots.
- Modules at `0` are locked at `0`.
- Non-zero modules may only decrease or stay flat; any increase fails `sweep check`.
- Any new `P0` finding fails `sweep check` regardless of module count.
- Any `token.retired-resurrection` or `stylesheet.frozen-unauthorized-import` always fails `sweep check` and cannot be exempted.
- Expanding `frozenStylesheets[].allowedImporters` or introducing new control visual selectors in a frozen stylesheet fails `sweep check`.
