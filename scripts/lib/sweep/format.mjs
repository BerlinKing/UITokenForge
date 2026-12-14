function pad(str, len, align = "left") {
  const s = String(str);
  if (s.length >= len) return s;
  return align === "right" ? " ".repeat(len - s.length) + s : s + " ".repeat(len - s.length);
}

export function formatTerminalReport(report) {
  const lines = [];
  lines.push(`UITokenForge v2 Sweep — ${report.project} (scope: ${report.scope})`);
  lines.push(
    `Scanned ${report.stats.codeFilesScanned} code files, ${report.stats.cssFilesScanned} CSS files | ` +
    `Tailwind keys: ${report.stats.tailwindColorKeysLoaded} (${report.stats.tailwindConfigFiles.length} config files) | ` +
    `CSS vars: ${report.stats.cssVariablesDefined}`
  );
  lines.push("");
  lines.push(
    `Totals: Total=${report.totals.total}  P0=${report.totals.p0}  T0=${report.totals.t0}  ` +
    `T1=${report.totals.t1}  T2=${report.totals.t2}  (Suppressed by registry: ${report.totals.suppressed})`
  );
  lines.push("");

  // Module Scoreboard
  const nameWidth = Math.max(16, ...report.modules.map((m) => m.module.length)) + 2;
  lines.push("Module Scoreboard:");
  lines.push(
    `  ${pad("Module", nameWidth)} ${pad("P0", 5, "right")} ${pad("T0", 5, "right")} ${pad("T1", 5, "right")} ${pad("T2", 5, "right")} ${pad("Total", 7, "right")}`
  );
  lines.push(`  ${"-".repeat(nameWidth + 32)}`);
  for (const m of report.modules) {
    const badge = m.total === 0 ? " [CLEAN]" : "";
    lines.push(
      `  ${pad(m.module, nameWidth)} ${pad(m.p0, 5, "right")} ${pad(m.t0, 5, "right")} ${pad(m.t1, 5, "right")} ${pad(m.t2, 5, "right")} ${pad(m.total, 7, "right")}${badge}`
    );
  }

  // Top Clusters by Tier
  for (const tier of ["P0", "T0", "T1", "T2"]) {
    const group = report.clusters.filter((c) => c.tier === tier);
    if (group.length === 0) continue;
    lines.push("");
    lines.push(`${tier} Clusters (${group.length} patterns, ${group.reduce((s, c) => s + c.count, 0)} occurrences):`);
    for (const c of group.slice(0, 12)) {
      const fix = c.autofixable ? " [autofix]" : "";
      lines.push(`  - [${c.count}x] ${c.clusterKey}${fix}`);
      if (c.suggestion) lines.push(`      -> ${c.suggestion}`);
    }
    if (group.length > 12) {
      lines.push(`  ... and ${group.length - 12} more ${tier} clusters`);
    }
  }

  return lines.join("\n");
}

export function formatMarkdownReport(report) {
  const lines = [];
  lines.push(`# UITokenForge v2 Sweep Report — ${report.project}`);
  lines.push("");
  lines.push(`- **Scope**: \`${report.scope}\``);
  lines.push(`- **Generated**: ${report.generatedAt}`);
  lines.push(`- **Files**: ${report.stats.codeFilesScanned} code, ${report.stats.cssFilesScanned} CSS`);
  lines.push(`- **Totals**: **${report.totals.total}** (\`P0: ${report.totals.p0}\` · \`T0: ${report.totals.t0}\` · \`T1: ${report.totals.t1}\` · \`T2: ${report.totals.t2}\` · \`Suppressed: ${report.totals.suppressed}\`)`);
  lines.push("");
  lines.push("## Module Scoreboard");
  lines.push("");
  lines.push("| Module | P0 | T0 | T1 | T2 | Total |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const m of report.modules) {
    lines.push(`| ${m.module} | ${m.p0} | ${m.t0} | ${m.t1} | ${m.t2} | **${m.total}** |`);
  }

  const tierTitles = {
    P0: "P0 — Broken Styles (Must Fix)",
    T0: "T0 — Zero-Ambiguity Deterministic Items",
    T1: "T1 — Repeatable Batch Patterns",
    T2: "T2 — Semantic Decisions Required",
  };

  for (const tier of ["P0", "T0", "T1", "T2"]) {
    const group = report.clusters.filter((c) => c.tier === tier);
    lines.push("");
    lines.push(`## ${tierTitles[tier]}`);
    lines.push("");
    if (group.length === 0) {
      lines.push("_None._");
      continue;
    }
    for (const c of group) {
      lines.push(`### \`${c.clusterKey}\` (${c.count}x)${c.autofixable ? " · `autofix`" : ""}`);
      if (c.reason) lines.push(`- **Reason**: ${c.reason}`);
      if (c.suggestion) lines.push(`- **Suggested Action**: ${c.suggestion}`);
      lines.push(`- **Modules**: ${c.modules.join(", ")}`);
      lines.push("- **Samples**:");
      for (const s of c.samples) {
        lines.push(`  - \`${s.file}:${s.line}\` — \`${s.evidence}\``);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatHtmlDashboard(report) {
  const moduleRows = report.modules
    .map(
      (m) => `<tr>
        <td>${escapeHtml(m.module)}</td>
        <td class="num p0">${m.p0}</td>
        <td class="num t0">${m.t0}</td>
        <td class="num t1">${m.t1}</td>
        <td class="num t2">${m.t2}</td>
        <td class="num"><strong>${m.total}</strong></td>
      </tr>`
    )
    .join("\n");

  const clusterCards = report.clusters
    .map(
      (c) => `<div class="card tier-${c.tier.toLowerCase()}" data-tier="${c.tier}">
        <div class="card-head">
          <span class="badge ${c.tier.toLowerCase()}">${c.tier}</span>
          <code>${escapeHtml(c.clusterKey)}</code>
          <span class="count">${c.count}x</span>
          ${c.autofixable ? '<span class="badge fix">autofix</span>' : ""}
        </div>
        ${c.reason ? `<p class="reason">${escapeHtml(c.reason)}</p>` : ""}
        ${c.suggestion ? `<p class="suggestion">${escapeHtml(c.suggestion)}</p>` : ""}
        <ul class="samples">
          ${c.samples.map((s) => `<li><code>${escapeHtml(s.file)}:${s.line}</code> — <code>${escapeHtml(s.evidence)}</code></li>`).join("")}
        </ul>
      </div>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>UITokenForge v2 Sweep — ${escapeHtml(report.project)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 24px; background: #fafafa; color: #111; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  h1 { margin: 0 0 8px; font-size: 22px; }
  .meta { color: #666; font-size: 13px; margin-bottom: 20px; }
  .kpi { display: grid; grid-template-columns: repeat(5, 1fr); gap: 12px; margin-bottom: 24px; }
  .kpi-box { background: #fff; border: 1px solid #e5e5e5; border-radius: 8px; padding: 14px; }
  .kpi-label { font-size: 12px; color: #666; }
  .kpi-val { font-size: 26px; font-weight: 700; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e5e5e5; margin-bottom: 24px; }
  th, td { padding: 10px 12px; border-bottom: 1px solid #eee; text-align: left; font-size: 13px; }
  th { background: #f5f5f5; font-weight: 600; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .filters { display: flex; gap: 8px; margin-bottom: 14px; }
  button { padding: 6px 12px; border: 1px solid #ddd; background: #fff; border-radius: 6px; cursor: pointer; font-size: 13px; }
  button.active { background: #111; color: #fff; border-color: #111; }
  .card { background: #fff; border: 1px solid #e5e5e5; border-left: 4px solid #111; border-radius: 8px; padding: 14px; margin-bottom: 10px; }
  .card.tier-p0 { border-left-color: #e11d48; }
  .card.tier-t0 { border-left-color: #2563eb; }
  .card.tier-t1 { border-left-color: #d97706; }
  .card.tier-t2 { border-left-color: #7c3aed; }
  .card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .badge { font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 4px; color: #fff; }
  .badge.p0 { background: #e11d48; }
  .badge.t0 { background: #2563eb; }
  .badge.t1 { background: #d97706; }
  .badge.t2 { background: #7c3aed; }
  .badge.fix { background: #059669; }
  .count { margin-left: auto; font-weight: 700; font-size: 13px; }
  .reason, .suggestion { margin: 6px 0 0; font-size: 13px; color: #444; }
  .samples { margin: 8px 0 0; padding-left: 18px; font-size: 12px; color: #555; }
  code { background: #f3f4f6; padding: 1px 4px; border-radius: 3px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>UITokenForge v2 Sweep — ${escapeHtml(report.project)}</h1>
  <div class="meta">Scope: <code>${escapeHtml(report.scope)}</code> · Generated: ${escapeHtml(report.generatedAt)} · Code files: ${report.stats.codeFilesScanned} · CSS files: ${report.stats.cssFilesScanned}</div>
  <div class="kpi">
    <div class="kpi-box"><div class="kpi-label">Total</div><div class="kpi-val">${report.totals.total}</div></div>
    <div class="kpi-box"><div class="kpi-label">P0 Broken</div><div class="kpi-val">${report.totals.p0}</div></div>
    <div class="kpi-box"><div class="kpi-label">T0 Deterministic</div><div class="kpi-val">${report.totals.t0}</div></div>
    <div class="kpi-box"><div class="kpi-label">T1 Batch Pattern</div><div class="kpi-val">${report.totals.t1}</div></div>
    <div class="kpi-box"><div class="kpi-label">T2 Decisions</div><div class="kpi-val">${report.totals.t2}</div></div>
  </div>
  <table>
    <thead><tr><th>Module</th><th class="num">P0</th><th class="num">T0</th><th class="num">T1</th><th class="num">T2</th><th class="num">Total</th></tr></thead>
    <tbody>${moduleRows}</tbody>
  </table>
  <div class="filters">
    <button class="active" onclick="filterTier('ALL', this)">All (${report.clusters.length})</button>
    <button onclick="filterTier('P0', this)">P0</button>
    <button onclick="filterTier('T0', this)">T0</button>
    <button onclick="filterTier('T1', this)">T1</button>
    <button onclick="filterTier('T2', this)">T2</button>
  </div>
  <div id="clusters">${clusterCards || "<p>Clean! 0 findings.</p>"}</div>
</div>
<script>
function filterTier(tier, btn) {
  document.querySelectorAll('.filters button').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  document.querySelectorAll('.card').forEach(el => {
    el.style.display = (tier === 'ALL' || el.dataset.tier === tier) ? '' : 'none';
  });
}
</script>
</body>
</html>`;
}
