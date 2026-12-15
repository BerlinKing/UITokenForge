// Embed data as escaped JSON. Source text never becomes active markup.
function render(r) {
  const get = (id) => document.getElementById(id);
  const make = (tag, value, cls) => {
    const el = document.createElement(tag);
    if (value != null) el.textContent = value;
    if (cls) el.className = cls;
    return el;
  };
  const labels = { follows: "预计跟随", override: "有覆盖线索", independent: "独立来源", unknown: "待核实" };
  const loc = (x) => x.file + ":" + x.line;
  const evidence = (x) =>
    [
      loc(x),
      x.selector,
      x.mode,
      x.state,
      x.property,
      x.value,
      x.variant,
      x.condition ? "条件行 " + x.condition : "",
      x.important ? "!important" : "",
    ]
      .filter(Boolean)
      .join("  ·  ");
  get("heading").textContent = r.name + " 样式所有权";
  get("stamp").textContent = r.scope + "  /  " + r.version + "  ·  " + r.summary.files + " 个文件";
  get("source").textContent = r.selected
    ? loc(r.selected) + (r.status === "declared" ? "  ·  契约声明" : "  ·  候选来源")
    : "未确定来源，请用 --owner 指定候选";
  for (const [k, v] of Object.entries(r.summary.radius)) {
    const b = make("button");
    b.append(make("span", labels[k]), make("b", v));
    b.onclick = () => {
      get("q").value = "";
      switchTab("sites");
      get("filter").value = k;
      refresh();
    };
    get("cards").append(b);
  }
  const tabs = {
    sites: ["调用点", r.sites],
    findings: ["规则线索", r.findings],
    decisions: ["迁移建议", r.decisions ?? []],
    standards: ["标准声明", r.standards],
    components: ["项目组件", r.components],
    native: ["原生候选", r.native],
    gaps: ["调查缺口", r.gaps],
  };
  if (r.measurements) tabs.measured = ["隔离实测", r.measurements];
  tabs.batches = ["治理顺序", r.batches];
  const index = new Map([...r.sites, ...r.native].map((s) => [s.id, s]));
  let current = "sites",
    limit = 50,
    filtered = [];
  function switchTab(k) {
    current = k;
    for (const btn of get("tabs").children) btn.className = btn.dataset.key === k ? "active" : "";
    const choices =
      k === "sites"
        ? labels
        : k === "findings"
          ? r.actions
          : k === "decisions"
            ? Object.fromEntries((r.decisions ?? []).map((x) => [x.kind, x.label]))
            : {};
    get("filter").replaceChildren(new Option("全部", ""));
    for (const [id, v] of Object.entries(choices))
      get("filter").add(new Option(k === "sites" || k === "decisions" ? v : id + " " + v, id));
    get("filter").hidden = !Object.keys(choices).length;
    refresh();
  }
  for (const [k, [name, items]] of Object.entries(tabs)) {
    const b = make("button", name + " " + items.length);
    b.dataset.key = k;
    b.onclick = () => {
      get("q").value = "";
      switchTab(k);
    };
    get("tabs").append(b);
  }
  function refresh() {
    const q = get("q").value.trim().toLowerCase(),
      f = get("filter").value;
    filtered = tabs[current][1].filter(
      (x) =>
        (!f || x.prediction === f || x.kind === f || x.rules?.includes(f)) &&
        (!q || JSON.stringify(x).toLowerCase().includes(q)),
    );
    get("count").textContent = filtered.length + " 条结果";
    limit = 50;
    draw();
  }
  function draw() {
    const list = get("rows");
    list.replaceChildren();
    for (const x of filtered.slice(0, limit)) {
      const row = make("details"),
        head = make("summary");
      const badge =
        x.label ??
        x.stage ??
        (x.prediction
          ? labels[x.prediction]
          : (x.rules?.join(" · ") ?? x.name ?? x.reason ?? x.axis ?? x.tag ?? "基础"));
      const title = x.file ? loc(x) : x.stage ? x.items.length + " 项" : "范围内未定位";
      const desc =
        x.kind && x.site && !x.theme
          ? [x.property, x.value, x.reason].filter(Boolean).join(" / ")
          : x.label
            ? [x.theme, x.state, x.before + " → " + x.after].join(" / ")
            : x.prediction
              ? [x.owner, x.props.variant, x.props.size, x.bindings.length + " 条属性线索"]
                  .filter(Boolean)
                  .join(" / ")
              : x.calls != null
                ? x.calls + " 处调用"
                : (x.property ?? x.tag ?? x.branch ?? x.target ?? "");
      head.append(
        make("span", badge, "badge " + (x.prediction ?? "")),
        make("span", title),
        make("small", desc),
      );
      row.append(head);
      row.ontoggle = () => {
        if (!row.open || row.children.length > 1) return;
        const body = make("section");
        function block(label, lines) {
          if (!lines?.length) return;
          body.append(make("h3", label), make("pre", lines.join("\n")));
        }
        if (x.measurements)
          block(
            "隔离实测 · 不代表完整页面",
            x.measurements.map((m) =>
              [m.label, m.theme, m.state, m.property, m.before + " → " + m.after].join("  ·  "),
            ),
          );
        if (x.prediction && !x.label) {
          block("调用链与页面候选", [x.target ?? "未解析", ...(x.via ?? []), ...x.chain, ...x.pages]);
          block("标准圆角", x.standardRadius.map(evidence));
          block("同尺寸的其他分支 · 需核实启用条件", x.branchRadius.map(evidence));
          block("外部声明 · 待核实生效条件", x.bindings.map(evidence));
          block("未解析条件", x.dynamic);
        }
        if (x.rules) {
          block(
            "建议",
            x.rules.map((k) => r.actions[k]),
          );
          block(
            "受影响调用点",
            x.sites.map((id) => (index.has(id) ? loc(index.get(id)) : id)),
          );
        }
        block("静态证据", [JSON.stringify(x, null, 2)]);
        row.append(body);
      };
      list.append(row);
    }
    get("more").hidden = filtered.length <= limit;
  }
  get("q").oninput = refresh;
  get("filter").onchange = refresh;
  get("more").onclick = () => {
    limit += 50;
    draw();
  };
  get("note").textContent = r.exclusions.join("。");
  if (r.measurements)
    get("context").textContent =
      "隔离实测 · " + r.measurements.length + " 组前后对照。仅验证重建的调用条件，未覆盖完整业务页面。";
  switchTab("sites");
}
export function componentHtml(report) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Govern UI · 组件调查</title>
<style>
*{box-sizing:border-box}body{background:#f6f7fa;color:#1c2635;font:14px/1.6 system-ui;margin:0}main{max-width:1160px;padding:40px 24px;margin:auto}
header,#tools,#tabs{display:flex;align-items:center;gap:10px;flex-wrap:wrap}header{justify-content:space-between;color:#545f79}strong{letter-spacing:2px;color:#5144bc}
h1{font-size:32px;letter-spacing:-1px;margin:30px 0 5px}p,small,#count{color:#58657b;overflow-wrap:anywhere}#cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:26px 0}
button,input,select{background:white;border:1px solid #dbe1ea;font:inherit;padding:9px 14px;border-radius:9px;color:inherit;max-width:100%}
button,summary{cursor:pointer}button:hover,details[open]{border-color:#8278de}#cards button{text-align:left;padding:16px 20px;color:#52617c}b{display:block;font-size:30px;color:#1c2635}
#tabs button{border:0;background:transparent}#tabs .active{background:#212c41;color:white}#tools{margin:18px 0}input{flex:1;min-width:185px}
details{background:white;border:1px solid #e4e8ef;margin-bottom:6px;border-radius:10px}summary{display:grid;align-items:center;padding:15px;grid-template-columns:155px 1fr 25%;gap:14px;overflow-wrap:anywhere}summary:hover{background:#f2f3ff}
.badge{color:#5448b6;font-weight:600}.follows{color:#00765a}.override{color:#a55513}.unknown{color:#667084}small{text-align:right}section{padding:4px 18px 14px}h3{font-size:14px}pre{background:#f6f7fa;padding:14px;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:7px}
@media(max-width:720px){#cards{grid-template-columns:1fr 1fr}summary{grid-template-columns:1fr;gap:4px}small{text-align:left}main{padding:20px 12px}h1{font-size:26px}}
</style>
<main><header><strong>GOVERN UI　/　04</strong><span id="stamp"></span></header>
<h1 id="heading"></h1><p id="source"></p>
<div id="cards"></div><p>圆角影响预判按源码调用点计数，包含独立来源。条件覆盖可能只影响部分状态。实景实例未计数。</p>
<p id="context"></p><nav id="tabs"></nav><div id="tools"><input id="q" type="search" placeholder="筛选页面、文件、部位、状态或属性" aria-label="搜索"><select id="filter" aria-label="分类"></select><span id="count"></span></div>
<div id="rows"></div><button id="more">继续显示</button><p id="note"></p></main>
<script>(${render.toString()})(${JSON.stringify(report).replaceAll("<", "\\u003c")})</script></html>`;
}
