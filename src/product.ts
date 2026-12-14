import ts from "typescript";
import path from "node:path";
import type { Workspace } from "./workspace.js";
import type { Observation } from "./survey.js";

type Entry = {
  file: string;
  pageCandidate?: boolean;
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
  for (const gap of entries.filter((e) => e.reason).slice(0, 5)) {
    lines.push(
      "• " +
        path.join(ws.scope, gap.file ?? ".") +
        (gap.line ? ":" + gap.line : "") +
        "  " +
        (gap.reason === "dynamic-class"
          ? "样式类由运行时数据决定，实际外观待验证（dynamic-class）"
          : gap.reason),
    );
  }
  if (remaining.length || incomplete || row.omitted) {
    row.status = "partial";
    lines.push("只展开了部分源码，剩余页面或依赖仍需检查。");
  }
  if (row.counts.gaps)
    lines.push(
      "仍有 " +
        row.counts.gaps +
        " 处静态分析缺口，不能判定全覆盖。" +
        (row.counts.gaps > 5 ? "仅列出前 5 处。" : ""),
    );
  row.message = [
    "找到 " + row.counts.pages + " 个候选页面，" + row.counts.shared + " 个共享依赖。",
    ...(pages.length
      ? ["\n页面与模块" + (remaining.length ? "（已展开 " + pages.length + " 个）" : "")]
      : []),
    ...lines,
    "以上为源码线索，尚未在浏览器验证交互和状态。",
  ].join("\n");
  if (row.interactions) {
    const labels = { dialog: "弹窗与浮层", context: "右键事件", permission: "权限与登录条件" };
    row.status = "partial";
    row.message = [
      ...(row.includeOverview ? [row.message, ""] : []),
      "交互状态专项调查（静态线索，尚未在浏览器验证）",
      ...row.interactions.flatMap(({ kind, count, samples }) => [
        "\n" +
          labels[kind] +
          " · " +
          count +
          " 处" +
          (count > samples.length ? "，列出前 " + samples.length + " 处" : ""),
        ...samples.map((hit) => "• " + path.join(ws.scope, hit.file) + ":" + hit.line + "  " + hit.tag),
        ...(!count ? ["未匹配到静态线索，仍需核查动态入口。"] : []),
      ]),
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
  row.evidence.push(...cache.values());
  return {
    pages,
    uninspectedPages: remaining.length,
    interactionCounts: row.interactions?.map(({ kind, count }) => ({ kind, count })),
    controls: controls.slice(0, 16),
    inspectedSources: [...cache.values()].map((src) => src.handle),
    controlsOmitted: Math.max(0, controls.length - 16),
    runtimeVerified: false,
  };
}

export function knowledgeReport(row: Observation, scope: string, filter: string) {
  const lines = ["本地页面地图 · 组件调用与交互线索尚未实景验证"];
  const matches = (row.knowledge ?? []).filter((p) =>
    [p.entry, p.file, ...p.routes.map((r) => r.path), ...p.components.map((c) => c.tag)].some((value) =>
      value.toLowerCase().includes(filter.toLowerCase()),
    ),
  );
  if (!matches.length) lines.push("没有匹配的页面入口。");
  const labels = { dialog: "弹窗", context: "右键", permission: "权限候选" };
  const link = (file: string) => path.join(scope, file);
  for (const page of matches) {
    lines.push("", (page.expanded ? "已展开 " : "待展开 ") + link(page.entry));
    if (page.entry !== page.file) lines.push("  实现 " + link(page.file));
    for (const r of page.routes) lines.push("  路由 " + r.path + " · " + link(r.file) + ":" + r.line);
    const limit = filter ? 30 : 4;
    for (const c of page.components.slice(0, limit))
      lines.push("  " + c.tag + "（实现第 " + c.line + " 行） → " + link(c.target));
    if (page.components.length > limit)
      lines.push("  另有 " + (page.components.length - limit) + " 个直接依赖未列出。");
    for (const kind of ["dialog", "context", "permission"] as const) {
      const hits = page.signals.filter((s) => s.kind === kind);
      if (hits.length) {
        lines.push("  " + labels[kind] + " " + hits.length + " 处");
        for (const hit of hits.slice(0, filter ? 10 : 1))
          lines.push("    " + hit.tag + " · " + link(hit.file) + ":" + hit.line);
      }
    }
  }
  lines.push("仅统计页面实现及直接组件的静态线索，未命中不代表不存在。");
  return lines.join("\n");
}
