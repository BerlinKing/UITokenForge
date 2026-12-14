import ts from "typescript";
import path from "node:path";
import { fingerprint } from "./task.js";
import type { Workspace } from "./workspace.js";
import type { Observation } from "./survey.js";

const labels = {
  dialog: "弹窗与浮层",
  context: "右键事件",
  permission: "权限与登录条件",
  dropdown: "下拉菜单",
  tooltip: "提示框",
  toast: "消息提示",
  loading: "加载中",
  empty: "空状态",
  error: "异常",
  disabled: "禁用",
  lazy: "动态导入",
};
function coverageText(rows: NonNullable<Observation["checklist"]>, detail: boolean) {
  const count = (status: string) => rows.filter((r) => r.status === status).length;
  const lines = [
    `状态清单 ${rows.length} 项 · 绿 ${count("green")} · 黄 ${count("yellow")} · 红 ${count("red")} · 白 ${count("white")}`,
  ];
  if (detail) {
    lines.push("绿为当前场景实测，黄为静态候选，红为证据不足，白为已确认不适用。");
    for (const group of new Set(rows.map((r) => r.group)))
      lines.push(
        "  " +
          group +
          "  " +
          rows
            .filter((r) => r.group === group)
            .map(
              (r) => r.state + { green: " 绿", white: " 白", yellow: " 黄×" + r.count, red: " 红" }[r.status],
            )
            .join("、"),
      );
  }
  const verdict = { green: "实测通过", yellow: "静态候选", red: "证据不足", white: "不适用" };
  for (const row of rows)
    if (row.detail) lines.push("  " + row.state + " · " + verdict[row.status] + " · " + row.detail);
  return lines.join("\n");
}
type Entry = {
  file: string;
  pageCandidate?: boolean;
  features?: { tag: string; label: string; actions: string[]; states: string[]; line: number }[];
  revision?: string;
  implementation?: { file: string; via: string[] };
  registration?: { file: string; line: number; path: string };
  calls?: { tag: string; target: string; implementation?: string; line: number }[];
  reason?: string;
  line?: number;
};
type Control = { tag: string; line: number; label: string; bindings: string[]; classes: string };
type Source = {
  file: string;
  handle: string;
  controls: Control[];
  backgrounds: string[];
  dynamic: string[];
  conditional: boolean;
  states: { line: number; clue: string }[];
};

function inspect(file: string, text: string, handle: string): Source {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const controls: Control[] = [],
    backgrounds: string[] = [],
    dynamic: string[] = [];
  const states: Source["states"] = [];
  function state(n: ts.Node, clue: string) {
    if (states.length < 8)
      states.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, clue });
  }
  let conditional = false;
  function visit(n: ts.Node) {
    if (
      ts.isConditionalExpression(n) ||
      ts.isIfStatement(n) ||
      (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    )
      conditional = true;
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(sf);
      const props = n.attributes.properties.filter(ts.isJsxAttribute);
      const literal = (key: string) => {
        const value = props.find((a) => a.name.getText(sf) === key)?.initializer;
        return value && ts.isStringLiteral(value) ? value.text.trim().slice(0, 80) : "";
      };
      const classes = literal("className");
      for (const prop of props) {
        const key = prop.name.getText(sf);
        const value = prop.initializer;
        if (key === "onContextMenu") state(prop, tag + " 声明右键菜单事件，需核对菜单项及可用条件");
        if (
          ["disabled", "aria-disabled", "aria-busy", "open"].includes(key) &&
          value &&
          ts.isJsxExpression(value) &&
          value.expression &&
          ts.isIdentifier(value.expression)
        ) {
          state(prop, tag + " 的 " + key + " 由 " + value.expression.text + " 控制");
        }
      }
      const parent = ts.isJsxOpeningElement(n) ? n.parent.parent : n.parent;
      if (
        ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        ts.isIdentifier(parent.left)
      ) {
        const guard = parent.left.text;
        state(
          n,
          guard +
            " 为真时渲染 " +
            tag +
            (/^(can[A-Z]|hasPermission|isAdmin|allowed)/.test(guard) ? "，可能涉及权限，需按角色验证" : ""),
        );
      }
      const style = props.find((a) => a.name.getText(sf) === "className")?.initializer;
      if (
        style &&
        ts.isJsxExpression(style) &&
        style.expression &&
        ts.isTemplateExpression(style.expression)
      ) {
        for (const span of style.expression.templateSpans) {
          if (ts.isIdentifier(span.expression) && dynamic.length < 3) dynamic.push(span.expression.text);
        }
      }
      for (const c of classes.split(/\s+/))
        if (/^bg-[\w-]+$/.test(c) && backgrounds.length < 3) backgrounds.push(c);
      if (/^(button|input|select|textarea|a|dialog|form)$/.test(tag) && controls.length < 8) {
        const child =
          ts.isJsxOpeningElement(n) && ts.isJsxElement(n.parent) && n.parent.children.length === 1
            ? n.parent.children[0]
            : undefined;
        const label =
          child && ts.isJsxText(child)
            ? child.text.trim().slice(0, 60)
            : literal("aria-label") || literal("placeholder");
        const bindings = props
          .map((a) => a.name.getText(sf))
          .filter((k) =>
            /^(onClick|onSubmit|onChange|disabled|aria-disabled|aria-busy|aria-expanded|aria-pressed|open|href)$/.test(
              k,
            ),
          );
        controls.push({
          tag,
          label,
          bindings,
          classes,
          line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        });
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);
  return { file, handle, controls, backgrounds, dynamic, conditional, states };
}

export function gapLines(row: Observation, scope: string) {
  const batch = row.gapBatch;
  if (!batch || !row.counts.gaps) return [];
  row.shown?.push(...batch.items.map((g) => g.key));
  const lines = (batch.recap ?? batch.items).map(
    (g) =>
      "• " +
      path.join(scope, g.file ?? ".") +
      (g.line ? ":" + g.line : "") +
      "  " +
      (g.reason === "dynamic-class" ? "样式类由运行时数据决定，实际外观待验证（dynamic-class）" : g.reason),
  );
  const left = batch.remaining - batch.items.length;
  lines.push(left ? "还有 " + left + " 处未列出，可用 /gaps 继续。" : "当前缺口已全部列出，仍需核实。");
  return lines;
}

// Keep names and labels local. Give the model opaque handles to continue reading.
export async function describePages(ws: Workspace, row: Observation) {
  const entries = row.evidence as Entry[];
  const cache = new Map<string, Source>();
  let attempts = 0;
  let incomplete = false;
  async function load(relative: string) {
    const file = path.join(ws.scope, relative);
    if (cache.has(file)) return cache.get(file);
    if (!/\.[cm]?[jt]sx?$/i.test(file) || attempts++ >= 16) return;
    try {
      const { text, handle } = await ws.source(file);
      const src = inspect(file, text, handle);
      cache.set(file, src);
      return src;
    } catch {
      ws.signal.throwIfAborted();
      return;
    }
  }
  const pages = [];
  const expanded = new Set<string>();
  const lines: string[] = [];
  const links = new Map<string, Set<string>>();
  const batch: Entry[] = [];
  // Reserve page slots before spending the bounded source budget on dependencies.
  for (const entry of entries) {
    if (!entry.pageCandidate) continue;
    if (await load(entry.implementation?.file ?? entry.file)) batch.push(entry);
    if (batch.length === 8) break;
  }
  for (const entry of batch) {
    const page = cache.get(path.join(ws.scope, entry.implementation?.file ?? entry.file));
    if (!page) continue;
    expanded.add(entry.file);
    if (entry.revision && row.progress && !row.progress.completed.includes(entry.revision))
      row.progress.completed.push(entry.revision);
    const components = [];
    const calls = [];
    for (const call of entry.calls ?? []) {
      const source = await load(call.implementation ?? call.target);
      calls.push(call.tag + "（第 " + call.line + " 行）");
      if (!source) {
        incomplete = true;
        continue;
      }
      components.push(source.handle);
      if (!links.has(source.file)) links.set(source.file, new Set());
      links.get(source.file)!.add(page.file);
    }
    pages.push({
      handle: page.handle,
      components,
      conditional: page.conditional,
      dynamicStyle: !!page.dynamic.length,
    });
    lines.push(
      "• " +
        page.file +
        "  " +
        [
          entry.implementation
            ? "导出链 " +
              entry.implementation.via.map((f) => path.join(ws.scope, f)).join(" → ") +
              " → " +
              page.file
            : "",
          entry.registration
            ? "路由线索 " +
              entry.registration.path +
              "（" +
              path.join(ws.scope, entry.registration.file) +
              ":" +
              entry.registration.line +
              "）"
            : "",
          calls.length ? "调用 " + calls.join("、") : "",
          page.backgrounds.length ? "可见背景类 " + page.backgrounds.join("、") : "",
          page.dynamic.length ? "样式类随 " + page.dynamic.join("、") + " 变化" : "",
          page.conditional ? "存在条件分支，需确认触发方式" : "",
        ]
          .filter(Boolean)
          .join("。"),
    );
    for (const f of entry.features ?? []) {
      lines.push(
        "  操作线索 " +
          (f.label || f.tag) +
          " · " +
          f.actions.join("、") +
          (f.states.length ? " · 条件 " + f.states.join("、") : "") +
          " · " +
          page.file +
          ":" +
          f.line,
      );
    }
  }
  const remaining = (row.pageIndex ?? []).filter((file) => !expanded.has(file));
  if (remaining.length) {
    lines.push("\n仅识别入口（" + remaining.length + " 个，尚未展开源码）");
    const groups = new Map<string, string[]>();
    for (const file of remaining) {
      const dir = path.join(ws.scope, path.dirname(file));
      const files = groups.get(dir) ?? [];
      files.push(path.basename(file));
      groups.set(dir, files);
    }
    for (const [dir, files] of [...groups].slice(0, 60)) {
      lines.push(
        "• " +
          dir +
          "/  " +
          files.slice(0, 12).join("、") +
          (files.length > 12 ? " 等 " + files.length + " 个" : ""),
      );
    }
    if (groups.size > 60) lines.push("另有 " + (groups.size - 60) + " 个目录未列出。");
    lines.push("可用 --scope 指定子目录继续调查。");
  }
  const controls = [];
  const design = new Set<string>();
  if ([...cache.values()].some((s) => s.controls.length || (links.get(s.file)?.size ?? 0) > 1))
    lines.push("\n组件与交互");
  for (const source of cache.values()) {
    const count = links.get(source.file)?.size ?? 0;
    if (count > 1) lines.push(count + " 个页面复用 " + source.file + "，调整共享样式时应一起检查。");
    for (const c of source.controls) {
      const binding = c.bindings.length
        ? "声明了 " + c.bindings.join("、")
        : c.tag === "button"
          ? "未见显式点击绑定，无法确认点击后的业务结果"
          : "";
      const kind = new Map([
        ["button", "按钮"],
        ["input", "输入框"],
        ["select", "下拉选择框"],
        ["textarea", "文本框"],
        ["a", "链接"],
        ["form", "表单"],
        ["dialog", "对话框"],
      ]).get(c.tag);
      const label = c.label ? "「" + c.label + "」" : "";
      lines.push(
        "• " +
          source.file +
          ":" +
          c.line +
          "  " +
          label +
          kind +
          (c.classes ? " 使用样式类 " + c.classes : "") +
          (binding ? "。" + binding : ""),
      );
      if (c.tag === "button" && c.classes.split(/\s+/).includes("primary"))
        design.add(
          "从 primary 类名推测，「" + (c.label || "未命名") + "」按钮用于突出主要操作，实际视觉层级待确认。",
        );
      controls.push({
        handle: source.handle,
        kind: c.tag,
        hasLabel: !!c.label,
        bindings: c.bindings,
        callers: count,
      });
    }
  }
  if (design.size) lines.push("\n设计意图（推测）", ...design);
  lines.push("\n待验证");
  for (const source of cache.values()) {
    for (const { line, clue } of source.states) lines.push("• " + source.file + ":" + line + "  " + clue);
  }
  if (
    [...cache.values()].some((src) =>
      src.controls.some((c) => c.tag === "button" && !c.bindings.includes("onClick")),
    )
  )
    lines.push("需要确认按钮触发什么操作，以及加载、禁用、成功和失败时的反馈。");
  if (!row.interactions || row.includeOverview) lines.push(...gapLines(row, ws.scope));
  if (remaining.length || incomplete || row.omitted) {
    row.status = "partial";
    lines.push("只展开了部分源码，剩余页面或依赖仍需检查。");
  }
  if (row.counts.gaps) lines.push("仍有 " + row.counts.gaps + " 处静态分析缺口，不能判定全覆盖。");
  row.message = [
    "找到 " + row.counts.pages + " 个候选页面，" + row.counts.shared + " 个共享依赖。",
    ...(pages.length
      ? ["\n页面与模块" + (remaining.length ? "（已展开 " + pages.length + " 个）" : "")]
      : []),
    ...lines,
    "以上为源码线索，尚未在浏览器验证交互和状态。",
  ].join("\n");
  if (row.interactions) {
    row.status = "partial";
    row.shown?.push(...row.interactions.flatMap((r) => r.samples.map((hit) => hit.key)));
    row.message = [
      ...(row.includeOverview ? [row.message, ""] : []),
      "交互状态专项调查（静态线索，尚未在浏览器验证）",
      ...row.interactions.flatMap(({ kind, count, samples, remaining }) => [
        "\n" +
          labels[kind] +
          " · " +
          count +
          " 处" +
          (count > samples.length
            ? "，本轮新增 " + samples.length + " 处，待列出 " + (remaining - samples.length) + " 处"
            : ""),
        ...samples.map((hit) => "• " + path.join(ws.scope, hit.file) + ":" + hit.line + "  " + hit.tag),
        ...(!count ? ["未匹配到静态线索，仍需核查动态入口。"] : []),
      ]),
      ...(row.checklist ? [coverageText(row.checklist, true)] : []),
      "需检查弹窗触发和关闭、右键是否仅阻止默认操作，以及角色与只读条件。计数不代表可达功能数。",
      "仍有 " + row.counts.gaps + " 处静态分析缺口，不能判定全覆盖。",
    ].join("\n");
  }
  const progress = row.progress;
  if (
    progress &&
    (progress.advanced || progress.invalidated || remaining.length) &&
    (!row.interactions || row.includeOverview)
  ) {
    const count = progress.completed.length;
    row.message +=
      "\n页面进度 " +
      count +
      "/" +
      progress.total +
      "（仅静态展开）" +
      (progress.invalidated ? "，已作废 " + progress.invalidated + " 项旧记录" : "") +
      (count === progress.total
        ? "。"
        : !batch.length
          ? "。剩余入口本轮无法读取，请检查文件类型、访问权限和范围。"
          : "。对话中输入 /next 继续。");
  }
  // Expose bounded leads for the model to investigate, never raw locations.
  const leads = [];
  const candidates =
    row.interactions?.map((r) => ({ kind: r.kind, ...r.samples[0] })) ??
    (row.gapBatch?.items ?? []).map((e) => ({ ...e, kind: e.reason }));
  for (const hit of candidates.filter((hit) => hit.file && hit.line).slice(0, 8)) {
    if (!hit.file || !hit.line) continue;
    try {
      const { handle } = await ws.source(path.join(ws.scope, hit.file), hit.line);
      leads.push({ kind: hit.kind, handle });
    } catch {
      ws.signal.throwIfAborted();
    }
  }
  row.evidence.push(...cache.values());
  return {
    pages,
    uninspectedPages: remaining.length,
    leads,
    interactionCounts: row.interactions?.map(({ kind, count }) => ({ kind, count })),
    controls: controls.slice(0, 16),
    inspectedSources: [...cache.values()].map((src) => src.handle),
    controlsOmitted: Math.max(0, controls.length - 16),
    runtimeVerified: false,
  };
}

export type PageNote = { id: string; revision: string; note: string; parts?: string[] };
export const pageId = (entry: string) => fingerprint(entry).slice(0, 16);

export function knowledgeReport(
  row: Observation,
  scope: string,
  filter: string,
  notes: PageNote[] = [],
  viewed?: Map<string, string>,
) {
  const lines = ["本地页面地图 · 组件调用为静态线索，实测范围见状态清单"];
  const link = (file: string) => path.join(scope, file);
  const matches = (value: string) => value.toLowerCase().includes(filter.toLowerCase());
  const names = { ...labels, dialog: "弹窗", context: "右键", permission: "权限候选" };
  const byID = new Map(notes.map((note) => [note.id, note]));
  function showNote(item: { id: string; revision: string; parts: string[] }, kind: string) {
    viewed?.set(item.id, item.revision);
    const memo = byID.get(item.id);
    if (!memo) return;
    const changes = ["控件", "条件", "处理函数", "样式", "调用链"].filter(
      (_, i) => memo.parts?.[i] !== item.parts[i],
    );
    lines.push(
      memo.revision === item.revision
        ? "    " + kind + "说明 " + memo.note
        : "    已停用，需复核 " + changes.join("、") + " · " + memo.note,
    );
  }
  const active = new Set<string>();
  let found = false;
  for (const page of row.knowledge ?? []) {
    const id = pageId(page.entry);
    active.add(id);
    for (const f of page.features) {
      active.add(f.id);
      for (const v of f.variants) active.add(v.id);
    }
    const note = byID.get(id);
    const relevant = (f: (typeof page.features)[number]) =>
      [
        f.id,
        f.owner ?? "",
        ...f.variants.flatMap((v) => [v.id, v.condition, byID.get(v.id)?.note ?? ""]),
        byID.get(f.id)?.note ?? "",
        f.label,
        f.file,
        f.module,
        f.tag,
        ...f.actions,
        ...f.states,
        ...f.dialogs.flatMap((d) => [d.tag, ...d.confirm.calls.map((c) => c.name)]),
        ...f.styles.flatMap((s) => [s.value, ...s.when]),
        ...f.handlers.flatMap((h) => h.calls.flatMap((c) => [c.name, c.update?.name ?? "", c.file ?? ""])),
        ...f.chain.map((c) => c.tag),
      ].some(matches);
    const features = page.features.filter(relevant);
    const tokens = page.tokens.filter((t) => matches(t.name));
    const signals = page.signals.filter((s) => [s.kind, names[s.kind], s.tag, s.file].some(matches));
    if (
      ![
        id,
        page.entry,
        page.file,
        page.module,
        note?.note ?? "",
        ...page.routes.map((r) => r.path),
        ...page.components.map((c) => c.tag),
      ].some(matches) &&
      !features.length &&
      !tokens.length &&
      !signals.length
    )
      continue;
    found = true;
    viewed?.set(id, page.revision);
    lines.push(
      "",
      (page.expanded ? "已展开 " : "待展开 ") + link(page.entry) + " · " + id,
      "  模块候选 " + link(page.module),
    );
    if (note)
      lines.push(
        note.revision === page.revision
          ? "  人工说明 " + note.note
          : "  证据已变化，旧说明待复核（已停用） " + note.note,
      );
    if (page.entry !== page.file) lines.push("  实现 " + link(page.file));
    for (const r of page.routes) lines.push("  路由 " + r.path + " · " + link(r.file) + ":" + r.line);
    const limit = filter ? 30 : 4;
    for (const c of page.components.slice(0, limit))
      lines.push("  " + c.tag + "（" + link(c.file) + ":" + c.line + "） → " + link(c.target));
    if (page.components.length > limit)
      lines.push("  另有 " + (page.components.length - limit) + " 个组件未列出。");
    const wholePage = [page.entry, page.file, page.module, id, ...page.routes.map((r) => r.path)].some(
      matches,
    );
    const selected = !wholePage && features.length ? features : page.features;
    for (const f of selected.slice(0, limit)) {
      const trail = f.chain.map((c) => c.tag).join(" → ");
      lines.push(
        "  功能候选 " +
          (trail ? trail + " → " : "") +
          (f.label || f.tag) +
          " · " +
          f.actions.join("、") +
          (f.states.length ? " · 条件 " + f.states.join("、") : "") +
          " · " +
          link(f.file) +
          ":" +
          f.line +
          " · " +
          f.id,
      );
      showNote(f, "功能");
      if (filter) {
        for (const v of f.variants) {
          lines.push("    状态 " + v.condition + " · " + v.id);
          showNote(v, "状态");
        }
        for (const h of f.handlers) {
          lines.push("    " + h.event + " 处理函数 · " + link(f.file) + ":" + h.line);
          for (const call of h.calls) {
            lines.push(
              "      " +
                "  ".repeat(call.depth) +
                "调用 " +
                call.name +
                "(" +
                (call.value ?? "…") +
                ") · " +
                link(call.file ?? f.file) +
                ":" +
                call.line,
            );
            if (call.update)
              lines.push(
                (call.update.external ? "        外部状态调用候选 " : "        更新状态 ") +
                  call.update.name +
                  " · " +
                  link(call.file ?? f.file) +
                  ":" +
                  call.update.line,
              );
          }
        }
        for (const dialog of f.dialogs) {
          lines.push(
            "    关联弹窗 " +
              dialog.tag +
              " · " +
              link(f.file) +
              ":" +
              dialog.line +
              "，确认回调第 " +
              dialog.confirm.line +
              " 行",
          );
          for (const call of dialog.confirm.calls)
            lines.push(
              "      确认回调内调用 " + call.name + " · " + link(call.file ?? f.file) + ":" + call.line,
            );
        }
        for (const style of f.styles)
          lines.push(
            "    样式 " +
              (style.when.length ? style.when.join(" 且 ") + " → " : "") +
              style.value +
              " · " +
              link(f.file) +
              ":" +
              style.line,
          );
      }
    }
    if (selected.length > limit) lines.push("  另有 " + (selected.length - limit) + " 个操作未列出。");
    for (const t of (tokens.length ? tokens : page.tokens).slice(0, limit))
      lines.push("  文件内 Token " + t.name + " · " + link(t.file) + ":" + t.line);
    for (const kind of Object.keys(names) as (keyof typeof names)[]) {
      const hits = (!wholePage && signals.length ? signals : page.signals).filter((s) => s.kind === kind);
      if (!hits.length) continue;
      lines.push("  " + names[kind] + " " + hits.length + " 处");
      for (const hit of hits.slice(0, filter ? 10 : 1))
        lines.push("    " + hit.tag + " · " + link(hit.file) + ":" + hit.line);
    }
    lines.push(coverageText(page.checklist, !!filter));
    if (page.truncated) lines.push("  已达组件追踪上限，仍有分支待查。");
    if (page.gaps.length) {
      lines.push("  调用链内静态缺口 " + page.gaps.length + " 处");
      for (const g of page.gaps.slice(0, filter ? 5 : 1))
        lines.push("    " + g.reason + " · " + link(g.file) + (g.line ? ":" + g.line : ""));
    }
  }
  for (const note of notes)
    if (!active.has(note.id) && (matches(note.id) || matches(note.note))) {
      lines.push("入口已失效，旧说明待复核（已停用） " + note.id + " " + note.note);
    }
  if (!found) lines.push("没有匹配的页面入口。");
  lines.push(
    "按组件追踪 JSX 调用，最多 12 层、512 个节点。无法定位组件时按文件列出候选。函数调用不证明操作成功。",
  );
  return lines.join("\n");
}
