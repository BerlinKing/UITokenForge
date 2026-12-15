import { visualStore } from "./visual.mjs";
import path from "node:path";
import { readSource } from "./product-map.mjs";
import { digest } from "./coverage.mjs";

const escape = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

// Local, script-free evidence. Only include rendered control crops, never file
// contents, event handlers, raw page text or the actual accessible names.
export async function componentComparison(journal) {
  const folder = path.dirname(journal);
  const record = JSON.parse(await readSource(folder, path.basename(journal)));
  const { manifest, comparison, post } = record;
  if (
    path.basename(journal) !== digest(manifest) + ".json" ||
    !comparison?.length ||
    comparison.length !== manifest.baseline.length ||
    post?.length !== comparison.length
  )
    throw Error("Incomplete comparison");
  const { p, baseline } = manifest;
  const store = visualStore(path.join(folder, "component"));
  const image = async (hash) =>
    '<img alt="控件截图" src="data:image/png;base64,' + (await store.load(hash)).toString("base64") + '">';
  const rows = [];
  for (const [i, b] of baseline.entries()) {
    const a = post[i],
      c = comparison[i];
    if (b.id !== a.id || b.id !== c.id || b.image !== c.before || a.image !== c.after)
      throw Error("Mismatched evidence");
    const index = p.spec.targets.indexOf(b.control);
    const name =
      index < 0
        ? "保留控件 " + (p.spec.retain.indexOf(b.control) + 1)
        : path.basename(b.control.split(":")[0]);
    const equal = (x, y) => (digest(x) === digest(y) ? "一致" : "变化");
    const label = [name, b.scene.theme, b.scene.width + "px", b.scene.state].map(escape).join(" · ");
    rows.push({
      label,
      markup: `<details><summary><span>${label}</span><b class="${c.passed ? "" : "fail"}">${c.passed ? "通过" : "差异"} · ${escape(c.pixels)} px</b></summary>
  <div class="pair"><figure>${await image(b.image)}<figcaption>迁移前</figcaption></figure>
  <figure>${await image(a.image)}<figcaption>迁移后</figcaption></figure>
  ${c.difference ? "<figure>" + (await image(c.difference)) + "<figcaption>差异</figcaption></figure>" : ""}</div>
  <p>布局 ${equal(b.box, a.box)}　计算样式 ${equal(b.styles, a.styles)}　名称 ${equal(b.name, a.name)}　焦点 ${equal(b.focused, a.focused)}　点击计数 ${equal(b.clicks, a.clicks)}</p>
  <pre>${escape(JSON.stringify({ before: { box: b.box, styles: b.styles, focused: b.focused, clicks: b.clicks }, after: { box: a.box, styles: a.styles, focused: a.focused, clicks: a.clicks } }, null, 2))}</pre></details>`,
    });
  }
  const changes = p.files.flatMap((f) =>
    f.edits.map(
      (e) =>
        `<li>${escape(f.file)}:${f.before.slice(0, e.offset).split("\n").length} <code>− ${escape(e.from.trim())}</code></li>`,
    ),
  );
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';img-src data:">
<title>Govern UI · 迁移对照</title><style>
body{font:15px/1.6 system-ui;color:#202c40;background:#f5f7fa;margin:0}main{max-width:960px;margin:auto;padding:34px 18px}strong{color:#5546bb;letter-spacing:2px}h1{margin-bottom:0}p{color:#58667a;overflow-wrap:anywhere}details,section{background:white;border:1px solid #dce3eb;border-radius:12px;padding:15px 18px;margin:8px 0;overflow-wrap:anywhere}summary,.pair{display:flex;gap:12px;align-items:center;flex-wrap:wrap}summary{cursor:pointer;justify-content:space-between}b{color:#127255}.fail,code{color:#ab3926}figure{text-align:center;margin:14px 12px 0}img{max-width:100%;background:#eee}pre{white-space:pre-wrap;background:#f5f7fa;padding:12px}li{margin-bottom:8px}ul{padding-left:16px}
</style><main><strong>GOVERN UI　/　O4</strong><h1>组件迁移对照</h1>
<p>隔离渲染 · ${escape(p.owner)} · 批次状态 ${escape(record.status)}</p>
<section><b>${comparison.filter((c) => c.passed).length} / ${comparison.length} 组通过</b>　${p.spec.targets.length} 个目标 · ${p.spec.retain.length} 个保留控件 · ${p.spec.scenarios.length} 种环境与状态
<ul>${changes.join("")}</ul>仅记录隔离副本中的迁移前后结果。展开下方条目查看截图与测量值。</section>
${rows
  .sort((a, b) => a.label.localeCompare(b.label))
  .map((x) => x.markup)
  .join("")}</main></html>`;
}
