import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { productMap, scopePath, readSource } from "./product-map.mjs";
import { checkChanges } from "./changes.mjs";
import { discoverProject } from "./sweep/init.mjs";
import { reconRepository } from "./element-recon.mjs";
import { sweepRepository } from "./sweep/engine.mjs";

export async function projectFile(root, relative) {
  const file = path.resolve(root, scopePath(relative));
  if (file !== await realpath(file)) throw new Error("Unexpected symbolic link");
  return file;
}
export async function projectJson(root, relative) {
  if (!relative.endsWith(".json")) throw new Error("Expected a JSON input");
  return JSON.parse(await readSource(root, scopePath(relative)));
}

// Only counts leave the local runtime. Keep paths and detailed observations local.
export async function investigate(repository, tool, options = {}) {
  const root = await realpath(repository);
  const scope = scopePath(options.scope);
  const result = (message, counts, rows = [], status = "static") => ({
    schema: "governui.investigation/1", tool, status, message, counts,
    evidence: rows.slice(0, 50), omitted: Math.max(0, rows.length - 50),
  });
  const blocked = reason => result(reason, {}, [], "blocked");
  if (tool === "changes") {
    const r = await checkChanges(root, { scope, base: options.base, staged: options.staged });
    const counts = { direct: r.direct.length, affected: r.sharedImpact.length, added: r.added.length, historical: r.historical.length, removed: r.removed.length, gaps: r.unknown.length };
    return result(`${r.comparison.base} (${r.comparison.commit ?? "无有效基准"}) → ${r.comparison.target}，仅静态观察`, counts,
      [...r.direct, ...r.sharedImpact.map(file => ({ file, indirect: true })), ...r.added, ...r.unknown], r.status === "compared" ? "static" : r.status);
  }
  if (tool === "map") {
    const r = await productMap(root, { scope });
    const byTarget = new Map();
    for (const entry of r.entries) for (const route of entry.routes) {
      if (route.target) byTarget.set(route.target, {file:entry.file, line:route.line, path:route.path});
    }
    const entries = r.entries.map(({ file, pageCandidate, calls, consumers, routes }) => ({
      file, pageCandidate, registration: byTarget.get(file), calls: calls.slice(0, 10), consumers: consumers.slice(0, 20), routes: routes.slice(0, 10),
    }));
    // Reserve space for page handles even when a large project has many gaps.
    const pages = entries.filter(e => e.pageCandidate);
    const report = result("目录为候选，尚未实景验证", { ...r.summary, gaps: r.gaps.length },
      [...pages.slice(0, 8), ...r.gaps, ...pages.slice(8), ...entries.filter(e => !e.pageCandidate)],
      r.gaps.length ? "partial" : "static");
    // Preserve the full local index separately from the bounded evidence sample.
    report.pageIndex = pages.map(e => e.file);
    if (options.interactions) {
      report.includeOverview = options.includeOverview;
      const signals = r.entries.filter(e => e.role === "scope").flatMap(e =>
        e.interactions.map(hit => ({file:e.file, ...hit})));
      report.interactions = ["dialog", "context", "permission"].map(kind => {
        const hits = signals.filter(h => h.kind === kind);
        return {kind, count:hits.length, samples:hits.slice(0, 5)};
      });
    }
    return report;
  }
  if (tool === "recon") {
    if (!options.recon) return blocked("请用 --recon 指定已标注的元素范围 JSON");
    const input = await projectJson(root, options.recon);
    const report = await reconRepository(root, input, { typescript: createRequire(import.meta.url).resolve("typescript") });
    const { elements, activeStyleFacts, unresolvedExpressions } = report.summary;
    return result("按标注范围调查，未验证运行时状态", { elements, activeStyleFacts, unresolvedExpressions },
      report.elements.map(e => ({ file: e.file, element: e.id, lines: e.sources.map(s => s.line) })), unresolvedExpressions ? "partial" : "static");
  }
  if (tool === "init") {
    const dir = await projectFile(root, scope);
    if (!(await stat(dir)).isDirectory()) return blocked("项目发现需要目录");
    const { profile, spec } = await discoverProject(dir, { inventoryOnly: true });
    return result("推断的目录、主题和颜色候选，未确认规范", {
      modules: profile.moduleCount, themes: profile.themes.mechanisms.length, tokens: profile.detectedCanonicalColorTokens,
    }, [{ mechanisms: profile.themes.mechanisms, tokens: Object.keys(spec.canonicalTokens).slice(0, 8),
      definitions: profile.tokenDefinitionFiles.slice(0, 4) }, ...spec.modules, ...profile.tokenDefinitionFiles.map(file => ({ file }))]);
  }
  if (tool === "sweep") {
    if (!options.spec || !options.confirmed) return blocked("需要 --spec 和 --confirmed-spec，且仅限已经核验的规则");
    const specObject = await projectJson(root, options.spec);
    await projectFile(root, scope);
    const report = await sweepRepository(root, { scope, specObject, strictHistory: true });
    return result("按本次指定的规范检查，未修改文件", report.totals,
      report.findings.map(({ tier, ruleId, file, line, value }) => ({ tier, ruleId, file, line, value })));
  }
  throw new Error("Unknown investigation");
}
