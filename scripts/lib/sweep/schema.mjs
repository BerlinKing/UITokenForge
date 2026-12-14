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
  return {
    valid: errors.length === 0,
    errors,
    registry: {
      schema: REGISTRY_SCHEMA,
      project: typeof raw.project === "string" ? raw.project : null,
      ignoredPaths: Array.isArray(raw.ignoredPaths) ? raw.ignoredPaths : [],
      exceptions: Array.isArray(raw.exceptions) ? raw.exceptions : [],
      decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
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
