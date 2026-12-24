import path from "node:path";
import { readJson } from "../utils.mjs";

export const SPEC_SCHEMA = "uitokenforge.spec/2";
export const REGISTRY_SCHEMA = "uitokenforge.registry/2";
export const RATCHET_SCHEMA = "uitokenforge.ratchet/2";

export const VALID_PROPERTIES = new Set([
  "background",
  "text",
  "icon",
  "stroke",
  "action",
  "functional",
  "on-media",
  "canvas",
  "any",
]);

export const VALID_FOCUS_POLICIES = new Set([
  "none",
  "suppress-on-action-controls",
  "require-token",
]);

export const VALID_GAP_FALLBACK_TYPES = new Set([
  "nearest-component",
  "atomic-token-local",
]);

export const VALID_GAP_STATUSES = new Set([
  "open",
  "resolved",
  "wont-fix",
]);

export function globToRegExp(pattern) {
  const normalized = String(pattern).replace(/\\/g, "/").trim();
  let regex = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchGlobList(relPath, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return false;
  const normalized = relPath.replace(/\\/g, "/");
  return globs.some((pattern) => {
    if (!pattern) return false;
    if (pattern.includes("*") || pattern.includes("?")) {
      return globToRegExp(pattern).test(normalized);
    }
    const clean = pattern.replace(/\\/g, "/").replace(/\/+$/, "");
    return (
      normalized === clean ||
      normalized.startsWith(`${clean}/`) ||
      normalized.endsWith(`/${clean}`)
    );
  });
}

export function validateSpec(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object") {
    return { valid: false, errors: ["Spec must be a JSON object"], spec: null };
  }
  if (raw.schema !== SPEC_SCHEMA) {
    errors.push(`spec.schema must be "${SPEC_SCHEMA}"`);
  }
  if (typeof raw.project !== "string" || !raw.project.trim()) {
    errors.push("spec.project must be a non-empty string");
  }

  const canonicalTokens = {};
  if (raw.canonicalTokens != null) {
    if (typeof raw.canonicalTokens !== "object" || Array.isArray(raw.canonicalTokens)) {
      errors.push("spec.canonicalTokens must be an object map");
    } else {
      for (const [token, meta] of Object.entries(raw.canonicalTokens)) {
        if (!token.startsWith("--")) {
          errors.push(`canonicalTokens key "${token}" must start with "--"`);
          continue;
        }
        const entry = typeof meta === "string" ? { property: meta } : (meta ?? {});
        const property = entry.property ?? "any";
        if (!VALID_PROPERTIES.has(property)) {
          errors.push(`canonicalTokens["${token}"].property "${property}" is invalid`);
        }
        canonicalTokens[token] = {
          property,
          requireDark: Boolean(entry.requireDark),
          allowedTailwindPrefixes: Array.isArray(entry.allowedTailwindPrefixes) ? entry.allowedTailwindPrefixes : null,
          description: typeof entry.description === "string" ? entry.description : "",
        };
      }
    }
  }

  const primitives = new Set();
  if (raw.primitives != null) {
    if (!Array.isArray(raw.primitives)) {
      errors.push("spec.primitives must be an array of CSS variable names");
    } else {
      for (const item of raw.primitives) {
        if (typeof item === "string" && item.startsWith("--")) primitives.add(item);
        else errors.push(`spec.primitives entry "${item}" must start with "--"`);
      }
    }
  }

  const legacyTokens = {};
  if (raw.legacyTokens != null) {
    if (typeof raw.legacyTokens !== "object" || Array.isArray(raw.legacyTokens)) {
      errors.push("spec.legacyTokens must be an object map");
    } else {
      for (const [legacy, meta] of Object.entries(raw.legacyTokens)) {
        if (typeof meta === "string") {
          legacyTokens[legacy] = { replacement: meta, tier: "T0", reason: "" };
        } else if (meta && typeof meta === "object") {
          const tier = meta.tier ?? "T0";
          if (!new Set(["P0", "T0", "T1", "T2"]).has(tier)) {
            errors.push(`legacyTokens["${legacy}"].tier "${tier}" is invalid`);
          }
          legacyTokens[legacy] = {
            replacement: typeof meta.replacement === "string" ? meta.replacement : null,
            tier,
            reason: typeof meta.reason === "string" ? meta.reason : "",
          };
        }
      }
    }
  }

  const retiredTokens = [];
  if (raw.retiredTokens != null) {
    if (!Array.isArray(raw.retiredTokens)) {
      errors.push("spec.retiredTokens must be an array of strings");
    } else {
      const seen = new Set();
      for (const item of raw.retiredTokens) {
        if (typeof item === "string" && item.trim()) {
          const clean = item.trim();
          if (!seen.has(clean)) {
            seen.add(clean);
            retiredTokens.push(clean);
          }
        } else {
          errors.push(`spec.retiredTokens entry "${item}" must be a non-empty string`);
        }
      }
    }
  }

  const frozenStylesheets = [];
  if (raw.frozenStylesheets != null) {
    if (!Array.isArray(raw.frozenStylesheets)) {
      errors.push("spec.frozenStylesheets must be an array");
    } else {
      for (const [idx, entry] of raw.frozenStylesheets.entries()) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          errors.push(`spec.frozenStylesheets[${idx}] must be an object`);
          continue;
        }
        if (typeof entry.path !== "string" || !entry.path.trim()) {
          errors.push(`spec.frozenStylesheets[${idx}].path must be a non-empty string`);
          continue;
        }
        if (!Array.isArray(entry.allowedImporters)) {
          errors.push(`spec.frozenStylesheets[${idx}].allowedImporters must be an array of paths`);
          continue;
        }
        const normalizedPath = entry.path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
        const allowedImporters = [];
        const seenImporters = new Set();
        for (const imp of entry.allowedImporters) {
          if (typeof imp !== "string" || !imp.trim()) {
            errors.push(`spec.frozenStylesheets[${idx}].allowedImporters contains invalid entry "${imp}"`);
            continue;
          }
          const cleanImp = imp.trim().replace(/\\/g, "/").replace(/^\.\//, "");
          if (!seenImporters.has(cleanImp)) {
            seenImporters.add(cleanImp);
            allowedImporters.push(cleanImp);
          }
        }
        let maxLines = null;
        if (entry.maxLines != null) {
          if (typeof entry.maxLines !== "number" || !Number.isInteger(entry.maxLines) || entry.maxLines < 0) {
            errors.push(`spec.frozenStylesheets[${idx}].maxLines must be a non-negative integer`);
          } else {
            maxLines = entry.maxLines;
          }
        }
        let allowedControlSelectors = null;
        if (entry.allowedControlSelectors != null) {
          if (!Array.isArray(entry.allowedControlSelectors)) {
            errors.push(`spec.frozenStylesheets[${idx}].allowedControlSelectors must be an array of strings`);
          } else {
            allowedControlSelectors = entry.allowedControlSelectors.map((s) => String(s).trim()).filter(Boolean);
          }
        }
        frozenStylesheets.push({
          path: normalizedPath,
          allowedImporters,
          maxLines,
          forbidNewControlSelectors: Boolean(entry.forbidNewControlSelectors),
          allowedControlSelectors,
        });
      }
    }
  }

  const scopedDomains = [];
  if (raw.scopedDomains != null) {
    if (!Array.isArray(raw.scopedDomains)) {
      errors.push("spec.scopedDomains must be an array");
    } else {
      const seenDomainNames = new Set();
      for (const [idx, domain] of raw.scopedDomains.entries()) {
        if (!domain || typeof domain !== "object" || Array.isArray(domain)) {
          errors.push(`spec.scopedDomains[${idx}] must be an object`);
          continue;
        }
        if (typeof domain.name !== "string" || !domain.name.trim()) {
          errors.push(`spec.scopedDomains[${idx}].name must be a non-empty string`);
          continue;
        }
        if (typeof domain.prefix !== "string" || !domain.prefix.trim().startsWith("--")) {
          errors.push(`spec.scopedDomains[${idx}].prefix must start with "--"`);
          continue;
        }
        if (!Array.isArray(domain.allowedPaths) || domain.allowedPaths.length === 0) {
          errors.push(`spec.scopedDomains[${idx}].allowedPaths must be a non-empty array of path globs`);
          continue;
        }
        if (domain.tokenDefinitionFiles != null && !Array.isArray(domain.tokenDefinitionFiles)) {
          errors.push(`spec.scopedDomains[${idx}].tokenDefinitionFiles must be an array of paths`);
          continue;
        }
        const name = domain.name.trim();
        if (seenDomainNames.has(name)) {
          errors.push(`spec.scopedDomains contains duplicate name "${name}"`);
          continue;
        }
        seenDomainNames.add(name);
        const allowedPaths = domain.allowedPaths
          .map((p) => (typeof p === "string" ? p.trim().replace(/\\/g, "/").replace(/^\.\//, "") : ""))
          .filter(Boolean);
        if (allowedPaths.length === 0) {
          errors.push(`spec.scopedDomains[${idx}].allowedPaths contains no valid path globs`);
          continue;
        }
        const tokenDefinitionFiles = Array.isArray(domain.tokenDefinitionFiles)
          ? domain.tokenDefinitionFiles
              .map((p) => (typeof p === "string" ? p.trim().replace(/\\/g, "/").replace(/^\.\//, "") : ""))
              .filter(Boolean)
          : [];
        scopedDomains.push({
          name,
          prefix: domain.prefix.trim(),
          tokenDefinitionFiles,
          allowedPaths,
          requireDark: domain.requireDark !== false,
        });
      }
    }
  }

  let components = null;
  if (raw.components != null) {
    if (typeof raw.components !== "object" || Array.isArray(raw.components)) {
      errors.push("spec.components must be an object");
    } else {
      const c = raw.components;
      if (c.packageEntries != null && !Array.isArray(c.packageEntries)) {
        errors.push("spec.components.packageEntries must be an array of strings");
      }
      if (c.componentNames != null && !Array.isArray(c.componentNames)) {
        errors.push("spec.components.componentNames must be an array of strings");
      }
      if (c.forbiddenVisualProps != null && !Array.isArray(c.forbiddenVisualProps)) {
        errors.push("spec.components.forbiddenVisualProps must be an array of strings");
      }
      if (c.layoutProp != null && typeof c.layoutProp !== "string") {
        errors.push("spec.components.layoutProp must be a string");
      }
      if (c.allowedLayoutClassPatterns != null && !Array.isArray(c.allowedLayoutClassPatterns)) {
        errors.push("spec.components.allowedLayoutClassPatterns must be an array of regex strings");
      }
      if (c.controlSelectors != null && !Array.isArray(c.controlSelectors)) {
        errors.push("spec.components.controlSelectors must be an array of strings");
      }
      if (c.ownerPaths != null && !Array.isArray(c.ownerPaths)) {
        errors.push("spec.components.ownerPaths must be an array of glob strings");
      }
      components = {
        packageEntries: Array.isArray(c.packageEntries)
          ? c.packageEntries.map((s) => String(s).trim()).filter(Boolean)
          : [],
        componentNames: Array.isArray(c.componentNames)
          ? c.componentNames.map((s) => String(s).trim()).filter(Boolean)
          : [],
        forbiddenVisualProps: Array.isArray(c.forbiddenVisualProps)
          ? c.forbiddenVisualProps.map((s) => String(s).trim()).filter(Boolean)
          : ["className", "style"],
        layoutProp: typeof c.layoutProp === "string" && c.layoutProp.trim() ? c.layoutProp.trim() : null,
        allowedLayoutClassPatterns: Array.isArray(c.allowedLayoutClassPatterns)
          ? c.allowedLayoutClassPatterns.map((s) => String(s).trim()).filter(Boolean)
          : [],
        forbidSpreadBypass: c.forbidSpreadBypass !== false,
        controlSelectors: Array.isArray(c.controlSelectors)
          ? c.controlSelectors.map((s) => String(s).trim()).filter(Boolean)
          : [],
        ownerPaths: Array.isArray(c.ownerPaths)
          ? c.ownerPaths.map((s) => String(s).trim()).filter(Boolean)
          : [],
      };
    }
  }

  let contractSync = null;
  if (raw.contractSync != null) {
    if (typeof raw.contractSync !== "object" || Array.isArray(raw.contractSync)) {
      errors.push("spec.contractSync must be an object");
    } else {
      const cs = raw.contractSync;
      if (cs.machineContractFile != null && typeof cs.machineContractFile !== "string") {
        errors.push("spec.contractSync.machineContractFile must be a string");
      }
      if (cs.componentEntryFiles != null && !Array.isArray(cs.componentEntryFiles)) {
        errors.push("spec.contractSync.componentEntryFiles must be an array of file paths");
      }
      if (cs.ignoreUnregisteredCssVars != null && !Array.isArray(cs.ignoreUnregisteredCssVars)) {
        errors.push("spec.contractSync.ignoreUnregisteredCssVars must be an array of strings");
      }
      contractSync = {
        machineContractFile:
          typeof cs.machineContractFile === "string" && cs.machineContractFile.trim()
            ? cs.machineContractFile.trim().replace(/\\/g, "/").replace(/^\.\//, "")
            : null,
        componentEntryFiles: Array.isArray(cs.componentEntryFiles)
          ? cs.componentEntryFiles.map((s) => String(s).trim().replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean)
          : [],
        ignoreUnregisteredCssVars: Array.isArray(cs.ignoreUnregisteredCssVars)
          ? cs.ignoreUnregisteredCssVars.map((s) => String(s).trim()).filter(Boolean)
          : [],
      };
    }
  }

  const modules = [];
  if (raw.modules != null) {
    if (!Array.isArray(raw.modules)) {
      errors.push("spec.modules must be an array");
    } else {
      for (const mod of raw.modules) {
        if (!mod || typeof mod.name !== "string" || !Array.isArray(mod.paths)) {
          errors.push("Each spec.modules entry requires { name: string, paths: string[] }");
          continue;
        }
        modules.push({ name: mod.name, paths: mod.paths });
      }
    }
  }

  const policiesRaw = raw.policies ?? {};
  const focusRing = policiesRaw.focusRing ?? "none";
  if (!VALID_FOCUS_POLICIES.has(focusRing)) {
    errors.push(`spec.policies.focusRing "${focusRing}" is invalid`);
  }

  const policies = {
    focusRing,
    enforceCrossProperty: policiesRaw.enforceCrossProperty !== false,
    checkDarkTheme: policiesRaw.checkDarkTheme !== false,
    checkTailwindPalette: policiesRaw.checkTailwindPalette !== false,
    checkUnknownTailwindTokens: policiesRaw.checkUnknownTailwindTokens !== false,
    checkTailwindCascade: policiesRaw.checkTailwindCascade !== false,
    checkComponentOverrides: policiesRaw.checkComponentOverrides !== false,
    checkLocaleAttrHook: policiesRaw.checkLocaleAttrHook !== false,
    strictCanonicalTailwind: Boolean(policiesRaw.strictCanonicalTailwind),
    tailwindTokenPrefix: typeof policiesRaw.tailwindTokenPrefix === "string" ? policiesRaw.tailwindTokenPrefix : "color-",
    t1ColorPatterns: Array.isArray(policiesRaw.t1ColorPatterns) ? policiesRaw.t1ColorPatterns : [],
  };

  return {
    valid: errors.length === 0,
    errors,
    spec: {
      schema: SPEC_SCHEMA,
      project: raw.project ?? "default",
      version: String(raw.version ?? "1.0"),
      tokenDefinitionFiles: Array.isArray(raw.tokenDefinitionFiles) ? raw.tokenDefinitionFiles : [],
      tailwindConfigFiles: Array.isArray(raw.tailwindConfigFiles) ? raw.tailwindConfigFiles : [],
      tailwindAllowedKeys: Array.isArray(raw.tailwindAllowedKeys) ? raw.tailwindAllowedKeys : [],
      modules,
      canonicalTokens,
      primitives,
      legacyTokens,
      retiredTokens,
      frozenStylesheets,
      scopedDomains,
      components,
      contractSync,
      scales: raw.scales && typeof raw.scales === "object" ? raw.scales : {},
      policies,
    },
  };
}

export function validateRegistry(raw) {
  if (raw == null) {
    return {
      valid: true,
      errors: [],
      registry: {
        schema: REGISTRY_SCHEMA,
        project: null,
        ignoredPaths: [],
        exceptions: [],
        decisions: [],
        gaps: [],
      },
    };
  }
  const errors = [];
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["Registry must be a JSON object"], registry: null };
  }
  if (raw.schema !== REGISTRY_SCHEMA) {
    errors.push(`registry.schema must be "${REGISTRY_SCHEMA}"`);
  }
  if (raw.ignoredPaths != null && !Array.isArray(raw.ignoredPaths)) {
    errors.push("registry.ignoredPaths must be an array");
  }
  if (raw.exceptions != null && !Array.isArray(raw.exceptions)) {
    errors.push("registry.exceptions must be an array");
  }
  if (raw.decisions != null && !Array.isArray(raw.decisions)) {
    errors.push("registry.decisions must be an array");
  }

  const gaps = [];
  if (raw.gaps != null) {
    if (!Array.isArray(raw.gaps)) {
      errors.push("registry.gaps must be an array");
    } else {
      const seenGapIds = new Set();
      for (const [idx, g] of raw.gaps.entries()) {
        if (!g || typeof g !== "object" || Array.isArray(g)) {
          errors.push(`registry.gaps[${idx}] must be an object`);
          continue;
        }
        if (typeof g.id !== "string" || !g.id.trim()) {
          errors.push(`registry.gaps[${idx}].id must be a non-empty string`);
          continue;
        }
        const id = g.id.trim();
        if (seenGapIds.has(id)) {
          errors.push(`registry.gaps contains duplicate id "${id}"`);
          continue;
        }
        seenGapIds.add(id);

        if (typeof g.location !== "string" || !g.location.trim()) {
          errors.push(`registry.gaps[${idx}].location must be a non-empty string`);
        }
        if (typeof g.missingCapability !== "string" || !g.missingCapability.trim()) {
          errors.push(`registry.gaps[${idx}].missingCapability must be a non-empty string`);
        }
        if (!VALID_GAP_FALLBACK_TYPES.has(g.fallbackType)) {
          errors.push(
            `registry.gaps[${idx}].fallbackType "${g.fallbackType}" must be "nearest-component" or "atomic-token-local"`
          );
        }
        if (!Array.isArray(g.fallbackPaths) || g.fallbackPaths.length === 0) {
          errors.push(`registry.gaps[${idx}].fallbackPaths must be a non-empty array of file paths/globs`);
        }
        if (typeof g.owner !== "string" || !g.owner.trim()) {
          errors.push(`registry.gaps[${idx}].owner must be a non-empty string`);
        }
        if (!VALID_GAP_STATUSES.has(g.status)) {
          errors.push(`registry.gaps[${idx}].status "${g.status}" must be "open", "resolved", or "wont-fix"`);
        }
        if (g.resolvedBy != null && typeof g.resolvedBy !== "string") {
          errors.push(`registry.gaps[${idx}].resolvedBy must be a string when present`);
        }

        const fallbackPaths = Array.isArray(g.fallbackPaths)
          ? g.fallbackPaths
              .map((p) => (typeof p === "string" ? p.trim().replace(/\\/g, "/").replace(/^\.\//, "") : ""))
              .filter(Boolean)
          : [];

        gaps.push({
          id,
          location: typeof g.location === "string" ? g.location.trim() : "",
          missingCapability: typeof g.missingCapability === "string" ? g.missingCapability.trim() : "",
          fallbackType: g.fallbackType,
          fallbackPaths,
          owner: typeof g.owner === "string" ? g.owner.trim() : "",
          status: g.status,
          ...(typeof g.resolvedBy === "string" && g.resolvedBy.trim() ? { resolvedBy: g.resolvedBy.trim() } : {}),
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    registry: {
      schema: REGISTRY_SCHEMA,
      project: typeof raw.project === "string" ? raw.project : null,
      ignoredPaths: Array.isArray(raw.ignoredPaths) ? raw.ignoredPaths : [],
      exceptions: Array.isArray(raw.exceptions) ? raw.exceptions : [],
      decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
      gaps,
    },
  };
}

export async function loadSpec(specPath) {
  if (!specPath) {
    return validateSpec({ schema: SPEC_SCHEMA, project: "default" }).spec;
  }
  const raw = await readJson(path.resolve(specPath));
  const result = validateSpec(raw);
  if (!result.valid) {
    throw new Error(`Invalid spec.json (${specPath}): ${result.errors.join("; ")}`);
  }
  return result.spec;
}

export async function loadRegistry(registryPath) {
  if (!registryPath) {
    return validateRegistry(null).registry;
  }
  const raw = await readJson(path.resolve(registryPath));
  const result = validateRegistry(raw);
  if (!result.valid) {
    throw new Error(`Invalid registry.json (${registryPath}): ${result.errors.join("; ")}`);
  }
  return result.registry;
}

// V2 without a complete local binding is useful for investigation only.
export function historyMatch(registry, finding, context, now = Date.now()) {
  const all = [...registry.exceptions.map(record=>({record,kind:"exception"})),
    ...registry.decisions.map(record=>({record,kind:"decision"}))];
  const candidates = all.filter(({record:r})=>r && !r.cancelled &&
    (!r.context || !context || ["file","line","column","role","theme","state","property"].every(k=>!r.context[k] || r.context[k]===(finding[k]??context[k]))) &&
    (!r.paths?.length || matchGlobList(finding.file,r.paths)) &&
    (!r.ruleIds?.length || r.ruleIds.includes(finding.ruleId)) &&
    (!r.match || finding.value.includes(r.match) || finding.evidence?.includes(r.match)));
  const result = {candidates:candidates.map(c=>c.record.id)};
  if (!context || registry.project!==context.project || candidates.length!==1) return result;
  const {record,kind}=candidates[0];
  const expected={...context,file:finding.file,line:finding.line,ruleId:finding.ruleId,value:finding.value};
  const fields=["project","source","specVersion","specHash","role","theme","property","state","file","line","ruleId","value","column"];
  if (fields.every(k=>expected[k] && expected[k]===record.context?.[k]) &&
      (!record.expiresAt || Date.parse(record.expiresAt)>now) &&
      (kind==="decision" ? record.match===finding.value : record.values?.includes(finding.value)))
    result[kind]=record;
  return result;
}
