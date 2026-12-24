import { realpath, lstat } from "node:fs/promises";
import path from "node:path";
import { compareOccurrences } from "./baseline.mjs";
import { matchGlobList } from "./sweep/schema.mjs";
import { splitVariants } from "./sweep/tailwind-config.mjs";
import { generatedAt, readJson, sha } from "./utils.mjs";

const schema = "governui.component-baseline/1";
const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
const hash = (value) => sha(canonical(value), 64);
const fatal = /^(parse|parse-failed|unreadable-or-oversize|package-metadata|missing-owned-style|.+-limit)$/;

export async function componentProject(root) {
  const dir = await realpath(root);
  const file = path.join(dir, "package.json");
  try {
    if (!(await lstat(file)).isFile()) throw Error("Invalid manifest");
    const { name } = await readJson(file);
    if (typeof name === "string" && name.trim()) return hash(["package", name]);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  return hash(["local", dir]);
}

// Only direct, unconditional consumer declarations under an explicit root
// ownership claim can block. A selector match alone cannot prove cascade.
function confirmed(site, b, contract) {
  return (
    b.rules.includes("C03") &&
    !b.selector &&
    !b.classProp &&
    !b.variable &&
    !b.condition &&
    b.branch == null &&
    !b.conditions?.length &&
    !site.chain.length &&
    !site.dynamic.some((k) => ["spread", "dynamic-class", "dynamic-style"].includes(k)) &&
    site.props.asChild !== "true" &&
    site.props.asChild !== "?" &&
    contract.states.includes(b.state) &&
    !/\[&|^group-|^peer-/.test(b.value) &&
    contract.claims.some((c) => c.part === b.part && c.owner === contract.id && c.owned.includes(b.property))
  );
}

export function componentSnapshot(report, project) {
  if (!report.contract || report.status !== "declared" || !report.selected)
    throw Error("Component check needs one declared owner and a valid contract");
  const failures = report.gaps.filter((g) => fatal.test(g.reason));
  if (failures.length) throw Error("Incomplete component scan: " + failures[0].reason);
  const identity = {
    project,
    scope: report.scope,
    component: report.selected.id,
    contract: report.contract.id,
  };
  const policy = hash(report.contract);
  const findings = [],
    review = [];
  for (const site of report.sites) {
    if (site.target !== report.selected.id) continue;
    for (const b of site.bindings) {
      const { file, owner, props, chain } = site;
      const {
        part,
        property,
        state,
        mode,
        conditions,
        selector,
        value,
        variable,
        branch,
        important,
        inline,
      } = b;
      const context = {
        classProp: b.classProp,
        file,
        owner,
        props,
        chain,
        part,
        property,
        state,
        mode,
        conditions,
        selector,
        value,
        variable,
        branch,
        important,
        inline,
        conditional: b.condition != null,
        declaration: b.file,
      };
      const item = {
        classProp: b.classProp,
        fingerprint: hash([identity, policy, context]),
        file,
        line: site.line,
        owner,
        part,
        property,
        state,
        declaration: b.file,
        sourceLine: b.line,
        value,
        rules: b.rules,
      };
      if (confirmed(site, b, report.contract)) findings.push(item);
      else review.push(item);
    }
  }
  for (const issue of report.findings) {
    if (issue.rules.some((rule) => ["C01", "C04", "C05", "C07"].includes(rule))) review.push(issue);
  }
  const baseline = { schema, identity, policy, version: report.version, acceptedAt: generatedAt(), findings };
  return {
    baseline: { ...baseline, checksum: hash(baseline) },
    review,
    gaps: [...new Map(report.gaps.map((g) => [canonical(g), g])).values()],
  };
}

// A refresh can retire resolved debt, never accept additions or exceptions.
export function pruneBaseline(current, previous) {
  const { unchanged } = compareComponents(current, previous);
  const { checksum, ...body } = current.baseline;
  body.findings = unchanged;
  return { ...body, checksum: hash(body) };
}

function checkExceptions(list, baseline, now) {
  const exceptions = new Map();
  if (!Array.isArray(list)) throw Error("Expected exception list");
  for (const x of list) {
    if (
      !x ||
      typeof x.fingerprint !== "string" ||
      typeof x.expiresAt !== "string" ||
      !/^[0-9a-f]{64}$/.test(x.fingerprint) ||
      exceptions.has(x.fingerprint) ||
      !Number.isSafeInteger(x.count) ||
      x.count < 1 ||
      ![x.reason, x.approvedBy, x.reviewWhen].every((v) => typeof v === "string" && v.trim()) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(x.expiresAt) ||
      !Number.isFinite(Date.parse(x.expiresAt)) ||
      new Date(x.expiresAt).toISOString() !== x.expiresAt.replace("Z", ".000Z") ||
      x.policy !== baseline.policy ||
      x.project !== baseline.identity.project
    )
      throw Error("Invalid or mismatched component exception");
    exceptions.set(x.fingerprint, { ...x, expired: Date.parse(x.expiresAt) <= now, used: 0 });
  }
  return exceptions;
}

export function compareComponents(current, previous, exceptions = [], now = Date.now()) {
  const { baseline, review, gaps } = current;
  if (previous?.schema !== schema || !Array.isArray(previous.findings))
    throw Error("Invalid component baseline");
  const { checksum, ...body } = previous;
  if (hash(body) !== checksum || hash(previous.identity) !== hash(baseline.identity))
    throw Error("Corrupt or mismatched component baseline");
  if (previous.policy !== baseline.policy)
    throw Error("Contract changed: review consumers and renew baseline");
  const grants = checkExceptions(exceptions, baseline, now);
  const { unchanged, added, stale } = compareOccurrences(baseline.findings, previous.findings);
  const blocked = [],
    exempt = [];
  for (const item of added) {
    const grant = grants.get(item.fingerprint);
    if (grant && !grant.expired && grant.used < grant.count) {
      grant.used++;
      exempt.push(item);
    } else blocked.push(item);
  }
  return {
    schema: "governui.component-check/1",
    identity: baseline.identity,
    policy: baseline.policy,
    version: baseline.version,
    baselineVersion: previous.version,
    status: blocked.length ? "violations" : review.length || gaps.length ? "review" : "clean",
    unchanged,
    new: added,
    stale,
    review,
    gaps,
    blocked,
    exempt,
    exceptions: [...grants.values()],
  };
}

export function formatCheck(result) {
  const { unchanged, new: added, stale, blocked, exempt, review, gaps, exceptions } = result;
  return [
    `存量 ${unchanged.length}，新增 ${added.length}，消除 ${stale.length}，例外 ${exempt.length}，新增未豁免 ${blocked.length}`,
    `待核实 ${review.length}，扫描缺口 ${gaps.length}，过期例外 ${exceptions.filter((x) => x.expired).length}`,
    ...blocked.map((x) => `${x.file}:${x.line} ${x.part} ${x.property} ${x.fingerprint}`),
  ].join("\n");
}

// --- M2 T3: Component external override & CSS boundary guards ---

const LAYOUT_EXACT_UTILITIES = new Set([
  "block", "inline-block", "inline", "flex", "inline-flex", "grid", "inline-grid",
  "table", "inline-table", "contents", "hidden",
  "static", "fixed", "absolute", "relative", "sticky",
  "isolate", "isolation-auto", "visible", "invisible", "collapse",
  "shrink", "grow", "truncate", "container",
]);

const LAYOUT_PREFIX_PATTERNS = [
  /^(?:w|min-w|max-w|h|min-h|max-h|size|aspect)-/,
  /^(?:m|mx|my|mt|mr|mb|ml|ms|me)-/,
  /^(?:inset|top|right|bottom|left|start|end|z|float|clear)-/,
  /^(?:flex|shrink|grow|basis|order|col|row|grid-cols|grid-rows|grid-flow|auto-cols|auto-rows|gap|justify|items|self|place|content|space-x|space-y)-/,
  /^(?:overflow|overscroll|pointer-events|select|align|whitespace|break|box)-/,
];

const ARBITRARY_LAYOUT_PROP_REGEX =
  /^\[(?:width|min-width|max-width|height|min-height|max-height|margin(?:-(?:top|right|bottom|left|inline|block))?|inset(?:-(?:inline|block))?|top|right|bottom|left|flex(?:-(?:basis|grow|shrink|direction|wrap))?|grid-(?:column|row|area|template-columns|template-rows)|order|gap|row-gap|column-gap|z-index|align-self|justify-self|place-self):/i;

const VISUAL_POLLUTION_EXACT = new Set([
  "border", "rounded", "shadow", "ring", "outline", "underline", "overline", "line-through",
  "no-underline", "uppercase", "lowercase", "capitalize", "normal-case", "italic", "not-italic",
]);

const VISUAL_POLLUTION_PREFIX_PATTERNS = [
  /^(?:bg|text|border|rounded|shadow|drop-shadow|ring|outline|divide|fill|stroke|from|via|to|accent|caret|placeholder|decoration)-/,
  /^(?:p|px|py|pt|pr|pb|pl|ps|pe)-/,
  /^(?:font|leading|tracking|opacity|blur|backdrop|brightness|contrast|grayscale|hue-rotate|invert|saturate|sepia)-/,
];

export function classifyLayoutSlotToken(rawToken, extraAllowedPatterns = []) {
  const token = String(rawToken || "").trim();
  if (!token || token.includes("${")) return { allowed: true, reason: "dynamic-skip" };

  const { base: rawBase } = splitVariants(token);
  const noImp = rawBase.replace(/^!/, "").replace(/!$/, "");
  const positive = noImp.startsWith("-") ? noImp.slice(1) : noImp;

  for (const regex of extraAllowedPatterns) {
    if (regex.test(token) || regex.test(noImp)) {
      return { allowed: true, reason: "custom-pattern" };
    }
  }

  // Explicit visual override denylist wins over everything else
  if (VISUAL_POLLUTION_EXACT.has(positive) || VISUAL_POLLUTION_PREFIX_PATTERNS.some((re) => re.test(positive))) {
    return { allowed: false, reason: "visual-utility" };
  }
  if (positive.startsWith("[") && positive.endsWith("]")) {
    if (ARBITRARY_LAYOUT_PROP_REGEX.test(positive)) {
      return { allowed: true, reason: "arbitrary-layout" };
    }
    return { allowed: false, reason: "arbitrary-visual" };
  }

  if (LAYOUT_EXACT_UTILITIES.has(positive) || LAYOUT_PREFIX_PATTERNS.some((re) => re.test(positive))) {
    return { allowed: true, reason: "layout-utility" };
  }

  return { allowed: false, reason: "non-layout-utility" };
}

function matchesPackageEntry(importerRelPath, importSource, packageEntries) {
  if (!importSource || !Array.isArray(packageEntries) || packageEntries.length === 0) return false;
  const cleanSource = importSource.replace(/\\/g, "/").trim();

  // Resolve relative imports against importer directory so relative package paths match too
  let resolvedRel = null;
  if (cleanSource.startsWith(".")) {
    const dir = path.posix.dirname(importerRelPath.replace(/\\/g, "/"));
    resolvedRel = path.posix.normalize(path.posix.join(dir === "." ? "" : dir, cleanSource));
  }

  for (const rawEntry of packageEntries) {
    const entry = String(rawEntry).replace(/\\/g, "/").replace(/\/+$/, "").trim();
    if (!entry) continue;
    if (entry.includes("*") || entry.includes("?")) {
      if (matchGlobList(cleanSource, [entry])) return true;
      if (resolvedRel && matchGlobList(resolvedRel, [entry])) return true;
      continue;
    }
    if (cleanSource === entry || cleanSource.startsWith(`${entry}/`)) return true;
    if (resolvedRel && (resolvedRel === entry || resolvedRel.startsWith(`${entry}/`))) return true;
  }
  return false;
}

export function detectComponentBoundaryIssues(relPath, astResult, componentSpec) {
  const findings = [];
  if (!componentSpec) return findings;
  const {
    packageEntries = [],
    componentNames = [],
    forbiddenVisualProps = ["className", "style"],
    layoutProp = null,
    allowedLayoutClassPatterns = [],
    forbidSpreadBypass = true,
    ownerPaths = [],
  } = componentSpec;

  if (packageEntries.length === 0 && componentNames.length === 0) return findings;
  if (ownerPaths.length > 0 && matchGlobList(relPath, ownerPaths)) return findings;

  const allowedNames = componentNames.length > 0 ? new Set(componentNames) : null;
  const forbiddenSet = new Set(forbiddenVisualProps);
  const compiledLayoutPatterns = allowedLayoutClassPatterns
    .map((p) => {
      try {
        return new RegExp(p);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  for (const usage of astResult.jsxUsages ?? []) {
    if (usage.isNativeElement) continue;
    const isFromPackage = matchesPackageEntry(relPath, usage.importSource, packageEntries);
    if (!isFromPackage) continue;

    const canonicalName = usage.importedName && usage.importedName !== "default"
      ? usage.importedName
      : usage.tagName.split(".").pop();
    if (allowedNames && !allowedNames.has(canonicalName) && !allowedNames.has(usage.tagName)) {
      continue;
    }

    for (const prop of usage.props ?? []) {
      // 1. Spread bypass: {...rest} on governed component
      if (prop.isSpread) {
        if (forbidSpreadBypass) {
          findings.push({
            tier: "T0",
            ruleId: "component.visual-override-prop",
            file: relPath,
            line: prop.line,
            value: `<${usage.tagName} ${prop.rawText}>`,
            evidence: `<${usage.tagName} ${prop.rawText}> (from "${usage.importSource}")`,
            clusterKey: `component.visual-override-prop:${canonicalName}:spread`,
            suggestion: `Pass explicit props to <${usage.tagName}> instead of spreading "${prop.rawText}" to prevent visual prop bypass`,
            reason: `Spread attribute "${prop.rawText}" on standard component <${usage.tagName}> can bypass forbidden visual props (${forbiddenVisualProps.join(", ")})`,
            autofixable: false,
            replacement: null,
          });
        }
        continue;
      }

      // 2. Forbidden visual props: className / style
      if (prop.name && forbiddenSet.has(prop.name)) {
        const altHint = layoutProp
          ? `Use "${layoutProp}" for external layout or standard component variants instead`
          : "Use standard component variants/props instead of external visual overrides";
        findings.push({
          tier: "T0",
          ruleId: "component.visual-override-prop",
          file: relPath,
          line: prop.line,
          value: `<${usage.tagName} ${prop.name}>`,
          evidence: `<${usage.tagName} ${prop.rawText}> (from "${usage.importSource}")`,
          clusterKey: `component.visual-override-prop:${canonicalName}:${prop.name}`,
          suggestion: `Remove "${prop.name}" on <${usage.tagName}>. ${altHint}`,
          reason: `Standard component <${usage.tagName}> (from "${usage.importSource}") forbids external "${prop.name}" visual overrides`,
          autofixable: false,
          replacement: null,
        });
        continue;
      }

      // 3. Controlled layout slot pollution (e.g. layoutClassName="bg-red-500 p-4")
      if (layoutProp && prop.name === layoutProp) {
        const polluted = [];
        for (const tok of prop.tokens ?? []) {
          const check = classifyLayoutSlotToken(tok.raw, compiledLayoutPatterns);
          if (!check.allowed) {
            polluted.push(tok.raw);
          }
        }
        if (polluted.length > 0) {
          const uniquePolluted = [...new Set(polluted)];
          findings.push({
            tier: "T0",
            ruleId: "component.layout-slot-pollution",
            file: relPath,
            line: prop.line,
            value: uniquePolluted.join(" "),
            evidence: `<${usage.tagName} ${prop.rawText}>`,
            clusterKey: `component.layout-slot-pollution:${canonicalName}:${uniquePolluted[0]}`,
            suggestion: `Remove visual classes (${uniquePolluted.join(", ")}) from "${layoutProp}" on <${usage.tagName}>; keep only positioning, sizing, margin, and flex/grid classes`,
            reason: `Layout slot "${layoutProp}" on <${usage.tagName}> only permits external layout utilities, not visual styling`,
            autofixable: false,
            replacement: null,
          });
        }
      }
    }
  }

  return findings;
}

const DS_CONTROL_ATTR_REGEX = /\[data-(?:ds|ui|ojo)-[a-z0-9_-]+|\[data-slot\s*=\s*["']?(?:button|input|select|textarea|trigger)["']?\]/i;

export function detectCssBoundaryIssues(
  relPath,
  cssScan,
  { componentSpec = null, isTokenDefFile = false, checkComponentOverrides = true, checkLocaleAttrHook = true } = {}
) {
  const findings = [];

  // 1. css.locale-attr-hook (T0): localized copy attribute used as CSS hook
  if (checkLocaleAttrHook) {
    for (const hook of cssScan.localeAttrHooks ?? []) {
      findings.push({
        tier: "T0",
        ruleId: "css.locale-attr-hook",
        file: relPath,
        line: hook.line,
        value: hook.hook,
        evidence: hook.evidence,
        clusterKey: `css.locale-attr-hook:${hook.attribute}`,
        suggestion: `Replace localized copy selector "${hook.hook}" with a locale-independent hook such as [data-slot="..."], [data-testid="..."], or a semantic class`,
        reason: `CSS selector depends on localized text attribute "${hook.attribute}" ("${hook.matchedValue}"), which breaks under i18n or copy updates`,
        autofixable: false,
        replacement: null,
      });
    }
  }

  // 2. css.control-visual-takeover (T0): business CSS taking over standard control visuals
  if (checkComponentOverrides && !isTokenDefFile) {
    const ownerPaths = componentSpec?.ownerPaths ?? [];
    const isOwnerFile = ownerPaths.length > 0 && matchGlobList(relPath, ownerPaths);
    if (!isOwnerFile) {
      const customSelectors = (componentSpec?.controlSelectors ?? []).filter(Boolean);
      const seen = new Set();

      const candidates = customSelectors.length > 0
        ? (cssScan.allRules ?? [])
        : (cssScan.controlSelectors ?? []);
      const defaultControlSet = new Set((cssScan.controlSelectors ?? []).map((c) => `${c.line}:${c.fingerprint}`));

      for (const rule of candidates) {
        const isDefaultControl = defaultControlSet.has(`${rule.line}:${rule.fingerprint}`);
        const matchesCustom = customSelectors.some((sel) => rule.selector.includes(sel));
        if (!isDefaultControl && !matchesCustom) continue;

        const isDescendantOrCompound = /[\s>~+]/.test(rule.selector);
        const isDsHook = DS_CONTROL_ATTR_REGEX.test(rule.selector) || matchesCustom;
        const shouldFlag = componentSpec
          ? (isDescendantOrCompound || isDsHook || rule.important)
          : (isDsHook || (isDefaultControl && rule.important));

        if (!shouldFlag) continue;
        const dedup = `${rule.line}:${rule.fingerprint}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);

        findings.push({
          tier: "T0",
          ruleId: "css.control-visual-takeover",
          file: relPath,
          line: rule.line,
          value: rule.fingerprint,
          evidence: rule.evidence,
          clusterKey: `css.control-visual-takeover:${rule.selector}`,
          suggestion: `Remove external control visual override "${rule.selector} { ${rule.cssProperty}: ... }" and use standard component variants or tokens`,
          reason: rule.important
            ? `Business CSS overrides standard control visual property "${rule.cssProperty}" using !important`
            : `Business CSS overrides standard control visual property "${rule.cssProperty}" via selector "${rule.selector}"`,
          autofixable: false,
          replacement: null,
        });
      }
    }
  }

  return findings;
}
