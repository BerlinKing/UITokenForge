# Products A/B/C/D Detailed Contracts & Extraction Rules

This document holds the detailed per-product contracts extracted from [optional-workflows.md](optional-workflows.md). Load only when producing or auditing Products A, B, C, or D.

## Current B interaction contract

For Product B, Icons means a concrete directory: real icon preview, asset name and observed usage sizes, with optional stroke/purpose and source evidence. Group repeated uses by source identity; exclude illustrations/logos. Pass verified `iconCatalog` or same-baseline `--library` data to the framework generator. Unresolved previews/sizes stay explicit and block confirmation; do not fabricate glyphs. Icon Add/Edit uses an asset selector or upload plus name and properties, not a CSS Token-name form. See [atomic-framework.md](atomic-framework.md).

For Product B, use two primary actions: **添加新的语义 Token** and **确认规范**. Add/Edit share one compact dialog with Token name, meaning and the complete category-specific properties (including light/dark color values). No category-adoption/reason form, generic source catalog, custom-style chooser or owner-path field. Preserve ownership and evidence internally. Confirm the whole framework once; edits to confirmed data automatically create a draft revision, preserve prior history and require mapping-impact review. Confirmation never authorizes source changes. See [atomic-framework.md](atomic-framework.md).

## A: Atomic library contract

Produce the fixed bilingual, self-contained, offline `scan.html` entry (also emitted as `style-library.html`) with the approved light-gray canvas, white surfaces, blue active state, specimen cards and location details. Keep complete mapping/copy tools in linked `style-library-detail.html`. Use shared packaged styles, never a repository-specific redesign.

Keep this visible order:

1. Colors: background, text, border/stroke, icon/fill, brand/action, feedback, data visualization, remaining colors.
2. Typography: families, roles, size, weight, line height, letter spacing, composites.
3. UI Icons and graphic assets: classify package imports, repository SVGs, local imports, and inline SVGs into UI Icons, brand marks, illustrations, placeholders, cursors, and other graphics; keep the complete catalog visible.
4. Shadows.
5. Stroke widths and styles.
6. Border radius.
7. Spacing and sizing.
8. Opacity and scrims.
9. Blur and filters.
10. Layers and z-index.
11. Motion parameters.
12. Unclassified Tokens.
13. Complete Token mapping table.

Exclude colors embedded inside illustrations, logos, decorative SVGs, raster images, and other graphic assets from the atomic Color inventory and direct-value totals. Preserve the assets themselves in the complete graphic-asset catalog. Keep code-driven chart and data-series colors in the Color inventory because they carry UI meaning.

For every Token and direct style value, show:

- definition owner and source path;
- direct and alias-downstream references;
- inferred product function, component, page, state, app/package scope;
- evidence label: `source-confirmed`, `structure-inferred`, or `runtime-confirmed`.

For every icon or graphic asset, distinguish app-source references, test/build-only references, repository-only files, public or package exposure, dynamic loading, build status, and runtime verification. Keep Product A factual; governance recommendations belong to Product C.

Do not add health labels, priorities, target values, or recommendations to this file. A missing reference means "not found in scan scope," never "safe to delete."

## B: Design atomic Token specification

Produce a bilingual, self-contained, offline specification view. Product B defines atomic standards, not a full design-system dashboard or migration workbench. Do not render molecules, product patterns, occurrence-level lifecycle decisions, implementation planning or visual validation as B modules. The legacy CLI review page is a source-derived combined draft; split its responsibilities before claiming four-artifact compliance.

Product A owns inventory and factual module issue clues. Product B owns the global target framework. Product C owns contextual mapping, audit decisions and batch history, navigating by module and linking B roles. Reuse the following atomic taxonomy across views, without duplicating independently editable standards:

1. Color.
2. Typography.
3. Icons.
4. Shadows.
5. Stroke widths and styles.
6. Border radius.
7. Spacing and sizing.
8. Opacity.
9. Blur.
10. Layers and z-index.
11. Motion parameters.
12. Responsive layout: breakpoints, content widths and grid rules.
13. Unclassified Tokens and direct values (an evidence queue, not a target semantic category).

Present the complete baseline initially. Users then edit or delete individual proposed Tokens directly; do not add a per-role adoption checkbox. Persist explicit deletions and provide undo while retaining category entries and confirmed history. Deleting a draft Token does not authorize deleting source code.

These categories are a mandatory framework baseline independent of scanner coverage. Each contains category-specific fields and proposed definitions. Icons are the exception: populate a concrete asset directory from actual inventory, never invented role glyphs. Keep observation (`detected`, `not-detected-in-scope`, `unverified`) separate from framework confirmation. Empty categories remain accessible; removed proposals and previous confirmations remain in history. Zero observations never automatically mean unused. See [atomic-framework.md](atomic-framework.md) for the shared catalog and standalone editor generator.

After role definition, build the binding view from inspected, category-compatible source candidates. Provide source selection/search, visual specimens, typed values and editable targets with source details on demand. Preserve original expressions and evidence separately from adjusted targets and resolved previews. Do not auto-confirm bindings or fill missing composite fields as if observed. The binding flow and input schema are specified in [atomic-framework.md](atomic-framework.md).

Classify every direct value into its atomic category when evidence permits. Only genuine residual values belong in Unclassified. Stroke color belongs to Color; the standalone Stroke category owns width and style.

The project uses `module map -> global reconnaissance -> shared atomic framework and source bindings -> whole-framework confirmation/version lock -> module-batch contextual mappings -> difference/lifecycle review -> batch approval -> verification and receipt`. Confirm the whole current framework globally, not once per module. A batch may use a subset of that confirmed framework; keep unused parts outside the batch scope. Keep issues, source evidence and decisions linked by stable IDs rather than duplicating them in separate lists. Show expected cleanup benefit only after scope and mapping qualification, and distinguish estimates from verified results.

### Color workflow across A/B/C

Color is the reference workflow; do not claim generator completeness without testing. Inventory metrics belong to A, role editing to B, qualified mapping estimates and decisions to C, and actual benefits to D. The following steps are not tabs within B.

1. Show a concise overview with Color Token definitions, direct-color occurrences, expected merges, suggested deletions, manual confirmations, and a secondary deduplicated rendered-color count.
2. Show cleanup benefit like a storage-cleanup product: current Color Token count and direct occurrences on the left, expected target Token count and explicit residual occurrences on the right, plus the expected Token reduction count and percentage.
3. Keep four percentages separate:
   - Token absorption rate: active old Token definitions mapped into target Tokens divided by all active old Color Token definitions;
   - direct-value absorption rate: direct-color occurrences mapped into target Tokens divided by all direct-color occurrences;
   - decision coverage: items with a confirmed mapping, deletion decision, or explicit exception divided by in-scope audit items; this is not implementation completion;
   - Token reduction rate: one minus target and justified scoped Tokens divided by current active Color Tokens.
   Completed deletions contribute to verified completion, not target-library absorption. Report execution completion separately using the round ledger; exclusions are not repaired items.
4. Build a minimal target color library from common role families plus source-backed project scopes:
   - candidate core: Background, Action, Text, Icon, Stroke color, Brand, Functional; retain only roles applicable to the product;
   - project-specific only when evidence exists, for example Canvas, Dialog, or On-media; these examples are not universal defaults;
   - show Unresolved only when a target cannot be classified reliably.
   Masks and scrims belong to Background. Transparent button, tag, chip, and block states belong to Action. Canvas-specific transparent states belong to Canvas. Normalize the scope spelling to `on-media`.
5. Preserve `primitive -> semantic -> component` architecture, but Product B reviews the semantic target. Use `scope / property / role / hierarchy / state` naming. Light and dark are mode mappings of one semantic Token, never separate Token names.
6. Generate only source-backed roles and states plus the smallest necessary core. Avoid a Cartesian product of unused hover, pressed, disabled, feedback, or hierarchy combinations.
7. Every target Color Token row is editable before version lock and prioritizes:
   - square swatch and Token name;
   - meaning, why the semantic exists, and observed product locations directly beneath the Token;
   - editable proposed underlying owner and theme bindings; show evidenced light/dark values when reviewing bindings, label unresolved values explicitly, and hide next-stage value columns in a structure-only review;
   - readiness and whole-framework confirmation status.
   Source literals, paths, lines, occurrences, and discovered consumers remain read-only.
8. Only after whole-framework confirmation and version lock, fill old-to-target migration mappings from consumer evidence for the selected module batch. Proposed underlying bindings can be reviewed at framework definition; observed implementation remains separate. Show unmapped candidates inline: reuse a locked role, propose a versioned addition, preserve a scoped exception, or defer. AI prefills action and target, but the user can change either; deletion still requires its evidence gates. Direct colors may also motivate a versioned target Token or remain an explicit exception.
9. Manual confirmation is only for real ambiguity: multiple valid semantics, unclear shared versus scoped ownership, mode conflict, dynamic or external evidence, or deletion that still needs runtime proof.
10. Editing an unlocked target or mapping revokes affected confirmations. Editing a locked Token, underlying style binding or theme value creates a new framework revision and impact review. Persist decisions to shared project records when a connected UI exists; the offline fallback exports `govern-ui-decisions.json`, `govern-ui-token-contract.json` and the framework record. Raw source observations stay read-only; user corrections are recorded separately.

### Populated default style sheet, unified editor & category-specific creation

- **Populated default style sheet**: Generate a complete underlying style sheet with concrete, editable default values for every defined style role, including categories absent from project evidence. Do not generate substitute icon artwork or infer usage sizes: the icon directory requires actual assets and inspected consumers. Seed bindings and previews immediately; users must not start from empty fields. Reuse qualified project values where appropriate and author a coherent fallback for the remainder. Generated defaults are proposals, not observed source evidence or confirmed adoption. Emit `framework-styles.css`, `framework-styles.json` and any generated assets alongside the HTML. Preserve existing edits, deletions and locked snapshots; backfill only missing bindings once.
- **Unified semantic Token editor**: Present definition and style binding together under "定义语义 Token". Each row shows the semantic name, purpose, location/scope, preview and current typed values. Use one editor to save definition and binding atomically; do not require separate definition/binding steps. Preserve the semantic-token-to-underlying-style relationship in data.
- **Category-specific Token creation**: Add Token opens the current atomic category editor, with semantic name/purpose and a complete typed style draft together. Color requires light/dark color pickers plus editable color expressions and alpha preservation. Typography uses family/size/weight/line-height/tracking; other categories use their own catalog fields and appropriate numeric/select controls. Seed meaningful category defaults and show a live specimen. Validate and save definition plus style atomically. Cancel must never insert a partial Token.

## C: Governance audit and consumer-context diagnosis

Read [artifact-workflow.md](artifact-workflow.md) for C's interaction contract. Use module-grouped, collapsed questions and show only decisions, blockers or acceptance requests needing attention by default. Routine qualified actions are summarized for batch authorization; processed details remain in history. Current/target specimens and editable choices take priority over prose. Preserve separate decision, authorization, application and verification records. C references confirmed B roles; it never becomes a second editable standard.

Never generate a target semantic Token from a name or rendered value alone. Build an evidence graph for every definition and direct value: `definition -> alias -> adapter -> consumer -> component/page -> property -> layer -> state -> mode -> product scope`.

Infer a semantic fingerprint with these fields: `scope / family / property / role / hierarchy / state / mode`. Use this evidence priority:

1. runtime-confirmed route and state;
2. source consumer, CSS property, selector, component, and DOM or Portal layer;
3. alias owner, adapter path, theme mode, and product scope;
4. Token name;
5. rendered-value similarity.

Names and equal values are weak evidence. Merge automatically only when fingerprints, mode, value, and owner are compatible. A shared primitive value may feed several semantic Tokens; do not collapse those semantics merely because the current color is equal. Tailwind and theme adapters are consumers of the owner contract, never target owners.

Use three diagnostic outcomes:

- `source-confirmed`: real consumers agree on one semantic fingerprint;
- `source-suggested`: consumer evidence supports one target but mode, scope, or ownership still needs confirmation;
- `manual-review`: consumers conflict or no layer/role can be established; do not invent a target Token.

For backgrounds, distinguish page body, content surface, elevated surface, scrim, interactive state overlay, and scoped rendering effects. A scrim requires Backdrop, Mask, Dialog/Drawer Overlay, Portal-layer, or equivalent source evidence and a translucent value. Never select an opaque color as a scrim. Popover or Dialog content is an elevated surface, not a scrim. Canvas/WebGL/drawing overlays remain scoped unless repository evidence proves a global semantic.

Choose target mode values by evidence score, not scan order. Prefer consumer-confirmed canonical owners; penalize adapters and incompatible alpha. Preserve alternative values and reasons in the contract so the review explains why a candidate was selected.

Exclude colors embedded inside illustrations, logos, decorative SVGs, raster images, and other graphic assets from Color counts and governance. Keep code-driven chart and data-series colors because they communicate UI meaning. Normalize readable literals to uppercase `#RRGGBB` or `#RRGGBBAA` for display, but preserve semantic references in source mappings.

Every old Token has one final lifecycle action: `migrate`, `merge`, or `delete`. Alias and deprecation are transition mechanisms, not final actions. Scope is a constraint, not a fourth action. A delete recommendation still requires the applicable runtime, trial-removal, test, and visual verification gates before source deletion.

Molecules and components become a later review phase only after atomic categories are approved. If that phase is explicitly requested, reuse the same target-first structure instead of reopening a separate all-purpose dashboard.

For foundation categories, compare current sources and actual values before recommending convergence. Cover color, typography, spacing/density, shape/stroke, depth/layers, icons/assets, motion, grid/responsiveness, Token architecture, and accessibility baseline. Preserve explicit empty or unverified states.

Export decisions and Token contract from the relevant review surface. They are decision records, not source-change authorization. In the offline fallback return JSON rather than edited HTML; do not require manual file shuttling when an implemented connected workbench can persist those same records.

## D: Governance report and visual regression

Product D is the final agreed-scope report, not a per-batch progress page. Aggregate verified source changes, comparable Token reductions, direct-value residuals, changed files/references and actual line diffs. Include module outcomes, unresolved items and links to the core manual, delivered style owners, permanent source map and execution records. A batch receipt stays in C. If closure is partial, title and status must say so; do not infer success from approvals or generate speculative results. Visual regression below is one evidence section of D.

Create the baseline before cleanup. Define a manifest using [visual-regression-schema.md](visual-regression-schema.md). A useful matrix covers real product dimensions rather than arbitrary screenshots:

- function and page/route;
- default, loading, empty, error, populated, disabled, hover, focus, selected, open-overlay, and nested states that actually exist;
- desktop/mobile breakpoints, themes, locale, authentication, and reduced-motion modes that actually exist;
- affected Tokens and the intended visual outcome.

Capture the same matrix after cleanup, then run `regression`. The visual evidence section of Product D must show before, after, and difference views; source Token/direct-value diff; coverage; and accept, intentional-change, repair, or unverified decisions. Missing or inaccessible states stay `unverified` and cannot be counted as visually safe.

## Extraction and evidence rules

For real icon extraction, read [icon-resolution.md](icon-resolution.md). Resolve actual package geometry and consumer sizes before calling the directory complete; import-name detection alone is insufficient. Validate on a real scanned repository, including browser image decoding, not only pre-seeded fixtures.

- Preserve source values exactly as written in evidence. Proposed target Token names must be justified by consumer semantics and confirmed in the framework; never fabricate a source value or an unevidenced light/dark appearance.
- Show every definition independently when the same Token changes by file, selector, theme, brand, or local scope.
- Resolve CSS `var()` aliases recursively while preserving the written value and alias chain.
- Treat Tailwind consuming CSS Variables as an adapter representation, not a second visual system.
- Keep direct CSS values visible. In the library call them inventory; in the review explain whether they are an unmapped value, intentional exception, or still unverified.
- Attribute direct values to product functions and components using source references. Mark directory-derived labels as inferred.
- Render owned SVG content when it can be safely embedded. Do not fabricate package-icon geometry absent from the repository.
- Treat source usage and deployed visibility as different evidence. Label `source-used` as an app-source reference, not online usage. Convert repository-only assets through [asset-deprecation.md](asset-deprecation.md) instead of returning an ambiguous candidate list.
- Separate source-verified facts, inferred relationships, runtime verification, and unassessed areas.
- Keep confidence secondary to plain-language reasoning.
- Keep any selected HTML views offline: no remote scripts, fonts, styles, analytics, or asset requests.
- Preserve unrelated dirty work and never mutate proxy or routing rules.
