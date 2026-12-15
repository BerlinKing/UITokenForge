// Reviewed decisions apply only to this code snapshot. Reject stale evidence.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { compareAxis, reviewConsumers } from "../lib/component-review.mjs";
import { imageHash } from "../lib/visual.mjs";
const out = process.argv[2];
const read = (f) => JSON.parse(readFileSync(path.join(out, f), "utf8"));
const report = read("Button.json"),
  render = read("matrix.json");
const { matrix, images, variants, sizes } = render;
assert.equal(report.version, "2efb21e3ba743e4386bcd1e9838903c3");
assert.equal(report.version, render.version);
assert.equal(matrix.length, 732);
for (const row of matrix)
  if (row.scale === 16) assert.equal(imageHash(Buffer.from(images[row.image], "base64")), row.image);
const { sites, overrides, selectors } = reviewConsumers(report);
const pairs = [
  ["variant", "primary", "canvasPrimary"],
  ["variant", "ghost", "canvasGhost"],
  ["size", "xs", "iconMini"],
  ["size", "canvasUtility", "canvasDialogCompact"],
  ["size", "canvasUtilityIcon", "canvasListIcon"],
].map((args) => compareAxis(matrix, ...args, "both"));
for (const p of pairs) {
  assert.equal(p.missing.length, 0);
  assert.equal(p.compared, p.group === "variant" ? 24 : 8);
}
assert.equal(pairs[1].differences.length, 2);
assert.ok(pairs.filter((p) => p !== pairs[1]).every((p) => !p.differences.length));
const groups = {
  focus: "仅全局焦点",
  css: "仅局部 CSS",
  dynamic: "直接声明 · 含动态项",
  local: "直接声明 · 静态",
};
const dashboard = {
  "DashboardHeroSkillsRow.tsx:179": [
    "补充",
    "把卡片联动的弱化效果留在父容器。复查键盘聚焦时 60% 透明度是否仍可辨识。",
  ],
  "DashboardHeroSkillsRow.tsx:1659": [
    "补充",
    "让翻页控件容器统一管理悬停与键盘显隐，保留不可用时的隐藏逻辑。",
  ],
  "DashboardHeroSkillsRow.tsx:1673": ["补充", "与前一处组成翻页控件，统一显隐，验证键盘可达性。"],
  "DashboardMastermindShowcase.tsx:299": [
    "补充",
    "保留 pill 的 32px 高度。选择态 8px 圆角交给共享形状参数，普通态维持全圆角。",
  ],
  "DashboardRecentTeamCards.tsx:107": [
    "待决",
    "已添加与禁用分开表达。保持禁止重复点击及已选标记，确认选中时的表面与文案。",
  ],
  "DashboardTeamSkillConfigModal.tsx:440": [
    "补充",
    "删除态已走 iconCarousel。添加态改用共享 24px 圆形图标规格，保留位置与条件显隐。",
  ],
  "DashboardTeamSkillConfigModal.tsx:1126": [
    "待决",
    "条件式 22px 超出规范尺寸。建议 24px 控件，核对内图标、命中区及标题空间。",
  ],
  "DashboardTeamSkillConfigModal.tsx:1220": [
    "补充",
    "图片上移除按钮需要有底色的 28px 图标操作。对照 overlayClose 的对比度再选择。",
  ],
  "DashboardTeamSkillConfigModal.tsx:1282": [
    "待决",
    "取消是文字操作。先比对 32px、14px 的 ghost 与当前无内边距外观，保留对齐。",
  ],
};
function proposal(s) {
  const loc = path.basename(s.file) + ":" + s.line;
  if (dashboard[loc]) return dashboard[loc];
  if (s.group === "focus")
    return ["保留", "归入应用焦点策略，按规范 §4.6 集中验证。不要逐处删除，也不能取消 DOM 焦点。"];
  if (["AllProjectsPage.tsx:474", "AllSkillsPage.tsx:125"].includes(loc))
    return ["退出", "O4 已在副本验证仅删除 rounded-full。保留 h-8、w-8、事件和名称，真实页面仍需复验。"];
  if (loc === "ArtistCreditNotice.tsx:114")
    return ["补充", "O3 已验证 CSS 保留 8px 圆角。先确认自适应高度、多行与 13px 文本，再收归组件。"];
  if (s.group === "css")
    return ["待决", "先核验祖先选择器与层叠胜者，再决定归组件或移至容器。不能根据静态匹配删整条规则。"];
  if (s.file.endsWith("/Dialog.tsx"))
    return ["补充", "以 DialogHeader 的关闭操作为单位迁移，区分移动端 36px 与桌面 28/32px，核对透传。"];
  if (s.group === "dynamic")
    return ["待决", "核查 " + s.dynamic.join("、") + " 对各状态的影响。先补齐触发条件，再映射公开规格。"];
  const removal = s.decisions.filter((d) => d.kind === "remove");
  if (removal.length)
    return [
      "待决",
      "同名类候选 " +
        removal.map((d) => d.value).join("、") +
        "。需确认完整组合及状态，不能随其他样式一起删除。",
    ];
  const mapped = s.decisions.filter((d) => d.kind === "map");
  if (mapped.length)
    return [
      "待决",
      "候选 " +
        mapped.map((d) => d.axis + "=" + d.variant).join("、") +
        " 只匹配单项，需验证该规格的其他属性。",
    ];
  if (s.decisions.some((d) => d.kind === "extend"))
    return ["补充", "同类属性多次补写，按用途核查能否共用一个公开能力。保留业务布局。"];
  return ["待决", "对照声明与计算结果，保留外部布局。尚无充分证据支持替换。"];
}
const rows = overrides.map((s) => ({ ...s, proposal: proposal(s) }));
const variantsPlan = {
  primary: ["保留", "品牌主操作，统一使用共享表面。"],
  canvasPrimary: ["合并", "并入 primary。基础来源相同，24/24 组一致。先保留兼容别名。"],
  secondary: ["保留", "默认采用共享 Secondary。历史描边外观待确认，唯一直传 false 在示例中。"],
  ghost: ["保留", "保留透明底和弱交互语义。建议采用共享 Secondary 悬停与按下色。"],
  canvasGhost: ["合并", "先处理 8 处 atomic，再验收 15 处未开启调用。后者按下色有差异。"],
  filter: ["保留", "保留 aria-pressed 选中语义，复核焦点策略。"],
  destructive: ["保留", "危险主操作应独立，确认禁用态。"],
  destructiveSecondary: ["保留", "保留次级危险操作。"],
  destructiveSoft: ["保留", "技能删除动态分支可达，不能按静态计数退出。"],
  contrast: ["保留", "反差操作与品牌主操作分开。"],
  accentOutline: ["保留", "保留强调描边，复验支付与选择态。"],
  accentGhost: ["待决", "无直接字面量。与 ghost 比对强调色语义后再决定。"],
  mediaAction: ["待决", "组件测试覆盖媒体表面，先查外部调用。"],
  carousel: ["待决", "组件测试保留透明浮层样式，复验媒体场景。"],
  overlayClose: ["保留", "叠加层关闭操作需要稳定对比度。"],
  quietIcon: ["保留", "低强调图标操作，限制业务改色。"],
  canvasSurface: ["退出", "无直接字面量。先排查外部消费者，再决定是否改为通用表面。"],
  canvasGlass: ["退出", "无直接字面量。先确认玻璃背景需求和公共导出。"],
  canvasBare: ["待决", "逐处区分无样式触发器和标准按钮。避免用它开放任意视觉覆盖。"],
};
function sizePlan(k) {
  if (k === "xs") return ["合并", "与 iconMini 同为 28px 圆形，迁移前确认只含图标。"];
  if (k === "canvasDialogCompact") return ["合并", "与 canvasUtility 共享 32px 高、12px 字的紧凑规格。"];
  if (k === "canvasListIcon") return ["合并", "与 canvasUtilityIcon 共用实现。"];
  if (["canvasAtomicIcon", "canvasTopbarIcon", "canvasAtomicChevron", "canvasTopbar"].includes(k))
    return ["待决", "当前为固定尺寸。先确认工具栏是否必须独立于根字号。"];
  if (["iconCompact", "iconOverlay", "iconCarousel"].includes(k))
    return ["保留", "明确图标框与圆形表面的区别，不按宽高直接合并。"];
  if (k === "canvasBare") return ["待决", "无盒模型触发器应单独审查。"];
  if (k === "canvasTextLink") return ["待决", "判断是导航链接还是文字动作。"];
  if (!sites.some((s) => s.props.size === k))
    return ["退出", "零直接字面量，保留公共 API 与动态分支核查，暂不删除。"];
  return [
    "保留",
    k.startsWith("canvas")
      ? "保留当前密度，后续用职责命名，去掉页面前缀。"
      : "保留当前规格。按尺寸、字阶与形状定义，统一缩放策略。",
  ];
}
assert.deepEqual(Object.keys(variantsPlan).sort(), [...variants].sort());
assert.equal(rows.length, 198);
assert.equal(selectors.length, 120);
assert.equal(rows.filter((s) => dashboard[path.basename(s.file) + ":" + s.line]).length, 9);
const plan = {
  version: report.version,
  commit: "74b10da0c",
  groups,
  pairs,
  variantsPlan,
  sizesPlan: Object.fromEntries(sizes.map((k) => [k, sizePlan(k)])),
  rows,
  selectors,
};
const write = (name, data) => writeFileSync(path.join(out, name), data, { mode: 0o600 });
write("decisions.json", JSON.stringify(plan, null, 2));
const quote = (x) => '"' + String(x).replaceAll('"', '""') + '"';
const csv = [
  ["来源", "行", "所属组件", "变体", "尺寸", "atomic", "分类", "建议", "依据", "声明与条件", "页面候选"],
  ...rows.map((s) => [
    s.file,
    s.line,
    s.owner ?? "",
    s.props.variant ?? "primary",
    s.props.size ?? "md",
    s.props.atomic ?? "未传",
    groups[s.group],
    ...s.proposal,
    s.bindings
      .map((b) =>
        [
          b.file + ":" + b.line,
          b.selector,
          b.property,
          b.value,
          b.state,
          b.condition ? "条件行 " + b.condition : "",
        ]
          .filter(Boolean)
          .join(" "),
      )
      .join(" | "),
    s.pages.join(" | "),
  ]),
];
write("consumers.csv", "\ufeff" + csv.map((row) => row.map(quote).join(",")).join("\r\n"));

function show({ plan, matrix, images, sites }) {
  const get = (id) => document.getElementById(id);
  const esc = (x) =>
    String(x)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  const states = {
    default: "默认",
    hover: "悬停",
    active: "按下",
    "focus-visible": "键盘焦点",
    disabled: "禁用",
    loading: "加载",
  };
  const controls = (id, items) => {
    get(id).replaceChildren(...Object.entries(items).map(([v, n]) => new Option(n, v)));
  };
  controls("state", states);
  get("state").value = "active";
  controls("group", { "": "全部来源", ...plan.groups });
  controls("kind", { "": "全部建议", 保留: "保留", 退出: "退出", 补充: "补充", 待决: "待决" });
  const badge = (t) => '<em data-tag="' + esc(t) + '">' + esc(t) + "</em>";
  const picture = (x) =>
    '<img width="192" height="66" alt="' +
    esc(x.key) +
    " " +
    states[x.state] +
    '" src="data:image/png;base64,' +
    images[x.image] +
    '">';
  const theme = () => get("theme").value;
  const pick = (group, key, atomic, state = "default", scale = 16) =>
    matrix.find(
      (r) =>
        r.group === group &&
        r.key === key &&
        r.props.atomic === atomic &&
        r.theme === theme() &&
        r.state === state &&
        r.scale === scale,
    );
  const number = (axis, key) =>
    sites.filter((s) => (s.props[axis] ?? (axis === "size" ? "md" : "primary")) === key).length;
  const intro = (text) => '<p class="sub">' + text + "</p>";
  const table = (cols, html) =>
    '<div class="table"><table><thead><tr>' +
    cols.map((x) => "<th>" + x + "</th>").join("") +
    "</tr></thead><tbody>" +
    html +
    "</tbody></table></div>";
  const tr = (cols) => "<tr>" + cols.map((x) => "<td>" + x + "</td>").join("") + "</tr>";
  function renderMatrix() {
    const state = get("state").value;
    document.body.dataset.theme = theme();
    const demo = ["ghost", "canvasGhost"].flatMap((k) =>
      [undefined, true].map((mode) => {
        const x = pick("variant", k, mode, state);
        return (
          "<article><b>" +
          k +
          "</b> · " +
          (mode ? "atomic" : "未传") +
          picture(x) +
          "<small>" +
          x.styles.backgroundColor +
          "</small></article>"
        );
      }),
    );
    get("demo").innerHTML = demo.join("");
    get("vtable").innerHTML = table(
      ["变体 / 静态调用", "未传 atomic", "atomic 为 true", "提案与依据"],
      Object.entries(plan.variantsPlan)
        .map(([key, [kind, reason]]) => {
          const x = pick("variant", key, undefined, state),
            y = pick("variant", key, true, state);
          return tr([
            "<b>" + key + "</b><br>" + number("variant", key) + " 处",
            picture(x) + intro(x.styles.backgroundColor),
            picture(y) + intro(y.styles.backgroundColor),
            badge(kind) + intro(reason),
          ]);
        })
        .join(""),
    );
    const old = pick("variant", "secondary", false, state);
    get("old").innerHTML =
      "<b>secondary · atomic={false}</b>" +
      picture(old) +
      intro(
        old.styles.backgroundColor +
          " · 唯一显式传 false 的调用在组件契约示例。保留兼容到示例与历史场景完成复核。",
      );
    get("stable").innerHTML = table(
      ["尺寸 / 静态调用", "16px 根字号 · 未传", "高度 · 未传", "高度 · atomic", "半径 / 字号", "提案与依据"],
      Object.entries(plan.sizesPlan)
        .map(([key, [kind, reason]]) => {
          const x = pick("size", key, undefined);
          const height = (mode) =>
            [16, 20].map((z) => pick("size", key, mode, "default", z).styles.height).join(" → ");
          return tr([
            "<b>" + key + "</b><br>" + number("size", key) + " 处",
            picture(x),
            height(undefined),
            height(true),
            x.styles.borderRadius + " / " + x.styles.fontSize,
            badge(kind) + intro(reason),
          ]);
        })
        .join(""),
    );
  }
  const loc = (s) => s.file + ":" + s.line;
  const list = (items) =>
    items
      .map(
        (s) =>
          "<details><summary>" +
          badge(s.proposal[0]) +
          "<span>" +
          esc(loc(s)) +
          "</span><small>" +
          plan.groups[s.group] +
          "</small></summary><section>" +
          esc(s.proposal[1]) +
          "<p>" +
          esc(
            [
              s.owner,
              s.props.variant ?? "primary",
              s.props.size ?? "md",
              "atomic " + (s.props.atomic ?? "未传"),
            ].join(" / "),
          ) +
          "</p><pre>" +
          s.bindings
            .map((b) =>
              esc(
                [loc(b), b.selector, b.property, b.value, b.state, b.condition ? "条件行 " + b.condition : ""]
                  .filter(Boolean)
                  .join(" · "),
              ),
            )
            .join("\n") +
          "</pre>" +
          intro(esc(s.pages.join(" · ") || "尚未定位页面")) +
          "</section></details>",
      )
      .join("");
  function renderRows() {
    const q = get("q").value.toLowerCase().trim();
    const items = plan.rows.filter(
      (s) =>
        (!get("group").value || s.group === get("group").value) &&
        (!get("kind").value || s.proposal[0] === get("kind").value) &&
        (!q ||
          [
            s.file,
            s.owner,
            s.props.variant,
            s.props.size,
            ...s.proposal,
            ...s.bindings.flatMap((b) => [b.selector, b.property, b.value, b.file, b.state]),
          ]
            .join(" ")
            .toLowerCase()
            .includes(q)),
    );
    get("count").textContent = items.length + " / " + plan.rows.length;
    get("results").innerHTML = list(items);
  }
  get("css").innerHTML = plan.selectors
    .map(
      (b) =>
        "<details><summary><span>" +
        esc(loc(b)) +
        "</span><b>" +
        esc(b.property) +
        "</b><small>" +
        b.sites.length +
        " 处</small></summary><section><pre>" +
        esc(
          b.selector +
            "\n" +
            b.value +
            "\n" +
            b.sites.map((id) => loc(sites.find((x) => x.id === id))).join("\n"),
        ) +
        "</pre></section></details>",
    )
    .join("");
  get("dashboard").innerHTML = list(
    plan.rows.filter((s) => s.file.includes("/components/dashboard/") && s.group !== "focus"),
  );
  const activate = (id) => {
    for (const tab of document.querySelectorAll("nav button"))
      tab.ariaPressed = String(tab.dataset.id === id);
    for (const pane of document.querySelectorAll("main>div")) pane.hidden = pane.id !== id;
    get("state").hidden = !["overview", "variants"].includes(id);
    get("theme").hidden = !["overview", "variants", "sizes"].includes(id);
  };
  for (const tab of document.querySelectorAll("nav button")) tab.onclick = () => activate(tab.dataset.id);
  for (const id of ["theme", "state"]) get(id).onchange = renderMatrix;
  for (const id of ["group", "kind", "q"]) get(id).oninput = renderRows;
  renderMatrix();
  renderRows();
  activate("overview");
}

const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';img-src data:;style-src 'unsafe-inline';script-src 'unsafe-inline';base-uri 'none'">
<title>Button 标准决策 · Govern UI</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f7fa;color:#1a2538;font:14px/1.65 system-ui}header,main,nav,footer{max-width:1216px;margin:auto;padding:0 24px}
header{padding-top:34px;padding-bottom:18px}strong{color:#5144ce;letter-spacing:2px;font-size:12px}h1{margin:16px 0 4px;font-size:36px;letter-spacing:-1px}h2{font-size:23px;margin:24px 0 10px}h3{font-size:16px;margin:18px 0 5px}p{margin:6px 0 12px}small,.sub,footer{color:#58667c;font-size:13px}nav,.filters{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
nav{padding-top:10px;padding-bottom:10px;position:sticky;top:0;background:#f6f7fa;z-index:1;border-bottom:1px solid #e0e4ed}button,input,select{border:1px solid #d8dfea;background:#fff;font:inherit;border-radius:9px;padding:7px 11px;color:inherit;max-width:100%}button{cursor:pointer;border:0;background:transparent}button[aria-pressed=true]{background:#1c2941;color:white}button:hover{box-shadow:0 0 0 1px #a4a1f4}input{flex:1;min-width:150px}
.spacer{flex:1}article,details,.table,.panel{background:white;border:1px solid #dfe4ed;border-radius:12px}article,.panel{padding:16px 20px}article{min-width:0}#demo{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}img{display:block;object-fit:contain;max-width:100%;height:auto;border-radius:7px;margin:6px auto}#demo img{width:100%}#demo article{text-align:center}body[data-theme=dark] #demo article{background:#20242f;color:white}body[data-theme=dark] #demo small{color:#c8d2e3}
.table{overflow:auto}table{border-collapse:collapse;width:100%;min-width:880px}th,td{text-align:left;padding:12px 15px;border-bottom:1px solid #edf0f6}th{color:#58667c;background:#f0f2f8;font-weight:500}td img{min-width:146px}td:last-child{width:32%}td .sub{margin-bottom:0}em{background:#eae9ff;color:#5042bf;border-radius:6px;padding:3px 8px;font-size:12px;font-style:normal;white-space:nowrap}
em[data-tag=待决]{background:#fff1dc;color:#88500b}em[data-tag=保留]{background:#dcf6eb;color:#086444}em[data-tag=退出]{color:#a14034;background:#fff0ed}
details{margin:6px 0}summary{display:flex;align-items:center;gap:12px;padding:13px 16px;cursor:pointer;overflow-wrap:anywhere}summary span{flex:1}section{padding:5px 16px 12px;overflow-wrap:anywhere}pre{white-space:pre-wrap;font:13px/1.65 ui-monospace,monospace;padding:12px;background:#f6f7fa}footer{padding-top:24px;padding-bottom:44px}code{background:#eef0f6;padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}.call{border-left:3px solid #5144e9;padding:8px 16px;margin:16px 0;background:#edecff}.filters{margin:16px 0}#old{display:flex;flex-wrap:wrap;align-items:center;gap:14px;margin:14px 0}#old img{margin:0}
@media(max-width:760px){nav{position:static}header,main,nav,footer{padding-left:13px;padding-right:13px}h1{font-size:28px}#demo{grid-template-columns:1fr 1fr}article,.panel{padding:12px}summary{flex-wrap:wrap}summary small{width:100%}.spacer{display:none}body{overflow-wrap:anywhere}}
</style>
<header><strong>GOVERN UI　/　O5.1　　·　　设计评审</strong><h1>Button 标准决策</h1>
<p class="sub">irise-web　74b10da0c　·　2026-12-15　／　345 处共享调用　·　19 个视觉变体　·　30 个尺寸　·　待确认</p></header>
<nav><button data-id="overview">决策摘要</button><button data-id="variants">变体 19</button><button data-id="sizes">尺寸 30</button><button data-id="consumer">调用 198</button><button data-id="rules">CSS 来源</button><button data-id="boundary">其他入口</button><div class="spacer"></div><select id="theme" aria-label="主题"><option value="light">浅色</option><option value="dark">深色</option></select><select id="state" aria-label="交互状态"></select></nav>
<main><div id="overview">
<h2>先统一定义，再退出 atomic 开关</h2>
<p>标准来源建议选 <code>packages/components/src/components/Button.tsx</code>。调用方通过公开的用途、尺寸和形状选择外观。业务只保留外部布局与事件。</p>
<div class="call"><b>按下态看得出差别。</b> 未传 atomic 时，ghost 和 canvasGhost 只有按下态不同。右上角可切换主题与状态，下面的图片来自真实组件。</div>
<div id="demo"></div>
<h2>需要确认的三项选择</h2>
<section class="panel">
<h3>01　默认尺寸随根字号缩放</h3><p>建议保留 rem 作为普通按钮的唯一尺寸来源。16px 根字号下，sm / md / lg 为 32 / 36 / 48px。20px 下变为 40 / 45 / 60px。现行 atomic 固定为 32 / 36 / 48px。若画布工具栏必须保持固定命中区，定义明确的工具栏密度，避免页面单独改高度。统一迁移会改变非默认字号下的表现，须单独验收。</p>
<h3>02　透明按钮采用共享 Secondary 交互色</h3><p>建议保留 ghost，退出 canvasGhost 名称。8 个已开启 atomic 的调用先迁移。其余 15 个 canvasGhost 和 27 个未传 atomic 的 ghost 需要核对悬停及按下色。另有 3 个 Dialog 透传点。历史 secondary 描边样式先保留兼容，确认实际使用后再退出。</p>
<h3>03　开放形状选择，关闭业务直接改圆角的入口</h3><p>建议把全圆与标准圆角从尺寸中拆成可选的 shape。默认沿用原尺寸。Team 选择态需要 32px 高、8px 圆角。全圆按钮保留 pill。组件测试 atomic-controls.test.tsx:260–274 当前要求调用方可用 rounded-full 改圆角，需先提供替代能力、迁移消费者，再更新测试与约束。</p></section>
<h2>能先做的无视觉变化合并</h2><p>primary 与 canvasPrimary 在两主题、两种 atomic 模式、六个状态中 24/24 组一致。尺寸候选为 xs → iconMini、canvasDialogCompact → canvasUtility、canvasListIcon → canvasUtilityIcon。三对各有 8 组计算样式一致，16px 根字号各有 4 对截图一致。先让别名复用同一实现，保留旧 API，跨场景确认后再退出。</p>
<h2>Dashboard 首批 · 9 个业务调用</h2><p>48 个调用点中 18 处有外部声明。另 9 处只命中全局焦点策略，单独验证。以下 9 处会影响实际迁移选择。</p><div id="dashboard"></div>
</div>
<div id="variants" hidden><h2>变体矩阵</h2><p>固定 md 和同一文案，比较表面与交互。图标类也用相同文案隔离变量，不代表业务搭配。计数含省略变体的 40 处默认 primary，另有 5 处动态变体。退出仅指候选，零直接调用仍需核对测试、动态分支与公共导出。</p><div id="old" class="panel"></div><div id="vtable"></div></div>
<div id="sizes" hidden><h2>尺寸与缩放</h2><p>固定 primary，图标槽使用相同的 16px 加号。高度列由 16px 根字号切换到 20px。半径及字号取未传 atomic 的 16px 样本。省略 size 的 85 处计入 md，另有 3 处动态尺寸。fullWidth 默认 md 高 40px，根字号 20px 下未传 atomic 为 50px，开启后为 40px。floating 是形状分支，应纳入 shape 迁移。</p><div id="stable"></div></div>
<div id="consumer" hidden><h2>198 处外部声明的处理建议</h2><p>126 处有调用方直接声明，其中 72 处带动态条件。另 23 处仅命中局部 CSS，49 处仅命中全局焦点规则。每个调用点只分配一个主建议，明细列出命中的每条属性。逐项建议基于规则与源码，尚未做全页面验收。</p>
<div class="filters"><input id="q" type="search" placeholder="文件、变体、属性、选择器或建议" aria-label="搜索"><select id="group" aria-label="声明来源"></select><select id="kind" aria-label="建议"></select><b id="count"></b></div><div id="results"></div></div>
<div id="rules" hidden><h2>跨文件 CSS 线索</h2><p>展开查看选择器、值和关联调用。状态条件、祖先与作用域会影响命中。全局焦点抑制见 Canvas index.css:2640–2651。隔离组件的 8 个变体仍有独立焦点阴影。按设计规范 §4.6 与键盘可达要求复核，先保证可感知的键盘定位，不能直接删除全部焦点反馈。</p><div id="css"></div></div>
<div id="boundary" hidden><h2>三个来源需要分别处理</h2>
<section class="panel"><h3>共享库 · 345 处</h3><p>Canvas 317，Official 3，Share 4，组件包 15，登录服务 6。包含 10 处契约示例和 3 处产品验收路径。atomic 开启 200 处，未传 141 处，动态 3 处，显式关闭 1 处。</p>
<h3>tooling · 128 处</h3><p>同名包位于独立工作区。primary 仍用反色和透明度，icon 为 6px 圆角。先确认该工作区的构建、发布和同步关系，再决定转发与退出路径，不能直接删副本。</p>
<h3>rrt-app · 18 处</h3><p>具有 Slot / asChild、link 和较小尺寸。18 个直接调用未发现启用 asChild，公共 API 仍在。先保留工具语义，另行评估适配层。</p></section>
<h2>未计入额外 JSX 调用的样式入口</h2><p>GitHubExportDialog.tsx:1779 与 MembershipPlanCards.tsx:353、364 直接调用 buttonVariants，后者也给 div 使用。ImportedFrameNode.tsx:196 和 ChatPanelSendButton.tsx:13 消费 primaryButtonSurfaceClass。发送按钮拦截时仍可点击解释原因，不能直接改为 disabled。</p>
<h2>包装与透传</h2><p>纯转发链未发现命中。Canvas ui/Dialog.tsx:58、127 及共享 Dialog.tsx:151 透传 atomic，包装层默认 false。移动端关闭按钮强制 36px、8px 圆角，桌面接收 xs / icon。共享库另有两个 Dialog 样式常量。建议先提供关闭操作契约，再迁移包装层。</p>
<h2>验收范围</h2><p>共享组件的 732 次 Chromium 测量包含 468 次变体、240 次尺寸、24 次组合。16px 根字号的 600 次留存截图，20px 的 132 次用于计算样式对照。选中状态、业务数据、完整页面、外部字体加载与实际菜单焦点恢复不在本次验证范围。未渲染两个独立工作区。</p></div>
</main><footer>依据　docs/ojo-atomic-design-spec.md §2.7、§2.8、§4.6、§6.3 及第 635–641、835–840 行　·　所有合并与退出均为提案</footer>
<script>(${show.toString()})(${JSON.stringify({ plan, matrix, images, sites: sites.map(({ id, file, line, props }) => ({ id, file, line, props })) }).replaceAll("<", "\\u003c")})</script></html>`;
write("Button-review.html", html);
