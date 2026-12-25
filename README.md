# UITokenForge

**Static UI governance for design tokens, component boundaries, and large-scale Tailwind CSS migrations.**

UITokenForge provides a local CLI (`govern-ui` / `scripts/govern.mjs`) and a Codex Skill (`ui-token-forge`). All analysis runs locally via TypeScript AST and PostCSS without executing target repository code.

## Capabilities

- **Token & dual-theme enforcement**: validates canonical semantic tokens, `.dark` parity, cross-property usage, primitive isolation, and Tailwind config bindings (`Route A` scoped and `Route B` global).
- **Tailwind 3 compile-time cascade guards**: detects overlapping `@container`/`@media` breakpoint inversions, arbitrary shorthand-resets-longhand (`mask`, `background`, `animation`, `border`, `outline`, `transition`), descendant pseudo-class leaks (`[&_.child]:hover:`), and inline CSS variable shadowing; supports single-file PostCSS/Tailwind compile-order verification (`sweep verify-cascade`).
- **Two-stage retirement locks**: blocks retired token resurrection (`retiredTokens`, unexemptable `P0`) across CSS, TSX/JS, and Tailwind config; contains legacy stylesheets with monotonic-shrink `frozenStylesheets` allowlists (`maxLines`, forbidden control selectors, stale allowlist alerts).
- **Component boundary guards**: blocks external `className`/`style`/`{...rest}` overrides on standard components, visual pollution inside controlled layout slots (`layoutClassName`), business CSS control takeovers, and locale-coupled selectors (`[aria-label="..."]`, `[title="..."]`).
- **Multi-artifact contract sync (`verify-contract`)**: checks bidirectional drift across CSS token definitions, `spec.json`, `retiredTokens`, external machine contracts (`design-system.json`), and static TypeScript component entry exports.
- **Transitional `gaps` & `scopedDomains`**: tracks redline-compliant component fallbacks in `registry.json` separately from `completed` and permanent `exceptions` (`sweep gaps`), and enforces bidirectional boundaries for secondary business domains (`--commerce-*`, `--marketing-*`).
- **Migration hygiene**: flags fragile `readFileSync` / `?raw` CSS regex tests (`fragile-source-test`) in `map` / `batch draft` and scans zero-reference CSS classes and orphan `@keyframes` (`dead-css`), downgrading dynamic class concatenation to `needs-review`.
- **Interactive investigation & offline workbenches**: supports read-only product maps, Git diff checks, component ownership baselines, previewed migrations with Playwright visual verification, and offline HTML token/audit workbenches.

## How It Works

```mermaid
flowchart LR
  S["spec.json<br/>Tokens, Locks, Components, Domains"] --> E["Sweep Engine<br/>TS AST + PostCSS (Read-Only)"]
  R["registry.json<br/>Exceptions, Decisions, Gaps"] --> E
  E --> F["Tiered Findings<br/>P0 / T0 / T1 / T2"]
  F --> B["ratchet.json<br/>Module Ratchet + Unexemptable P0 Gate"]
  B --> CI["PR Gate & Burn-Down Report"]
```

### Governance Contracts

| File | Schema | Purpose |
|---|---|---|
| `spec.json` | `uitokenforge.spec/2` | Source of truth for `canonicalTokens`, `primitives`, `legacyTokens`, `retiredTokens`, `frozenStylesheets`, `scopedDomains`, `components`, and `contractSync`. |
| `registry.json` | `uitokenforge.registry/2` | Human memory for `ignoredPaths`, permanent `exceptions`, resolved T2 `decisions`, and redline-enforced transitional `gaps`. |
| `ratchet.json` | `uitokenforge.ratchet/2` | Per-module baseline locking clean modules at `0`, enforcing monotonic debt reduction, and blocking allowlist expansion or new `P0` issues. |

### Severity Tiers

| Tier | Meaning | Gate Behavior |
|---|---|---|
| `P0` | Broken or unexemptable violations (missing `.dark`, undefined `var(--*)`, Tailwind cascade inversion/shorthand reset, `retiredTokens` resurrection, unauthorized `frozenStylesheets` import) | Fails `sweep check` immediately (`retiredTokens` and unauthorized frozen imports cannot be exempted) |
| `T0` | Zero-ambiguity deterministic violations (1:1 legacy token, primitive usage, cross-property misuse, component override/slot pollution, descendant pseudo leak, scoped-domain leak, stale allowlist) | Safe for deterministic fix or targeted cleanup |
| `T1` | Repeatable batch patterns (Tailwind palette colors, inline CSS variable shadowing) | Clustered for batch decision |
| `T2` | Ambiguous semantic choices (`bg-black`, `bg-white`, raw hex/rgb) | Recorded once in `registry.json` `decisions` and promoted to `T0` |

## Quickstart

Requires Node.js 20+ and Git.

```bash
git clone https://github.com/BerlinKing/UITokenForge.git
cd UITokenForge
npm ci
npm run build
```

### 1. Discover & initialize governance contracts

```bash
node scripts/govern.mjs sweep init /path/to/repo --out /path/to/repo/governance
```

### 2. Verify contract sync & run sweep

```bash
# Check zero drift between CSS token files, spec.json, retiredTokens, and component exports
node scripts/govern.mjs verify-contract /path/to/repo --spec /path/to/repo/governance/spec.json

# Run full sweep and write JSON + Markdown + optional HTML dashboard
node scripts/govern.mjs sweep /path/to/repo \
  --spec /path/to/repo/governance/spec.json \
  --registry /path/to/repo/governance/registry.json \
  --out /tmp/sweep-report --html
```

### 3. Lock baseline & enforce ratchet gate

```bash
# Accept current state as per-module ratchet baseline
node scripts/govern.mjs sweep accept /path/to/repo \
  --spec /path/to/repo/governance/spec.json \
  --registry /path/to/repo/governance/registry.json \
  --out /path/to/repo/governance/ratchet.json

# Gate PRs (exit code 2 on regression, new P0, retired resurrection, or allowlist expansion)
node scripts/govern.mjs sweep check /path/to/repo \
  --baseline /path/to/repo/governance/ratchet.json \
  --spec /path/to/repo/governance/spec.json \
  --registry /path/to/repo/governance/registry.json
```

### 4. Targeted checks during migration

```bash
# Verify Tailwind 3 compile-time cascade order for a single file (static + host PostCSS/Tailwind if installed)
node scripts/govern.mjs sweep verify-cascade /path/to/repo/src/Card.tsx --cwd /path/to/repo

# List transitional gaps and backfill file batches (exit code 2 if any gap file violates redlines)
node scripts/govern.mjs sweep gaps /path/to/repo \
  --spec /path/to/repo/governance/spec.json \
  --registry /path/to/repo/governance/registry.json

# Scan zero-reference CSS selectors and orphan @keyframes (advisory candidates only)
node scripts/govern.mjs dead-css /path/to/repo --scope src

# Map product routes/dependencies and warn on fragile readFileSync/?raw CSS regex tests
node scripts/govern.mjs map /path/to/repo

# Check incremental Git diff impact
node scripts/govern.mjs changes /path/to/repo --base origin/main

# Enforce component ownership baseline on a fixture or repo
node dist/cli.js components scripts/tests/fixtures/component-gate \
  --contract contract.json --baseline scripts/tests/baselines/button.json --enforce
```

## Migration Playbook & CI Gate

- 9-phase React + Tailwind migration guide, cascade trap cheat sheet, `scopedDomains` vs `gaps` decision tree, and fragile test refactoring examples: [docs/migration-playbook.md](docs/migration-playbook.md).
- Copy-pasteable GitHub Actions PR gate workflow (`verify-contract` + `changes` + `sweep check` + `sweep gaps` + PR burn-down summary): [examples/ci/ojo-governance-pr-gate.yml](examples/ci/ojo-governance-pr-gate.yml).

## Install as a Codex Plugin or Skill

### Option 1: Codex Plugin Marketplace (Recommended)

```bash
codex plugin marketplace add BerlinKing/UITokenForge
codex plugin add ui-token-forge@boilingworks
```

### Option 2: Manual Codex Skill Install

```bash
git clone https://github.com/BerlinKing/UITokenForge.git "${CODEX_HOME:-$HOME/.codex}/skills/ui-token-forge"
npm ci --omit=dev --prefix "${CODEX_HOME:-$HOME/.codex}/skills/ui-token-forge"
```

Invoke with `$ui-token-forge`. See [SKILL.md](SKILL.md) for agent trigger rules and local tool boundaries.

## Standalone Interactive CLI & Offline Reports

- Model-assisted read-only trace (uses your own API key via `connect` or environment variables):
  ```bash
  npm start -- ask "Where does the Save button text color come from?" --project scripts/tests/fixtures/agent
  ```
- Offline style library & HTML workbench:
  ```bash
  node scripts/govern.mjs library /path/to/repo --out /tmp/govern-ui-scan
  ```
- Full CLI reference (scoped `migrate`, `batch`, `asset`, `token`, `tailwind`, `components`): [docs/cli.md](docs/cli.md).
- Rule definitions & contract schemas: [references/sweep-contract.md](references/sweep-contract.md), [references/rules.md](references/rules.md), [references/module-governance.md](references/module-governance.md).

## Boundaries

- Static analysis never executes repository code and cannot prove runtime visual, responsive, or interaction equivalence; pair automated gates with dual-theme visual checks.
- Equal color values do not imply identical semantics; missing static references (`dead-css`, `asset inspect`) are review candidates, never automatic deletion proof.
- Write operations (`sweep fix --write`, `migrate apply`, `batch apply`, `asset delete`) are opt-in and require explicit authorization.
- All scans, reports, and visual baselines stay local unless you explicitly configure a model endpoint for interactive `ask`/`chat`.

## Development

```bash
npm ci
npm run check          # TypeScript build + syntax checks
npm test               # Full non-browser test suite
npm run test:package   # Isolated tarball CLI smoke test
npm run test:browser   # Playwright editor browser suite (requires Chromium)
```

## License

[MIT](LICENSE)
