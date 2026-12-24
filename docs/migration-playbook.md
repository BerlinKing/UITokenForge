# Large-Repo Design System Migration Playbook

A 9-phase React + Tailwind CSS migration playbook for single-app and monorepo codebases, designed to run with `UITokenForge`.

Core principles: **conservative static evidence, zero-false-positive redlines, monotonic ratchet gating, and dual-theme visual sign-off**.

---

## 1. Nine-Phase Migration Sequence (`P0` → `P8`)

```mermaid
flowchart LR
  P0["P0 Baseline Recon"] --> P1["P1 Atomic + Compat Layer"]
  P1 --> P2["P2 Standard v2 Components"]
  P2 --> P3["P3 Pilot Module"]
  P3 --> P4["P4 CI Redline Gates"]
  P4 --> P5["P5 Parallel Module Sweep"]
  P5 --> P6["P6 Retire v1 & Lock Blacklist"]
  P6 --> P7["P7 Delete Frozen CSS & Fix Tests"]
  P7 --> P8["P8 Ongoing Incremental CI"]
```

### P0 · Baseline Reconnaissance (Read-Only)
Inventory module boundaries, token sources, legacy stylesheets, fragile source tests, and dead CSS candidates before editing product code:

```bash
node scripts/govern.mjs map . --json > /tmp/product-map.json
node scripts/govern.mjs sweep init . --out governance/
node scripts/govern.mjs dead-css . --json > /tmp/dead-css.json
```

Confirm `modules`, `tokenDefinitionFiles`, `tailwindConfigFiles`, and `suggestedScopedDomains` in `governance/spec.json`, and note any `fragile-source-test` warnings from `map`.

### P1 · Atomic Tokens + Isolation Layer
Establish a single source of truth for semantic tokens (`:root` + `.dark`) and `primitives`. Isolate legacy variables in an explicit `compat.css` / `legacyTokens` map and block direct primitive usage in UI code.

```bash
node scripts/govern.mjs verify-contract . --spec governance/spec.json
```

Exit criteria: zero drift between `canonicalTokens` and `tokenDefinitionFiles`; 100% `.dark` coverage for `requireDark: true` tokens.

### P2 · Standard v2 Component Entry & Machine Contract
Expose standardized components from a dedicated entry (e.g. `@acme/ui`), configure `spec.json -> components` (forbid external `className`/`style`/`{...rest}`, expose controlled `layoutClassName`), and maintain a machine-readable `design-system.json`.

Exit criteria: `verify-contract` confirms component entry exports match `design-system.json`.

### P3 · Pilot Module
Migrate one representative page/module end-to-end: token swap → standard components → light/dark visual verification → generate initial `governance/ratchet.json`.

Exit criteria: pilot module reaches `0` findings (`[CLEAN]`), and the team validates the `gaps` workflow.

### P4 · Enable Automated Redline Gates
Roll out zero-false-positive gates in PR CI:
- `verify-contract` (zero token/export contract drift)
- `sweep check --baseline governance/ratchet.json` (no new `P0`, no module regression)
- `frozenStylesheets` in `spec.json` (lock `allowedImporters`, `maxLines`, `forbidNewControlSelectors` on large legacy CSS files)

Run in advisory mode until zero false positives are confirmed, then make checks required.

### P5 · Parallel Domain Sweep (with Dual-Theme Sign-Off)
Split work by `modules` in parallel PRs:
1. Apply deterministic `T0` fixes (`sweep fix --tiers T0`).
2. Resolve `T1` clusters and record `T2` semantic choices in `registry.json`.
3. Verify complex Tailwind 3 rewrites with `sweep verify-cascade <file> --cwd .`.
4. Record missing standard components under `registry.json -> gaps[]` rather than `exceptions`.
5. Sign off light + dark themes across key interactive states, then run `sweep accept` to lock the clean module at `0`.

### P6 · Retire v1 / `compat.css` & Lock `retiredTokens`
Once all consumers are migrated, remove legacy token definitions and `compat.css`, and immediately move every retired variable/class into `spec.json -> retiredTokens`. Any rebase reintroducing a retired token triggers an unexemptable `P0` (`token.retired-resurrection`).

### P7 · Remove Frozen Stylesheets, Dead CSS & Fragile Tests
1. Remove imports from `frozenStylesheets[].allowedImporters` one by one (`stylesheet.frozen-stale-allowlist` flags removed imports so the allowlist shrinks monotonically) until `[]`, then delete the stylesheet.
2. Review `govern.mjs dead-css .` candidates (verify `needs-review` dynamic patterns manually before removing).
3. Refactor `fragile-source-test` suites into behavioral tests and backfill `sweep gaps` paths once missing components ship.

### P8 · Ongoing Incremental CI Gate
Adopt [examples/ci/ojo-governance-pr-gate.yml](../examples/ci/ojo-governance-pr-gate.yml) to run contract sync, incremental diff inspection, ratchet gating, gap redline checks, and PR burn-down reports on every pull request.

---

## 2. Tailwind 3 Compile-Time Cascade Traps

TypeScript, ESLint, unit tests, and color gates can all pass while Tailwind 3 output order still causes runtime visual regressions. Run `govern.mjs sweep verify-cascade <file>` on migrated files.

| # | Trap | Rule ID & Tier | Broken Pattern | Safe Pattern | Root Cause |
|---|---|---|---|---|---|
| 1 | Narrow `@container` overrides wide `@container`, or `@container` mixed with `@media` | `tailwind.container-media-order-inversion` (`P0`) | `[@container_x_(min-width:768px)]:[--cols:2] [@container_x_(min-width:1440px)]:[--cols:4]` or `md:grid-cols-2 [@container_x_(min-width:1440px)]:grid-cols-4` | `[@container_x_(min-width:768px)_and_(max-width:1439.98px)]:[--cols:2] [@container_x_(min-width:1440px)]:[--cols:4]` | Tailwind 3 emits arbitrary variants in lexical/scan order (`'1440px' < '768px'`), causing `768px` to appear after `1440px` and override wide layouts. |
| 2 | Arbitrary shorthand resets longhand | `tailwind.shorthand-resets-longhand` (`P0`) | `after:[mask:linear-gradient(#fff_0_0)_content-box,linear-gradient(#fff_0_0)] after:[mask-composite:exclude]`, `[background:...] [background-size:cover]`, `[animation:...] [animation-delay:200ms]`, `[border:...] [border-color:...]` | Split into independent longhands: `after:[mask-image:...] after:[mask-clip:content-box,border-box] after:[mask-origin:content-box,border-box] after:[mask-composite:exclude]` | If the shorthand rule is emitted after the longhand rule, CSS resets omitted sub-properties (`mask-composite`, `background-size`, `animation-delay`) back to defaults. |
| 3 | Descendant pseudo-class leaks to parent | `tailwind.descendant-pseudo-leak` (`T0`) | `[&_.child]:hover:opacity-100`, `[&_.item]:focus-within:underline`, `[&>button]:active:scale-95` | Child hover: `[&_.child:hover]:opacity-100`. Intentional parent hover: `hover:[&_.child]:opacity-100` | `[&_.child]:hover:` compiles to `&:hover .child`, triggering whenever the parent container is hovered. |
| 4 | Inline CSS variable shadows class override | `tailwind.inline-var-shadowing` (`T1`) | `<div style={{ '--card-gap': '12px' }} className="md:[--card-gap:24px]" />` | Add `!` (`md:![--card-gap:24px]`) or move the base value out of `style` into `[--card-gap:12px] md:[--card-gap:24px]` | Inline `style` specificity beats non-`!important` utility classes, silently ignoring the override. |

---

## 3. Decision Tree: `scopedDomains` vs `gaps` vs `exceptions`

```mermaid
flowchart TD
  Start["UI requirement not covered by global tokens/components"] --> Q1{"Permanent secondary visual domain?<br/>(e.g. commerce, billing, marketing)"}
  Q1 -- "Yes" --> Q2{"Clear prefix + directory boundary?"}
  Q2 -- "Yes" --> SD["Add spec.json -> scopedDomains<br/>Dual-theme P0 + cross-domain leak T0"]
  Q2 -- "No" --> Clarify["Establish directory boundary & prefix first"]
  Q1 -- "No" --> Q3{"Blocked by missing standard DS component?"}
  Q3 -- "Yes" --> Gap["Add registry.json -> gaps[]<br/>nearest-component or atomic-token-local<br/>Still obeys all redlines"]
  Q3 -- "No" --> Q4{"Decorative illustration, chart palette, or user-generated color?"}
  Q4 -- "Yes" --> Exc["Add registry.json -> exceptions[]<br/>Scoped by paths, values, reason"]
  Q4 -- "No" --> Fix["Migrate to global canonicalTokens & standard components"]
```

| Dimension | `scopedDomains` | `gaps` | `exceptions` |
|---|---|---|---|
| **Use case** | Dedicated commercial/marketing visual language (`--commerce-*`, `--marketing-*`) | Temporary compliant fallback while waiting for a missing DS component | Illustrations, data-viz palettes, user-provided colors |
| **Lifecycle** | Long-lived, owned by domain | Bounded; backfilled via `sweep gaps` once component ships | Long-lived; periodically reviewed |
| **Redlines** | Must pass `.dark` parity (`P0`); blocked outside `allowedPaths` (`T0`) | **No redline exemptions** (tokens, dark theme, focus, component boundaries still enforced) | Exempts only matching `paths` + `ruleIds` + `values` |
| **Accounting** | `governance.scopedDomains` | `report.gaps` (never counted in `completed` or `exceptions`) | `suppressedByRegistry` |

---

## 4. Refactoring Fragile Source-Regex Tests

`map` and `batch draft` flag tests that read raw CSS/source files (`readFileSync` / `?raw`) and assert selectors or class names via regex (`fragile-source-test`). Refactor them into behavioral or accessibility tests before migrating styles:

### Before (`fragile-source-test`)

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("Theme styles", () => {
  it("defines primary button class and legacy token", () => {
    const css = readFileSync("src/styles/theme.css", "utf8");
    expect(css).toMatch(/\.legacy-btn-primary/);
    expect(css).toContain("--bg-primary");
  });
});
```

### After (Behavioral Test)

```tsx
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SaveActionBar } from "../SaveActionBar";

describe("SaveActionBar", () => {
  it("renders an accessible primary action and invokes onSave", async () => {
    const onSave = vi.fn();
    render(<SaveActionBar onSave={onSave} />);

    const button = screen.getByRole("button", { name: /save/i });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
```

Use `verify-contract` to guarantee token definitions stay in sync and dual-theme browser checks to verify rendered appearance.
