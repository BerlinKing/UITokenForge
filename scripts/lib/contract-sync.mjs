import { access, readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { scanCssFile } from "./sweep/css-scanner.mjs";
import { loadSpec, validateSpec } from "./sweep/schema.mjs";
import { collectSpecTokenDeclarations } from "./token-contract.mjs";
import { generatedAt, readJson } from "./utils.mjs";

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveRelativeTsModule(baseDir, specifier) {
  const clean = specifier.replace(/\.[cm]?js$/, "");
  const candidates = [
    specifier,
    `${clean}.ts`,
    `${clean}.tsx`,
    `${clean}.mts`,
    `${clean}.js`,
    `${clean}.jsx`,
    `${clean}.mjs`,
    path.join(clean, "index.ts"),
    path.join(clean, "index.tsx"),
    path.join(clean, "index.js"),
    path.join(clean, "index.jsx"),
    path.join(clean, "index.mjs"),
  ];
  for (const cand of candidates) {
    const full = path.resolve(baseDir, cand);
    if (await fileExists(full)) return full;
  }
  return null;
}

function hasExportModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  );
}

async function collectFileExports(absFile, visited = new Set(), out = { all: new Set(), components: new Set() }) {
  const resolved = path.resolve(absFile);
  if (visited.has(resolved) || !(await fileExists(resolved))) return out;
  visited.add(resolved);

  const text = await readFile(resolved, "utf8");
  const ext = path.extname(resolved).toLowerCase();
  const scriptKind =
    ext === ".tsx" ? ts.ScriptKind.TSX :
    ext === ".jsx" ? ts.ScriptKind.JSX :
    ext === ".ts" || ext === ".mts" || ext === ".cts" ? ts.ScriptKind.TS :
    ts.ScriptKind.JS;
  const sf = ts.createSourceFile(resolved, text, ts.ScriptTarget.Latest, true, scriptKind);

  const addExport = (name) => {
    if (!name || name === "default") return;
    out.all.add(name);
    if (/^[A-Z][A-Za-z0-9_]*$/.test(name)) {
      out.components.add(name);
    }
  };

  const starReExports = [];

  for (const stmt of sf.statements) {
    // export function Button() {} / export class Button {}
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && hasExportModifier(stmt) && stmt.name) {
      addExport(stmt.name.text);
      continue;
    }

    // export const Button = ...
    if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          addExport(decl.name.text);
        }
      }
      continue;
    }

    // export { Button, Foo as Bar } [from "./Button"] / export * from "./Button"
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          addExport(el.name.text);
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (spec.startsWith(".")) {
          starReExports.push(spec);
        }
      } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
        addExport(stmt.exportClause.name.text);
      }
    }
  }

  const dir = path.dirname(resolved);
  for (const relSpec of starReExports) {
    const target = await resolveRelativeTsModule(dir, relSpec);
    if (target) {
      await collectFileExports(target, visited, out);
    }
  }

  return out;
}

function extractMachineContractData(raw) {
  const tokens = new Set();
  const components = new Set();

  const addTokenList = (val) => {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.startsWith("--")) tokens.add(item);
        else if (item && typeof item === "object" && typeof item.name === "string" && item.name.startsWith("--")) {
          tokens.add(item.name);
        }
      }
    } else if (val && typeof val === "object") {
      for (const key of Object.keys(val)) {
        if (key.startsWith("--")) tokens.add(key);
      }
    }
  };

  if (raw && typeof raw === "object") {
    addTokenList(raw.tokens);
    addTokenList(raw.canonicalTokens);
    addTokenList(raw.primitives);

    if (Array.isArray(raw.components)) {
      for (const item of raw.components) {
        if (typeof item === "string" && item.trim()) components.add(item.trim());
        else if (item && typeof item === "object" && typeof item.name === "string" && item.name.trim()) {
          components.add(item.name.trim());
        }
      }
    } else if (raw.components && typeof raw.components === "object") {
      for (const key of Object.keys(raw.components)) {
        if (key.trim()) components.add(key.trim());
      }
    }
  }

  return {
    hasTokensSection: raw?.tokens != null || raw?.canonicalTokens != null || raw?.primitives != null,
    hasComponentsSection: raw?.components != null,
    tokens,
    components,
  };
}

export async function verifyContract(repoRoot, options = {}) {
  const root = path.resolve(repoRoot);
  let spec;
  if (options.specObject) {
    const validated = validateSpec(options.specObject);
    if (!validated.valid) throw new Error(`Invalid specObject: ${validated.errors.join("; ")}`);
    spec = validated.spec;
  } else {
    if (!options.specPath) throw new Error("verify-contract requires --spec <spec.json>");
    spec = await loadSpec(options.specPath);
  }

  const decls = collectSpecTokenDeclarations(spec);
  const missingFiles = [];
  const sourceDefs = new Map(); // token -> [{ file, line, scope, value }]

  // Gather all token definition files (top-level + any scopedDomains definition files)
  const scopedDomainDefFiles = (spec.scopedDomains ?? []).flatMap((d) =>
    Array.isArray(d?.tokenDefinitionFiles) ? d.tokenDefinitionFiles : []
  );
  const tokenDefFiles = [...new Set([...(spec.tokenDefinitionFiles ?? []), ...scopedDomainDefFiles])];

  for (const rel of tokenDefFiles) {
    const abs = path.resolve(root, rel);
    if (!(await fileExists(abs))) {
      missingFiles.push({ file: rel, role: "tokenDefinitionFile" });
      continue;
    }
    const text = await readFile(abs, "utf8");
    const scanned = scanCssFile(rel, text, { isTokenDefFile: true });
    for (const def of scanned.definitions) {
      if (!sourceDefs.has(def.name)) sourceDefs.set(def.name, []);
      sourceDefs.get(def.name).push({
        file: def.file,
        line: def.line,
        scope: def.scope,
        value: def.value,
      });
    }
  }

  // 1. Ghost tokens: declared in spec canonicalTokens / primitives but absent from tokenDefinitionFiles
  const ghostTokens = [];
  for (const token of [...decls.canonical].sort()) {
    if (!sourceDefs.has(token)) {
      ghostTokens.push({ token, declaredIn: "canonicalTokens" });
    }
  }
  for (const token of [...decls.primitives].sort()) {
    if (!sourceDefs.has(token)) {
      ghostTokens.push({ token, declaredIn: "primitives" });
    }
  }

  // 2. Retired conflicts: retiredTokens overlapping tokenDefinitionFiles, canonicalTokens, or primitives
  const retiredConflicts = [];
  for (const token of [...decls.retired].sort()) {
    if (decls.canonical.has(token)) {
      retiredConflicts.push({ token, conflictWith: "canonicalTokens", file: null, line: null });
    }
    if (decls.primitives.has(token)) {
      retiredConflicts.push({ token, conflictWith: "primitives", file: null, line: null });
    }
    if (sourceDefs.has(token)) {
      const first = sourceDefs.get(token)[0];
      retiredConflicts.push({
        token,
        conflictWith: "tokenDefinitionFiles",
        file: first.file,
        line: first.line,
      });
    }
  }

  // 3. Unregistered source tokens: defined in tokenDefinitionFiles but missing from spec
  const ignorePatterns = (spec.contractSync?.ignoreUnregisteredCssVars ?? [])
    .map((p) => {
      try {
        return new RegExp(p);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  const unregisteredSourceTokens = [];
  for (const [token, defs] of [...sourceDefs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (decls.canonical.has(token) || decls.primitives.has(token) || decls.legacy.has(token) || decls.retired.has(token)) {
      continue;
    }
    if (decls.scopedDomainPrefixes.some((prefix) => token.startsWith(prefix))) {
      continue;
    }
    if (ignorePatterns.some((re) => re.test(token))) {
      continue;
    }
    const first = defs[0];
    unregisteredSourceTokens.push({
      token,
      file: first.file,
      line: first.line,
    });
  }

  // 4. External machine contract file & component entry exports sync
  const machineContractRel = options.machineContractFile ?? spec.contractSync?.machineContractFile ?? null;
  const componentEntryRels = [
    ...new Set([
      ...(spec.contractSync?.componentEntryFiles ?? []),
      ...(options.componentEntryFiles ?? []),
    ]),
  ];

  const exportedSymbols = { all: new Set(), components: new Set() };
  for (const entryRel of componentEntryRels) {
    const absEntry = path.resolve(root, entryRel);
    if (!(await fileExists(absEntry))) {
      missingFiles.push({ file: entryRel, role: "componentEntryFile" });
      continue;
    }
    await collectFileExports(absEntry, new Set(), exportedSymbols);
  }

  const machineContractTokens = { missingInContract: [], extraInContract: [] };
  const componentExports = { missingInContract: [], missingInExports: [] };

  if (machineContractRel) {
    const absContract = path.resolve(root, machineContractRel);
    if (!(await fileExists(absContract))) {
      missingFiles.push({ file: machineContractRel, role: "machineContractFile" });
    } else {
      const rawContract = await readJson(absContract);
      const parsed = extractMachineContractData(rawContract);

      if (parsed.hasTokensSection) {
        for (const token of [...decls.allActive].sort()) {
          if (!parsed.tokens.has(token)) {
            machineContractTokens.missingInContract.push({ token, contractFile: machineContractRel });
          }
        }
        for (const token of [...parsed.tokens].sort()) {
          if (!decls.allActive.has(token) && !sourceDefs.has(token)) {
            machineContractTokens.extraInContract.push({ token, contractFile: machineContractRel });
          } else if (!decls.allActive.has(token) && !decls.scopedDomainPrefixes.some((p) => token.startsWith(p))) {
            machineContractTokens.extraInContract.push({ token, contractFile: machineContractRel });
          }
        }
      }

      if (parsed.hasComponentsSection && componentEntryRels.length > 0) {
        for (const comp of [...exportedSymbols.components].sort()) {
          if (!parsed.components.has(comp)) {
            componentExports.missingInContract.push({ component: comp, contractFile: machineContractRel });
          }
        }
        for (const comp of [...parsed.components].sort()) {
          if (!exportedSymbols.all.has(comp)) {
            componentExports.missingInExports.push({ component: comp, contractFile: machineContractRel });
          }
        }
      }
    }
  } else if ((spec.components?.componentNames?.length ?? 0) > 0 && componentEntryRels.length > 0) {
    const declaredComps = new Set(spec.components.componentNames);
    for (const comp of [...exportedSymbols.components].sort()) {
      if (!declaredComps.has(comp)) {
        componentExports.missingInContract.push({ component: comp, contractFile: "spec.components.componentNames" });
      }
    }
    for (const comp of [...declaredComps].sort()) {
      if (!exportedSymbols.all.has(comp)) {
        componentExports.missingInExports.push({ component: comp, contractFile: "spec.components.componentNames" });
      }
    }
  }

  const machineContractTokenDrift =
    machineContractTokens.missingInContract.length + machineContractTokens.extraInContract.length;
  const componentExportDrift =
    componentExports.missingInContract.length + componentExports.missingInExports.length;
  const totalIssues =
    missingFiles.length +
    ghostTokens.length +
    unregisteredSourceTokens.length +
    retiredConflicts.length +
    machineContractTokenDrift +
    componentExportDrift;

  return {
    schema: "uitokenforge.contract-sync/1",
    generatedAt: generatedAt(),
    project: spec.project,
    specVersion: spec.version,
    repoRoot: root,
    passed: totalIssues === 0,
    stats: {
      tokenDefinitionFilesChecked: tokenDefFiles.length,
      sourceTokensFound: sourceDefs.size,
      declaredCanonicalTokens: decls.canonical.size,
      declaredPrimitives: decls.primitives.size,
      retiredTokensChecked: decls.retired.size,
      componentEntryFilesChecked: componentEntryRels.length,
      exportedComponentsFound: exportedSymbols.components.size,
      machineContractFile: machineContractRel,
    },
    summary: {
      missingFiles: missingFiles.length,
      ghostTokens: ghostTokens.length,
      unregisteredSourceTokens: unregisteredSourceTokens.length,
      retiredConflicts: retiredConflicts.length,
      machineContractTokenDrift,
      componentExportDrift,
      totalIssues,
    },
    diffs: {
      missingFiles,
      ghostTokens,
      unregisteredSourceTokens,
      retiredConflicts,
      machineContractTokens,
      componentExports,
    },
  };
}

export function formatContractSyncTerminal(result) {
  const status = result.passed ? "PASS" : "FAIL";
  const lines = [];
  lines.push(`Contract Sync Verification [${status}] — ${result.project} (v${result.specVersion})`);
  lines.push(
    `Checked ${result.stats.tokenDefinitionFilesChecked} token def files (${result.stats.sourceTokensFound} vars) | ` +
    `Declared: ${result.stats.declaredCanonicalTokens} canonical, ${result.stats.declaredPrimitives} primitives, ${result.stats.retiredTokensChecked} retired`
  );
  if (result.stats.componentEntryFilesChecked > 0 || result.stats.machineContractFile) {
    lines.push(
      `Component sync: ${result.stats.exportedComponentsFound} exported components from ${result.stats.componentEntryFilesChecked} entry file(s)` +
      (result.stats.machineContractFile ? ` vs ${result.stats.machineContractFile}` : "")
    );
  }
  lines.push(`Issues: ${result.summary.totalIssues}`);

  const { diffs } = result;
  if (diffs.missingFiles.length > 0) {
    lines.push("");
    lines.push(`Missing Files (${diffs.missingFiles.length}):`);
    for (const m of diffs.missingFiles) {
      lines.push(`  - [${m.role}] ${m.file}`);
    }
  }
  if (diffs.ghostTokens.length > 0) {
    lines.push("");
    lines.push(`Ghost Tokens in spec.json (${diffs.ghostTokens.length} — declared but missing from source CSS):`);
    for (const g of diffs.ghostTokens) {
      lines.push(`  - ${g.token} (declared in ${g.declaredIn})`);
    }
  }
  if (diffs.unregisteredSourceTokens.length > 0) {
    lines.push("");
    lines.push(`Unregistered Source Tokens (${diffs.unregisteredSourceTokens.length} — defined in CSS but missing from spec.json):`);
    for (const u of diffs.unregisteredSourceTokens) {
      lines.push(`  - ${u.token} (${u.file}:${u.line})`);
    }
  }
  if (diffs.retiredConflicts.length > 0) {
    lines.push("");
    lines.push(`Retired Token Conflicts (${diffs.retiredConflicts.length} — simultaneously retired and active/defined):`);
    for (const c of diffs.retiredConflicts) {
      const loc = c.file ? ` at ${c.file}:${c.line}` : "";
      lines.push(`  - ${c.token} conflicts with ${c.conflictWith}${loc}`);
    }
  }
  if (diffs.machineContractTokens.missingInContract.length > 0 || diffs.machineContractTokens.extraInContract.length > 0) {
    lines.push("");
    lines.push("Machine Contract Token Drift:");
    for (const m of diffs.machineContractTokens.missingInContract) {
      lines.push(`  - missing in ${m.contractFile}: ${m.token}`);
    }
    for (const e of diffs.machineContractTokens.extraInContract) {
      lines.push(`  - stale/extra in ${e.contractFile}: ${e.token}`);
    }
  }
  if (diffs.componentExports.missingInContract.length > 0 || diffs.componentExports.missingInExports.length > 0) {
    lines.push("");
    lines.push("Component Export Drift:");
    for (const m of diffs.componentExports.missingInContract) {
      lines.push(`  - exported in code but missing in ${m.contractFile}: ${m.component}`);
    }
    for (const e of diffs.componentExports.missingInExports) {
      lines.push(`  - listed in ${e.contractFile} but not exported: ${e.component}`);
    }
  }

  return lines.join("\n");
}
