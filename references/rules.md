# Audit Rules

## Contents

1. Scope and confidence
2. Token relationships
3. Findings
4. Components and overlays
5. Exceptions
6. Lane classification

## Scope and confidence

The Lite scanner performs conservative source analysis. It excludes documentation, tests, fixtures, public/static assets, generated output, and tool metadata by default. It does not execute repository code, resolve build-time plugins, inspect Figma, or infer runtime CSS cascade with browser fidelity.

- High: deterministic syntax or an explicit contract violation.
- Medium: strong structural evidence that still needs semantic review.
- Low: a useful candidate that cannot safely drive a gate or migration.

Only new High findings fail `check`.

## Token relationships

### Adapter

Classify as `adapter` when a representation references another source instead of copying its literal value. Examples include Tailwind colors using `var(--color-*)` or one CSS custom property aliasing another.

### Scope override

Classify as `scope-override` only with source evidence such as `.dark`, `[data-theme]`, `[data-brand]`, application-scoped selectors, or an explicit alias layer. The scanner may miss dynamically constructed selectors; report them as unassessed.

### Duplicate

Use `duplicate` for repeated same-name/same-value canonical definitions across owners. These remain review-required because copying may create separate responsibility.

### Value collision

Use `value-collision` when different canonical names share one rendered value. It is a non-blocking observation and never becomes a decision group by itself; equal values do not prove equal semantics.

Never merge or target-map a value collision until consumer fingerprints agree on family, property, role, state, mode, scope, and owner. The same primitive may legitimately feed page, surface, action-content, and other semantic Tokens.

### Consumer-context mapping

Prefer the smallest local consumer context that explains the property: selector or JSX element, utility and pseudo-state, component/page, then owner scope. Do not classify every background used in a `Dialog` or `Dropdown` file as an elevated surface; interactive descendants remain Action and the content shell alone is Elevated. Do not classify a shadow or spacing Token as Color because another Tailwind namespace reuses the same key.

Background layers are distinct: page body, content surface, elevated content, scrim, interaction state, and scoped rendering effect. Scrim targets require both layer evidence and a translucent candidate. Opaque colors are rejected as scrim mode values.

### Semantic conflict

Use `semantic-conflict` for the same normalized name with different literal values outside an evidenced scope. Do not automatically choose a winner.

### Owner conflict

Use `owner-conflict` when multiple substantial canonical Token sources inside the same application or package scope are not connected by aliases or adapters. Separate application roots do not compete by default. Owner selection requires human confirmation.

### Bypass

Use `bypass` when raw visual values occur in product source while at least one Token owner exists. Ignore dependencies, generated output, snapshots, and the governance report itself.

## Findings

Lite rules include:

- `system.token-owner-missing`
- `system.token-owner-ambiguous`
- `system.component-owner-ambiguous`
- `system.multiple-theme-sources`
- `token.raw-color`
- `token.raw-length`
- `token.raw-typography`
- `token.raw-stroke`
- `token.raw-shadow`
- `token.raw-depth-effect`
- `token.raw-motion`
- `token.undefined-reference`
- `token.semantic-conflict`
- `token.duplicate-definition`
- `token.semantic-layer-bypass`
- `component.native-button-bypass`
- `component.native-input-bypass`
- `component.primitive-duplication`
- `component.dialog-duplication`
- `overlay.raw-z-index`
- `overlay.layer-contract-missing`

Raw length, typography, stroke, shadow, depth-effect, and motion findings are Low by default because many literal values are legitimate geometry, illustration details, or one-off media constraints. Ordinary Tailwind utilities are inventoried in the relevant foundation workbench but do not each become a finding; arbitrary values remain `token.semantic-layer-bypass` observations.

### Sweep Tailwind compile-time cascade & retirement rules

When running `sweep`, additional compile-time cascade traps and two-stage retirement locks are enforced:

- `tailwind.container-media-order-inversion` (`P0`): flags overlapping arbitrary `@container` variants (e.g. `[@container_x_(min-width:768px)]` + `[@container_x_(min-width:1440px)]`) or mixed arbitrary `@container` and `@media` variants overriding the same CSS property/variable on the same element. Use mutually exclusive ranges (e.g. `min-width:768px and max-width:1439.98px`) so Tailwind 3 output order cannot invert breakpoints.
- `tailwind.shorthand-resets-longhand` (`P0`): flags arbitrary CSS shorthands (`[mask:...]`, `[background:...]`, `[animation:...]`, `[border:...]`, `[outline:...]`, `[transition:...]`) combined with corresponding longhands on the same element or pseudo-element (`before:`/`after:`). Split shorthands into independent longhands.
- `tailwind.descendant-pseudo-leak` (`T0`): flags `[&_.child]:hover:` / `[&_.child]:focus-within:` / `[&_.child]:active:` where Tailwind binds the interactive pseudo-class to the parent container (`&:hover .child`) instead of the descendant. Rewrite to `[&_.child:hover]:`.
- `tailwind.inline-var-shadowing` (`T1`): flags non-`!important` arbitrary CSS variable overrides (`[--foo:...]`) targeting an element (or same-file child/component target) that sets `style={{ '--foo': ... }}`. Use `![--foo:...]` or move the default out of inline `style`.
- `token.retired-resurrection` (`P0`, unexemptable): flags any reappearance of a token listed in `spec.retiredTokens` across source code, CSS definitions/references, or Tailwind config files. Cannot be suppressed by `registry.json` exceptions or grandfathered by ratchet baselines.
- `stylesheet.frozen-unauthorized-import` (`P0`, unexemptable): flags any file outside `frozenStylesheets[].allowedImporters` importing a frozen stylesheet.
- `stylesheet.frozen-stale-allowlist` (`T0`): flags entries in `frozenStylesheets[].allowedImporters` whose import has already been removed so the allowlist shrinks monotonically.
- `stylesheet.frozen-max-lines-exceeded` (`P0`) / `stylesheet.frozen-control-selector` (`P0`): optional size ceiling and control visual override guard for frozen legacy stylesheets.
- `component.visual-override-prop` (`T0`): flags passing forbidden external visual override props (`className`, `style`) or unguarded prop spreads (`{...rest}`) to standard components imported from `spec.components.packageEntries` (uses real TypeScript JSX AST so comments and closing `/>` syntax never produce false positives).
- `component.layout-slot-pollution` (`T0`): validates that a component's controlled layout slot (e.g. `layoutClassName`) contains only positioning, sizing, margin, and flex/grid utilities; blocks color, radius, border, shadow, padding, typography, and opacity visual overrides.
- `css.control-visual-takeover` (`T0`): flags business CSS taking over standard control visuals via descendant selectors (e.g. `.my-page button`, `.my-page [data-ds-button]`) or `!important`.
- `css.locale-attr-hook` (`T0`): flags CSS selectors coupled to localized user-facing text attributes (e.g. `[aria-label="Submit"]`, `[title="关闭"]`, `[placeholder="Search"]`).
- `token.scoped-domain-leak` (`T0`): flags consuming tokens belonging to a controlled secondary business domain (`spec.scopedDomains`) outside that domain's `allowedPaths`.
- `fragile-source-test` (advisory warning in `map` / `batch draft`): flags test files combining raw source reads (`readFileSync` / `readFile` / `?raw` import) with CSS filename references or regex/string assertions on class names or tokens, recommending migration to behavioral or computed-style tests.
- `dead-css` candidates (`dead-candidate` / `needs-review`): `govern.mjs dead-css` lists statically unreferenced CSS class selectors and orphan `@keyframes` as review-required candidates; classes matching dynamic template/string concatenation patterns (e.g. `` `prefix-${x}` ``) or computed CSS module access are downgraded to `needs-review` rather than falsely claimed safe to delete.

## Components and overlays

Identify Lite owner candidates from exact primitive filenames. A same-named wrapper importing a shared primitive is an adapter. Feature names merely ending in `Dialog`, `Button`, `Input`, or a similar primitive name are not owner candidates. File names remain evidence, not proof.

Overlay findings require special care. Dialog, Sheet, Popover, Dropdown, and Toast ownership includes focus, Escape, Portal, scroll-lock, and semantic layer responsibilities; matching appearance does not prove compatible behavior.

## Exceptions

Possible exceptions include:

- Canvas coordinates and generated geometry;
- data visualization and user-provided colors;
- illustrations and complex gradients;
- media aspect ratios and intrinsic dimensions;
- third-party component internals;
- email, PDF, image, or screenshot rendering;
- generated files and code-generation output;
- short-lived visual experiments.

An accepted exception should record reason, owner, scope, and review condition. Lite reports candidates but does not create exception policy automatically.

## Lane classification

Recommend:

- `Bootstrap`: no meaningful Token/component foundation and limited existing UI surface.
- `Migrate`: a credible foundation exists, but same-scope canonical owners compete, several semantic conflicts remain, or multiple exact primitive owners are duplicated.
- `Hybrid`: a credible foundation exists, but adoption or ownership remains partial.

Always label the percentage as a heuristic evidence score, not calibrated statistical confidence. Repository age and repository size are not classification inputs.
