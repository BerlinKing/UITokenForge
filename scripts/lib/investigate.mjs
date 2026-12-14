import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { pageKnowledge, stateChecklist } from "./page-knowledge.mjs";
import { sha } from "./utils.mjs";
import { productMap, scopePath, readSource, reachable } from "./product-map.mjs";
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
    const versions = new Map();
    const r = await productMap(root, { scope, versions, parseCache:options.parseCache });
    const byTarget = new Map(), dependencies = new Map(), lookup = new Map();
    for (const entry of r.entries) {
      lookup.set(entry.file,entry);
      dependencies.set(entry.file, new Set([...entry.imports,...entry.variableLinks].map(i=>i.target)));
      for (const route of entry.routes) if (route.target) {
        const registrations = byTarget.get(route.target) ?? [];
        registrations.push({file:entry.file, line:route.line, path:route.path, controller:route.controller});
        byTarget.set(route.target,registrations);
      }
    }
    const entries = r.entries.map(({ file, pageCandidate, calls, consumers, routes, implementation, component }) => ({
      file, pageCandidate, implementation, component, registration: byTarget.get(file)?.[0],
      calls: (lookup.get(implementation?.file)?.calls ?? calls).filter(c => !component || c.owner === component).slice(0, 10),
      features: pageCandidate ? lookup.get(implementation?.file ?? file).features.filter(f => !component || f.owner === component).slice(0, 4) : undefined,
      consumers: consumers.slice(0, 20), routes: routes.slice(0, 10),
    }));
    const pages = entries.filter(e => e.pageCandidate);
    const completed = new Set(options.completed ?? []);
    const kept = [], pending = [];
    for (const page of pages) {
      const registrations = byTarget.get(page.file) ?? [];
      const seeds = [page.file, ...registrations.flatMap(r => [r.file, r.controller].filter(Boolean))];
      const inputs = [...reachable(seeds, dependencies)].sort().map(f=>[f,versions.get(f)]);
      page.revision = sha(JSON.stringify(["page/2",page.file,registrations,inputs]),64);
      if (completed.has(page.revision)) kept.push(page);
      else pending.push(page);
    }
    const ordered = options.advance ? pending : pages;
    const shown = new Set(options.shown ?? []);
    const identify = hit => ({...hit, key:sha(JSON.stringify([hit,versions.get(hit.file)]),64)});
    // Prefer unresolved entry points and shared dependencies over repeated style candidates.
    const rank = gap => /route|export/.test(gap.reason) ? 0 : gap.reason === "dynamic-class" ? 2 : 1;
    const gaps = r.gaps.map(identify).filter(g => !shown.has(g.key)).sort((a,b) =>
      rank(a)-rank(b) || (lookup.get(b.file)?.consumers.length ?? 0)-(lookup.get(a.file)?.consumers.length ?? 0));
    const report = result("目录为候选，尚未实景验证", { ...r.summary, gaps: r.gaps.length },
      [...ordered.slice(0, 8), ...gaps, ...ordered.slice(8), ...entries.filter(e => !e.pageCandidate)],
      r.gaps.length ? "partial" : "static");
    report.gapBatch = {remaining:gaps.length, items:gaps.slice(0,5)};
    // An overview still needs evidence for the pages being described after
    // the independent gap queue has been exhausted.
    if (!gaps.length && !options.gapsOnly) {
      const active = new Set(ordered.slice(0,8).map(p => p.implementation?.file ?? p.file));
      report.gapBatch.recap = r.gaps.filter(g => active.has(g.file)).slice(0,5);
    }
    report.shown = [];
    report.pageIndex = pending.map(e => e.file);
    report.progress = {
      completed:kept.map(e=>e.revision), total:pages.length,
      invalidated:completed.size-kept.length, advanced:!!options.advance,
    };
    if (options.knowledge) {
      // Rebuild local facts from the validated graph. No source excerpts,
      // labels or saved file names are used to decide what to read.
      const modules = [...r.modules].sort((a,b) => b.length - a.length);
      report.knowledge = pages.map(page => pageKnowledge(page, lookup, modules,
        byTarget.get(page.file) ?? [], completed.has(page.revision), options.allowed ?? (() => true)));
    }
    if (options.interactions) {
      report.includeOverview = options.includeOverview;
      const signals = r.entries.filter(e => e.role === "scope").flatMap(e =>
        e.interactions.map(hit => ({file:e.file, ...hit})));
      report.checklist = stateChecklist(signals);
      report.interactions = ["dialog", "context", "permission", "loading", "empty", "error", "disabled", "lazy", "dropdown", "tooltip", "toast"].map(kind => {
        const hits = signals.filter(h => h.kind === kind);
        const pending = hits.map(identify).filter(hit => !shown.has(hit.key));
        return {kind, count:hits.length, remaining:pending.length, samples:pending.slice(0,5)};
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
  if (tool === "design") {
    const {designSystem,formatDesign}=await import("./design.mjs");
    const report=await designSystem(root,options);
    const row=result(formatDesign(report,options.designFilter),report.counts,
      [...report.issues,...report.independent,...report.tokens,...report.styles]);
    row.design={policy:report.spec.status,categories:report.categories.map(({id,tokens,styles})=>({id,tokens,styles}))};
    return row;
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
