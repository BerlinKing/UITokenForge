import { readFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { authorize, type Connection } from "./connect.js";
import { CliError, type Message, type Provider } from "./provider.js";
import { executeTool, parseTarget, summarizeTrace, type Trace } from "./tools.js";

import { recall, explain, facts, redactSnippet } from "./context.js";
import { Task, fingerprint, operations, type Call, type Operation } from "./task.js";
import { describePages, knowledgeReport } from "./product.js";
import { SourceReview, sourceTools } from "./source.js";
import { Workspace, safeScope } from "./workspace.js";
import { registry, domains, type Args } from "./registry.js";
import { projectMemory, type Selection } from "./memory.js";
import { budgetProvider, type Scope, type Observation, type PageProgress } from "./survey.js";

const sourcePermission = Symbol("session-only source permission");
type Investigation = Connection &
  Scope & {
    history?: Message[];
    pageSession?: { progress?: PageProgress; parseCache: Map<string, unknown> };
    [sourcePermission]?: { root: string; scope: string; endpoint: string };
    session?: { model: string; provider: Provider };
    root: string;
    question: string;
    at?: string;
    timeoutMs?: number;
    maxSteps?: number;
    selection?: Selection;
    endpoint?: string;
    home?: string;
    decisions?: Map<string, { choice: string; reason: string }>;
    scopes?: Set<string>;
  };
type Focus = "source" | "cascade" | "theme";
type Result = {
  schema: "governui.ask/1";
  usage?: ReturnType<typeof budgetProvider>["usage"];
  observations?: Observation[];
  status: "verified" | "failed" | "blocked" | "static" | "partial" | "needs-location" | "unsupported";
  message: string;
  task?: ReturnType<Task["snapshot"]>;
  trace?: Trace;
  focus?: Focus;
  warning?: string;
};
const schema = "governui.ask/1";
const clarify = "请指定唯一的 JSX/TSX 元素位置，例如 packages/ui/Button.tsx:4。";

async function loadInstructions(domain: "trace-color" | "runtime" | "source") {
  const files = ["system", domain];
  return (
    await Promise.all(
      files.map((name) => readFile(new URL(`../prompts/${name}.md`, import.meta.url), "utf8")),
    )
  ).join("\n");
}

function questionText(question: string) {
  const text = question.trim();
  if (
    !text ||
    text.length > 2000 ||
    /sk-[a-z0-9_-]{8,}|bearer\s+\S+|-----BEGIN .*PRIVATE KEY|(?:api[_-]?key|password|secret)\s*[:=]/i.test(
      text,
    ) ||
    [process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY, process.env.GOVERN_UI_COMPAT_KEY].some(
      (k) => k && text.includes(k),
    )
  )
    throw new CliError("question");
  return text;
}

// Models can select a supported explanation. They cannot introduce claims or citations.
function selectFocus(text: string, trace: Trace): Focus | undefined {
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    return;
  }
  if (!answer || !["source", "cascade", "theme"].includes(answer.focus) || !Array.isArray(answer.evidence))
    return;
  const rows = summarizeTrace(trace).evidence;
  const ids = new Set(answer.evidence);
  if (answer.evidence.some((id: unknown) => !Number.isInteger(id) || !rows.some((r) => r.id === id))) return;
  const selected = rows.filter((r) => ids.has(r.id));
  if (rows.length && !selected.some((r) => r.role === "winner")) return;
  if (answer.focus === "cascade" && !selected.some((r) => r.role === "overridden")) return;
  if (answer.focus === "theme" && !selected.some((r) => r.role === "binding")) return;
  return answer.focus;
}

function complete(trace: Trace, focus?: Focus, warning?: string): Result {
  const [winner] = trace.evidence;
  const extra =
    focus === "cascade"
      ? " 已按 !important、类选择器数量和声明顺序比较优先级。"
      : focus === "theme"
        ? " 变量定义是主题候选，实际取值还需核对继承范围。"
        : "";
  return {
    schema,
    status: trace.status,
    focus,
    warning,
    message: winner ? trace.conclusion + extra : trace.conclusion,
    trace,
  };
}

async function investigate(
  options: Investigation,
  model: string,
  provider: ReturnType<typeof budgetProvider>,
  signal: AbortSignal,
  question: string,
  initial?: string,
): Promise<Result> {
  const ws = await Workspace.open(options.root, options.scope, signal);
  const limit = options.maxSteps ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new CliError("args");
  const task = new Task(question, ws.scope, limit);
  task.plan(initial ? ["inspect", "deliver"] : ["locate", "inspect", "deliver"]);
  const receipts = new Map<string, Record<string, string>>();
  const detailedReceipts = new Set<string>();
  const action =
    ws.scope === "." && options.approve && !/只读|禁止修改|不要改|read.only/i.test(question)
      ? options.execute
      : undefined;
  const grant = options[sourcePermission];
  if (
    grant &&
    (ws.root !== grant.root ||
      ws.scope !== grant.scope ||
      options.endpoint !== grant.endpoint ||
      initial ||
      options.execute)
  )
    throw new CliError("denied");
  const review = grant ? new SourceReview(ws) : undefined;
  let tools = review ? sourceTools() : registry(!!initial);
  let proposal;

  const instruction = await loadInstructions(review ? "source" : initial ? "trace-color" : "runtime");
  const previous = recall(options.history ?? [], question);
  const messages: Message[] = [
    {
      role: "system",
      content:
        action && !initial
          ? instruction +
            "\nThe operator requested " +
            action +
            ". The execute tool appears only after an eligible preview or asset investigation."
          : instruction +
            (options.selection && !initial
              ? '\nA previously traced Token is selected. For its consumers pass {"token":"current"}.'
              : ""),
    },
    ...previous.map((m) =>
      m.role === "assistant" ? { ...m, content: JSON.stringify({ previousToolsAndStatus: m.content }) } : m,
    ),
    { role: "user", content: question },
  ];
  let target = initial ? parseTarget(initial) : undefined;
  if (target) await ws.resolve(target.scope);
  const observations: Observation[] = [];
  let trace: Trace | undefined;
  let selection = options.selection;
  let redirectedRead = false;
  const finish = (text = "", warning?: string): Result => {
    const blocked = observations.some((o) => o.status === "blocked");
    const partial = warning || observations.some((o) => o.status === "partial");
    const focus = trace ? selectFocus(text, trace) : undefined;
    const answer = trace
      ? complete(
          trace,
          focus,
          warning ?? (focus ? undefined : "模型未给出有效证据编号，仅展示本地调查结果。"),
        )
      : undefined;
    const status =
      observations.at(-1)?.tool === "execute"
        ? observations.at(-1)!.status
        : blocked
          ? "blocked"
          : partial
            ? "partial"
            : (answer?.status ?? (observations.length ? "static" : "unsupported"));
    // Only claims can add to a detailed local report. Ignore prose and
    // unrelated formats, but still reject forged claim IDs in explain().
    const narrative = !focus && text.includes('"claims"') ? explain(text, receipts, detailedReceipts) : "";
    const readFiles = new Set<string>();
    let readLines = 0;
    const message = observations
      .map((o) => {
        if (o.tool === "map" || o.tool === "list_directory") return o.message;
        if (o.tool === "init" && o.status !== "blocked") {
          const info = o.evidence[0] as { mechanisms: string[]; definitions: string[]; tokens: string[] };
          return (
            "按目录识别出 " +
            o.counts.modules +
            " 个候选模块（" +
            o.evidence
              .flatMap((e) => (typeof e === "object" && e && "name" in e ? [String(e.name)] : []))
              .slice(0, 6)
              .join("、") +
            "），共发现 " +
            o.counts.tokens +
            " 个颜色 Token，尚未确认设计规范。" +
            (info.mechanisms.length
              ? "\n主题切换线索 " + info.mechanisms.join("、")
              : "\n未识别到主题切换机制。") +
            (info.definitions.length ? "\n定义文件 " + info.definitions.join("、") : "") +
            (info.tokens.length ? "\n候选示例 " + info.tokens.join("、") : "")
          );
        }
        if (
          o.tool === "changes" &&
          o.evidence.some((e) => (e as { reason?: string }).reason === "expected-git-root")
        )
          return "当前目录不是 Git 仓库根目录，无法判断代码变更。";
        if (o.tool === "consumers") {
          const rows = o.evidence.map((item) => {
            const e = item as {
              file?: string;
              line?: number;
              reason?: string;
              selector?: string;
              property?: string;
              call?: { file: string; line: number; tag: string };
            };
            const at = (e.file ?? "项目范围") + (e.line ? ":" + e.line : "");
            if (e.reason) return "• 待核查 " + at + "（" + e.reason + "）";
            const caller = e.call ? e.call.file + ":" + e.call.line + " → " + e.call.tag + " → " : "";
            return "• " + caller + at + "  " + [e.selector, e.property].filter(Boolean).join(" ");
          });
          return [
            o.message,
            "找到 " +
              o.counts.definitions +
              " 处定义、" +
              o.counts.usages +
              " 条静态引用路径，" +
              o.counts.gaps +
              " 处缺口。尚未验证运行时状态。",
            ...rows,
            o.omitted ? "另有 " + o.omitted + " 项未展示。" : "",
          ]
            .filter(Boolean)
            .join("\n");
        }
        if (trace && ["locate", "select"].includes(o.tool)) return "";
        if (o.tool === "read" || o.tool === "read_file") {
          for (const hit of o.evidence) readFiles.add((hit as { file: string }).file);
          readLines += o.evidence.length;
          return "";
        }
        if (["locate", "files", "select", "search", "references"].includes(o.tool)) {
          const locations = o.evidence.map((e) => {
            const hit = e as { file: string; line: number };
            return hit.file + ":" + hit.line;
          });
          return locations.length
            ? "查阅位置 " + locations.slice(0, 3).join("、") + (locations.length > 3 ? " 等" : "")
            : "没有找到匹配位置。";
        }
        return [
          o.tool + " · " + o.message,
          Object.entries(o.counts)
            .map(([k, v]) => k + "=" + v)
            .join(" "),
          ...o.evidence.map((e) => JSON.stringify(e)),
          o.omitted ? "另有 " + o.omitted + " 项未展示" : "",
        ]
          .filter(Boolean)
          .join("\n");
      })
      .filter(Boolean)
      .join("\n");
    const readSummary = readFiles.size
      ? (observations.some((o) => o.tool === "map") ? "补充查阅了 " : "查阅了 ") +
        readFiles.size +
        " 个文件，共 " +
        readLines +
        " 行。"
      : "";
    return {
      schema,
      ...answer,
      status,
      observations,
      task: task.snapshot(status, warning),
      message: stripVTControlCharacters(
        [narrative, answer?.message, message, readSummary, answer ? undefined : warning]
          .filter(Boolean)
          .join("\n") || "当前工具不支持该请求。",
      ),
    };
  };
  // Reject the whole call before dispatch. Never echo untrusted names, IDs or arguments.
  const rejectCall = (reason: string): Result => {
    if (!options.prompt || !(observations.length || trace)) throw new CliError("denied");
    return finish("", reason + "本轮已停止，已完成的调查结果仍然保留。");
  };
  const need = (reason: string): Result => ({
    schema,
    status: "needs-location",
    message: reason,
    observations,
    task: task.snapshot("clarify"),
  });
  const pending: { call: Call; args: Args }[] = [];
  let groupProgress = false;
  let citationRetry = false;
  let rangeRetry = false;
  for (let round = 0; round <= task.limit; round++) {
    signal.throwIfAborted();
    if (!pending.length) {
      let reply;
      const summarizing =
        !!review &&
        observations.some((o) => o.tool === "read_file" && o.counts.lines) &&
        (citationRetry || round >= limit - 1 || provider.spent >= (options.maxTokens ?? 16000) * 0.5);
      try {
        const input: Message[] = [...messages];
        if (summarizing)
          input.push({
            role: "user",
            content:
              "Summarize the available evidence now. Use [E2:4] format with actual read_file receipt IDs and lines, state unresolved gaps.",
          });
        reply = await provider.generate(
          { model, messages: input, tools: summarizing ? [] : tools.definitions() },
          signal,
        );
      } catch (e) {
        if ((observations.length || trace) && e instanceof CliError && !signal.aborted)
          return finish("", e.message);
        throw e;
      }
      signal.throwIfAborted();
      if (summarizing && reply.calls.length) return finish("", "总结阶段未接受新的工具调用。");
      if (!reply.calls.length) {
        if (!trace && !observations.length && reply.text.trim() !== "UNSUPPORTED") {
          // A follow-up can elicit a paraphrase of the previous status. Ask
          // once for fresh evidence without replaying untrusted model prose.
          if (previous.length && !action && !initial && round === 0 && limit > 1) {
            messages[0] = {
              role: "system",
              content:
                instruction +
                "\nYour prior reply had no tool result for this turn. Call a read-only tool for the latest question or return UNSUPPORTED.",
            };
            continue;
          }
          throw new CliError("tools");
        }
        if (review && observations.length) {
          const prose = await review.render(reply.text);
          if (prose) {
            const result = finish();
            result.message = stripVTControlCharacters("源码分析（引用位置已核对，未验证运行时）\n" + prose);
            return result;
          }
          if (!citationRetry && round < limit) {
            citationRetry = true;
            messages.push({
              role: "user",
              content:
                "Use read_file and cite only returned lines as [E2:4]. Omit raw file paths. Recheck the receipt IDs.",
            });
            continue;
          }
          return finish("", "源码引用未通过校验，仅展示本地调查记录。");
        }
        return finish(reply.text);
      }
      if (round + reply.calls.length > limit) return finish("", "剩余任务预算不足，未执行这组调用。");
      const grouped = reply.calls.length > 1;
      groupProgress = false;
      const invalidGroup = "模型请求了多个工具，其中存在不能组合或无效的调用，整组均未执行。";
      if (grouped && reply.calls.some((c) => !tools.canGroup(c.name, ws.scope)))
        return rejectCall(invalidGroup);
      // Validate every ID, argument and dependency against the pre-turn
      // workspace before dispatching any member. Each costs one tool step.
      for (const call of reply.calls) {
        try {
          task.begin(call);
        } catch (error) {
          if (!(error instanceof CliError) || error.code !== "denied") throw error;
          return rejectCall("工具调用编号重复或格式无效。");
        }
        let args;
        try {
          args = tools.parse(call);
        } catch (error) {
          if (!(error instanceof CliError) || error.code !== "denied") throw error;
          if (grouped) return rejectCall(invalidGroup);
          const known = tools.definitions().find((tool) => tool.name === call.name);
          return rejectCall(known ? known.name + " 的参数不符合要求。" : "模型请求的工具在当前阶段不可用。");
        }
        if (call.name === "list_directory" && args.directory !== ".") safeScope(String(args.directory));
        if (call.name === "read_file") {
          if (Number(args.end) < Number(args.start)) {
            if (review && !grouped && !rangeRetry) {
              rangeRetry = true;
              const feedback = {
                error: "end must be greater than or equal to start. Retry with a fresh ID.",
              };
              task.record(call, args, fingerprint(feedback), "partial", feedback);
              messages.push(...(reply.reasoning ?? []), call, {
                role: "result",
                id: call.id,
                output: JSON.stringify(feedback),
              });
              break;
            }
            return rejectCall("读取结束行不能小于开始行。");
          }
          args.end = Math.min(Number(args.end), Number(args.start) + 39);
        }
        if (typeof args.handle === "string" && !ws.hasHandle(args.handle))
          return rejectCall(grouped ? invalidGroup : call.name + " 引用了本轮未返回的源码位置。");
        if (typeof args.query === "string" && !args.query.trim() && call.name !== "files")
          return rejectCall(grouped ? invalidGroup : call.name + " 缺少有效的搜索内容。");
        pending.push({ call, args });
      }
      if (!pending.length) continue;
      messages.push(...(reply.reasoning ?? []), ...reply.calls);
    }
    const { call, args } = pending.shift()!;
    const name = call.name;
    if (name !== "read") options.notice("正在执行 " + name + "…");
    let result: Observation | undefined;
    let summary: Record<string, unknown> = {};
    if (review) {
      ({ result, summary } = await review.inspect(name, args));
    } else if (name === "plan") {
      const aliases = new Map<string, Operation>([
        ["trace_color", "inspect"],
        ["map", "consumers"],
        ["read", "inspect"],
        ["search", "locate"],
        ["references", "consumers"],
        ["assets", "inspect"],
      ]);
      const steps = String(args.steps)
        .split(",")
        .map((s) => aliases.get(s.trim()) ?? s.trim()) as Operation[];
      if (steps.length > 8 || steps.some((step) => !operations.includes(step))) {
        summary = {
          accepted: false,
          allowed: operations,
          format: "1-8 comma-separated operation IDs, no prose",
        };
      } else {
        task.plan(steps);
        options.notice("计划 " + steps.join(" → "));
        summary = { steps };
      }
    } else if (name === "assets") {
      if (ws.scope !== ".") return need("清理前须核查完整项目。");
      const { inspectAsset } = await import(new URL("../scripts/lib/autonomy.mjs", import.meta.url).href);
      try {
        const asset = await inspectAsset(ws.root, String(args.name), options);
        proposal = asset.proposal;
        result = asset.observation;
      } catch {
        return need("请指明资产名称。");
      }
    } else if (name === "execute") {
      const { executePlan } = await import(new URL("../scripts/lib/autonomy.mjs", import.meta.url).href);
      result = await executePlan(ws.root, proposal, action, options.approve, signal, options.home);
    } else if (name === "consumers" || name === "preview") {
      const token = args.token === "current" ? selection?.token : String(args.token);
      if (
        ws.scope !== "." ||
        !token ||
        !/^--[\w-]+$/.test(token) ||
        (token !== selection?.token && !question.match(/--[\w-]+/g)?.includes(token))
      )
        return need("请指定可反查的 Token 和完整项目范围。");
      if (token === selection?.token && selection && !trace) {
        const selected = parseTarget(selection.at);
        await ws.resolve(selected.scope);
        const check = await executeTool(
          "trace_color",
          JSON.stringify({ property: selection.property ?? "color" }),
          ws.root,
          selected,
          signal,
          ws.scope,
        );
        if (fingerprint(check.evidence) !== selection.digest) return need("原有样式已变化，请重新定位元素。");
      }
      if (name === "preview") {
        const { propose } = await import(new URL("../scripts/lib/autonomy.mjs", import.meta.url).href);
        try {
          proposal = await propose(ws.root, token, options);
          result = proposal.observation;
          for (const card of proposal.p.analysis.cards) options.scopes?.add(card.scope);
        } catch {
          result = {
            tool: name,
            status: "blocked",
            message: "请核对规范、入口或项目版本。",
            counts: {},
            evidence: [],
            omitted: 0,
          };
        }
      } else {
        const lib = await import(new URL("../scripts/lib/coverage.mjs", import.meta.url).href);
        const inv = await lib.inventory(ws.root);
        const reverse = lib.trace(inv, token);
        const shown = reverse.usages.slice(0, 40);
        const rows = [...shown, ...inv.gaps, ...reverse.usages.slice(shown.length)];
        const count = reverse.usages.length;
        result = {
          tool: name,
          status: inv.gaps.length || !count ? "partial" : "static",
          message:
            token +
            (count ? " 仍有引用，建议保留，不能直接删除。" : " 未找到静态引用，仍需核查公共契约与实景。"),
          counts: { usages: count, definitions: reverse.definitions.length, gaps: inv.gaps.length },
          evidence: rows.slice(0, 50),
          omitted: Math.max(0, rows.length - 50),
        };
      }
    } else if (name === "snippet") {
      const { hits } = await ws.lines(String(args.handle), 0);
      const snippet = redactSnippet(hits.map((h) => h.part));
      const allowed =
        options.prompt &&
        options.endpoint &&
        (await options.prompt(
          stripVTControlCharacters(
            "允许向 " +
              options.endpoint +
              " 发送以下脱敏片段？\n" +
              snippet +
              "\n输入 yes 同意，其他输入拒绝 ",
          ),
          false,
          signal,
        )) === "yes";
      summary = allowed ? { untrustedData: snippet } : { denied: true };
    } else if (name === "trace_color") {
      if (trace && initial) throw new CliError("budget");
      if (!target) return need("尚未选中元素。请指明按钮文案或位置。");
      const next = await executeTool(name, call.arguments, ws.root, target, signal, ws.scope);
      summary = summarizeTrace(next);
      if (next.needsLocation) {
        if (!options.prompt) return need(clarify);
        const choice = await options.prompt(clarify + " ", false, signal);
        if (!choice) throw new CliError("cancelled");
        target = parseTarget(choice);
        await ws.resolve(target.scope);
        summary = { selected: true, retry: true };
      } else {
        trace = next;
        const token = next.evidence
          .find((r) => r.relation === "优先")
          ?.value.match(/var\(\s*(--[\w-]+)/)?.[1];
        selection = token
          ? { token, property: String(args.property), at: next.location, digest: fingerprint(next.evidence) }
          : undefined;
        summary.hasToken = !!token;
      }
    } else if (Object.hasOwn(domains, name)) {
      const { investigate: domain } = await import(
        new URL("../scripts/lib/investigate.mjs", import.meta.url).href
      );
      try {
        if (ws.scope !== "." && ["changes", "sweep", "recon"].includes(name)) throw new CliError("denied");
        const scoped = ws.scope !== ".";
        result = (await domain(scoped ? await ws.resolve(ws.scope) : ws.root, name, {
          ...(scoped ? { scope: "." } : options),
          parseCache: options.pageSession?.parseCache,
          completed: options.pageSession?.progress?.completed,
          interactions: /弹窗|右键|权限|浮层|context menu|permission|dialog/i.test(question),
          includeOverview: /梳理|理解产品|产品结构|页面结构|overview/i.test(question),
        })) as Observation;
        if (name === "map" && result.status !== "blocked") summary = await describePages(ws, result);
      } catch {
        signal.throwIfAborted();
        result = {
          tool: name,
          status: "blocked",
          message: "请核对项目、范围与输入",
          evidence: [],
          counts: {},
          omitted: 0,
        };
      }
    } else if (name === "git_status") {
      const files = await ws.gitStatus();
      result = {
        tool: name,
        status: "static",
        message: "工作树状态",
        counts: { files: files.length },
        evidence: files.slice(0, 50),
        omitted: Math.max(0, files.length - 50),
      };
    } else if (name === "select") {
      target = await ws.target(String(args.handle));
      summary = { selected: true };
    } else {
      if (!["files", "search", "references", "locate", "read"].includes(name)) throw new CliError("denied");
      const window =
        name === "read"
          ? await ws.readWindow(String(args.handle), Number(args.page))
          : await ws.search(
              String(args.query),
              Number(args.page),
              name as "files" | "search" | "references" | "locate",
            );
      const { hits, more, skipped } = window;
      if (name === "read" && !hits.length) {
        // One opportunity to change direction. Do not repeat evidence or
        // spend the whole budget following aliases of the same window.
        const feedback = {
          noNewLines: true,
          more,
          nextPage: more ? Number(args.page) + 1 : null,
          next: more ? "advance_page" : "finish_or_change_source",
        };
        task.record(call, args, fingerprint(feedback), "partial", feedback);
        if (!pending.length && !groupProgress && (redirectedRead || (!observations.length && !trace)))
          return finish("", "没有新增源码证据，已停止重复读取。");
        redirectedRead = true;
        messages.push({
          role: "result",
          id: call.id,
          output: JSON.stringify(feedback),
        });
        continue;
      }
      if (name === "read") options.notice("正在执行 read…");
      result = {
        tool: name,
        status: more || skipped || !hits.length ? "partial" : "static",
        message: "本地源码候选",
        counts: { matches: hits.length, skipped },
        evidence: hits,
        omitted: more ? 1 : 0,
      };
      summary =
        name === "read"
          ? {
              // Only controls need a new handle (for select). Page through the
              // original handle instead of suggesting every line as a new source.
              hits: hits.filter((h) => h.role === "control").map(({ handle, role }) => ({ handle, role })),
              lines: hits.length,
              more,
              nextPage: more ? Number(args.page) + 1 : null,
            }
          : { hits: hits.map(({ handle, role }) => ({ handle, role })), more };
      if (name === "locate") {
        target = undefined;
        if (hits.length === 1 && !more && !skipped) target = await ws.target(hits[0].handle);
        else if (hits.length) {
          const choices = hits.map((h) => h.file + ":" + h.line);
          const reason = "有多个候选或扫描不完整，请选择目标 " + choices.join("、");
          if (!options.prompt) {
            observations.push(result);
            return need(reason);
          }
          const picked = await options.prompt(reason + " ", false, signal);
          if (!choices.includes(picked)) return need(reason);
          target = parseTarget(picked);
        }
        summary.selected = !!target;
      }
    }
    if (name !== "execute") signal.throwIfAborted();
    const local = result ?? (name === "trace_color" ? trace : undefined) ?? summary;
    const evidence = task.record(
      call,
      args,
      fingerprint(local),
      result?.status ?? trace?.status ?? "static",
      local,
    );
    if (!evidence) {
      if (!pending.length && !groupProgress) return finish("", "重复调查无新进展，已停止。");
      messages.push({ role: "result", id: call.id, output: JSON.stringify({ noNewEvidence: true }) });
      continue;
    }
    groupProgress = true;
    const claims = facts(
      result ?? { tool: name, counts: {}, message: "", status: "static", evidence: [], omitted: 0 },
      name === "trace_color" ? trace : undefined,
    );
    if (review && result) {
      review.record(evidence, result);
      if (name === "read_file") {
        const lines = summary.lines as { line: number; text: string; truncated: boolean }[];
        summary.lines = lines.map(
          (l) => "[" + evidence + ":" + l.line + "] " + l.text + (l.truncated ? "…" : ""),
        );
      }
    }
    receipts.set(evidence, claims);
    summary.claims = Object.keys(claims);
    if (name === "trace_color" && trace && summary.evidence) {
      const rows = summarizeTrace(trace).evidence;
      summary.finalReply = { focus: "source", evidence: rows.map((row) => row.id) };
    } else if (["map", "init", "consumers", "read"].includes(name)) {
      summary.finalReply = "DONE";
    }
    if (result) {
      if (["map", "consumers"].includes(name) && result.status !== "blocked") {
        detailedReceipts.add(evidence);
        observations.push({ ...result, message: "[" + evidence + "] " + result.message });
      } else observations.push(result);
      if (name === "preview" || name === "assets") {
        const ready =
          proposal &&
          (proposal.asset
            ? action === "delete"
            : action !== "delete" && proposal.p.files.length > 0 && !proposal.p.blocks.length);
        tools = registry(false, ready ? action : undefined);
        summary.executionAvailable = !!(ready && action);
      }
      summary = { ...summary, counts: result.counts, status: result.status };
      if (name === "execute" || result.status === "blocked") return finish();
    }
    messages.push({
      role: "result",
      id: call.id,
      output: JSON.stringify({ ...summary, receipt: evidence }),
    });
  }
  return finish("", "已达到任务预算。");
}

export async function askAgent(
  options: Investigation,
  deps?: Parameters<typeof authorize>[2],
): Promise<Result> {
  if (options.signal?.aborted) throw new CliError("cancelled");
  const input = questionText(options.question);
  const mentions = options[sourcePermission]
    ? []
    : [...input.matchAll(/[^\s，。？！、"'`<>]+\.[jt]sx:\d+/gi)];
  const inline = mentions.length === 1 ? mentions[0][0] : undefined;
  const at = options.at ?? inline;
  if (!at && mentions.length > 1) return { schema, status: "needs-location", message: clarify };
  const question = mentions.reduce((text, [ref]) => text.replace(ref, "[selected element]"), input);

  if (at) parseTarget(at);
  const connection = options.session ?? (await authorize(options, "trace", deps));
  const { model, provider } = connection;
  const endpoint = "url" in connection ? String(connection.url) : options.endpoint;
  const controller = new AbortController();
  const stop = () => controller.abort(new CliError("cancelled"));
  if (options.signal?.aborted) stop();
  options.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(
    () => controller.abort(new CliError("budget")),
    options.timeoutMs ?? (options.execute ? 900000 : 60000),
  );
  try {
    const meter = budgetProvider(provider, options.maxTokens ?? 16000, !options.session, options.maxUSD);
    const result = await investigate({ ...options, endpoint }, model, meter, controller.signal, question, at);
    return { ...result, usage: meter.usage };
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
}

export function formatAnswer(result: Result) {
  const { trace } = result;
  if (!trace) return result.message;
  const lines = [
    `${trace.location} · ${result.status === "static" ? "静态匹配" : "部分证据"}`,
    result.message,
    ...trace.evidence.map(
      (e) =>
        `${e.file}:${e.line}  ${e.selector}  ${e.prop}: ${e.value}${e.important ? " !important" : ""}（${e.relation}）`,
    ),
    trace.impact,
    ...trace.limitations,
    result.warning,
  ];
  return stripVTControlCharacters(lines.filter(Boolean).join("\n"));
}

export async function chat(
  options: Connection &
    Scope & { remember?: boolean; resume?: boolean; prompt: NonNullable<Connection["prompt"]> },
  display: (result: Result) => void,
  deps?: Parameters<typeof authorize>[2],
) {
  const auth = await authorize(options, "trace", deps);
  const session = { model: auth.model, provider: budgetProvider(auth.provider, 48000, true, options.maxUSD) };
  const scope = safeScope(options.scope);
  const workspace = await Workspace.open(options.root, scope, options.signal ?? new AbortController().signal);
  const directory = await workspace.resolve(scope);
  const memory = await projectMemory(directory, auth.url, deps?.home);
  const pageSession: NonNullable<Investigation["pageSession"]> = { parseCache: new Map() };
  const history: Message[] = [];
  let selection: Selection | undefined;
  // Only version identifiers survive between processes. Never use a saved
  // path or task as authority to read, share or execute anything.
  async function surveyBatch(advance: boolean, filter?: string) {
    const { investigate: domain } = await import(
      new URL("../scripts/lib/investigate.mjs", import.meta.url).href
    );
    const ws = await Workspace.open(options.root, scope, options.signal ?? new AbortController().signal);
    if ((await ws.resolve(scope)) !== directory) throw new CliError("stale");
    const row: Observation = await domain(directory, "map", {
      advance: true,
      knowledge: filter !== undefined,
      completed: pageSession.progress?.completed,
      parseCache: pageSession.parseCache,
    });
    if (!row.progress) throw new CliError("stale");
    if (advance && row.progress.completed.length < row.progress.total) await describePages(ws, row);
    else row.message = progressText(row.progress);
    if (filter !== undefined) row.message += "\n" + knowledgeReport(row, scope, filter);
    if (row.progress.invalidated) {
      history.length = 0;
      selection = undefined;
    }
    pageSession.progress = row.progress;
    return row;
  }
  function progressText(p: PageProgress & { invalidated?: number }) {
    const remaining = p.total - p.completed.length;
    return (
      "页面进度 " +
      p.completed.length +
      "/" +
      p.total +
      "（仅静态展开）" +
      (p.invalidated ? "，已作废 " + p.invalidated + " 项旧记录" : "") +
      (remaining ? "。剩余 " + remaining + " 个，输入 /next 继续。" : "。仍需验证运行时。")
    );
  }
  if (options.resume) {
    pageSession.progress = await memory.checkpoint();
    try {
      history.push(...(await memory.resume()));
      selection = await memory.selection();
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== "stale" || !pageSession.progress) throw error;
      history.length = 0;
      options.notice("项目已变化，原对话与选中目标未恢复。正在重新核对页面及依赖。");
    }
    if (pageSession.progress) options.notice((await surveyBatch(false)).message);
  }
  let remember = !!options.remember;
  let grant: Investigation[typeof sourcePermission];
  const sourceHistory: Message[] = [];
  const revoke = () => {
    grant = undefined;
    sourceHistory.length = 0;
  };
  let scopes = new Set<string>();
  const decisions = new Map<string, { choice: string; reason: string }>();
  const clearDecisions = () => {
    pageSession.progress = undefined;
    pageSession.parseCache.clear();
    revoke();
    scopes.clear();
    decisions.clear();
    selection = undefined;
  };
  const flush = async () => {
    if (remember) await memory.save(history, selection, pageSession.progress);
  };
  const help =
    "可以输入「分析项目页面和依赖」或「调查主题和样式约定」。/knowledge 查看页面地图，/progress 查看进度，/next 继续，/pause 保存退出，/source 授权源码调查，/revoke 撤销，/usage 查看用量，/exit 退出。";
  const ready = stripVTControlCharacters(`只读会话已启动，当前项目为 ${options.root}。等待你的下一条指令。
${help}`);
  options.notice(ready);
  while (!options.signal?.aborted) {
    const question = (await options.prompt("govern-ui › ", false, options.signal)).trim();
    if (["/exit", "/quit"].includes(question)) break;
    if (!question) continue;
    if (
      /^(?:开始了吗|开始了没|启动了吗|在吗|你好|您好|hi|hello|ready|help|能做什么|你能做什么|\/help|\/status)[?？!！。]*$/i.test(
        question,
      )
    ) {
      options.notice(ready + (grant ? "\n当前已授权源码外发。" : "\n当前为匿名调查。"));
      continue;
    }
    if (/^(?:cd\s+|npm\s+run\s+build\b|node\s+\S*dist\/cli\.js\b)/.test(question)) {
      options.notice("已在 Govern UI 会话中，请直接输入问题。要运行终端命令，请先输入 /exit。");
      continue;
    }
    if (question === "/source") {
      revoke();
      const ws = await Workspace.open(
        options.root,
        options.scope,
        options.signal ?? new AbortController().signal,
      ).catch(() => undefined);
      if (!ws) {
        options.notice("无法核对项目或目录，未开启源码外发。");
        continue;
      }
      const notice = stripVTControlCharacters(
        "只读源码调查会将 " +
          (await ws.resolve(ws.scope)) +
          " 内的相对路径、检索位置和源码片段发送到 " +
          auth.url +
          "（" +
          auth.model +
          "）。敏感信息过滤不能保证无遗漏。仅限本会话，/revoke 撤销。输入 yes 授权 ",
      );
      if ((await options.prompt(notice, false, options.signal)) === "yes")
        grant = { root: ws.root, scope: ws.scope, endpoint: auth.url };
      options.notice(grant ? "已开启只读源码调查，执行功能停用。" : "未开启源码外发。");
      continue;
    }
    if (question === "/revoke") {
      revoke();
      options.notice("已撤销源码外发，恢复匿名调查。");
      continue;
    }
    if (question === "/reset") {
      history.length = 0;
      clearDecisions();
      await flush();
      continue;
    }
    if (question === "/forget") {
      history.length = 0;
      clearDecisions();
      await memory.clear();
      remember = false;
      continue;
    }
    if (question === "/pause") {
      if (grant) {
        options.notice("源码调查不能保存。输入 /revoke 撤销后可保存普通会话。");
        continue;
      }
      await memory.save(history, selection, pageSession.progress);
      options.notice("已保存普通会话和页面进度。用相同项目、范围和服务端点加 --resume 恢复。");
      break;
    }
    const knowledge = question.match(/^\/knowledge(?:\s+(.+))?$/);
    const pendingPages =
      pageSession.progress && pageSession.progress.completed.length < pageSession.progress.total;
    const last = history.at(-1);
    const followingMap =
      !last || (last.role === "assistant" && last.content.split(" ")[0].split(",").includes("map"));
    if (
      knowledge ||
      question === "/next" ||
      question === "/progress" ||
      (!grant && pendingPages && question === "继续" && followingMap) ||
      (!grant &&
        pageSession.progress &&
        /^(继续展开|继续调查剩余页面|下一批|继续扫描页面|继续剩余页面)[。！!]*$/.test(question))
    ) {
      if (grant) {
        options.notice("请先 /revoke 退出源码调查，再继续本地页面地图。");
        continue;
      }
      try {
        const row = await surveyBatch(
          !knowledge && question !== "/progress",
          knowledge ? (knowledge[1] ?? "") : undefined,
        );
        options.notice(stripVTControlCharacters(row.message));
      } catch {
        options.signal?.throwIfAborted();
        options.notice("无法更新页面地图，请检查项目目录和调查范围。原进度保留。");
        continue;
      }
      await flush();
      continue;
    }
    if (question === "/usage") {
      options.notice(JSON.stringify(session.provider.usage));
      continue;
    }
    if (question === "/history") {
      options.notice(stripVTControlCharacters(JSON.stringify(history)));
      continue;
    }
    if (question === "/undo" && grant) {
      sourceHistory.splice(-2);
      continue;
    }
    if (question === "/undo") {
      history.splice(-2);
      pageSession.progress = undefined;
      selection = undefined;
      await flush();
      continue;
    }
    if (question === "/save") {
      remember = true;
      await flush();
      continue;
    }
    // Keep local review evidence and semantic choices out of provider history.
    if (question.startsWith("/review ")) {
      scopes.clear();
      try {
        const manifest = JSON.parse(await readFile(question.slice(8).trim(), "utf8"));
        manifest.decisions = { ...manifest.decisions, ...Object.fromEntries(decisions) };
        const { batch } = await import(new URL("../scripts/lib/batch.mjs", import.meta.url).href);
        const preview = await batch("preview", options.root, manifest);
        for (const card of preview.analysis.cards) scopes.add(card.scope);
        options.notice(
          stripVTControlCharacters(JSON.stringify({ blocks: preview.blocks, cards: preview.analysis.cards })),
        );
      } catch {
        options.notice("无法读取清单或项目");
      }
      continue;
    }
    if (question.startsWith("/decide ")) {
      const match = question.match(/^\/decide ([a-f0-9]{64}) (change|keep|defer) (.+)$/);
      if (match && scopes.has(match[1]) && match[3].trim()) {
        decisions.set(match[1], { choice: match[2], reason: match[3] });
        options.notice("已更新本次语义决定，未授权写入。");
      } else options.notice("请先 /review 并使用对应的范围、选项和理由。");
      continue;
    }
    if (question === "/decisions") {
      options.notice(stripVTControlCharacters(JSON.stringify(Object.fromEntries(decisions))));
      continue;
    }
    const request = question.match(/^\/execute (apply|verify|delete) (.+)$/);
    if (question.startsWith("/") && !request) {
      options.notice("无法识别该命令或缺少参数，未发送给模型。输入 /help 查看帮助。");
      continue;
    }
    let result: Result;
    try {
      result = await askAgent({
        ...options,
        execute: request?.[1],
        question: request?.[2] ?? question,
        session,
        pageSession: grant ? undefined : pageSession,
        [sourcePermission]: grant,
        history: grant ? sourceHistory : history,
        decisions,
        scopes,
        selection,
        endpoint: auth.url,
      });
    } catch (error) {
      if (
        error instanceof CliError &&
        [
          "denied",
          "stale",
          "location",
          "question",
          "budget",
          "timeout",
          "network",
          "limit",
          "response",
          "service",
          "invalid",
          "auth",
        ].includes(error.code)
      ) {
        options.notice(error.message + " 本轮已停止，可以继续提问。");
        continue;
      }
      if (!(error instanceof CliError) || error.code !== "tools") throw error;
      options.notice("本轮未收到符合要求的工具调用，无法给出调查结论。请换个问法。\n" + help);
      continue;
    }
    if (result.trace) {
      const token = result.trace.evidence
        .find((r) => r.relation === "优先")
        ?.value.match(/var\(\s*(--[\w-]+)/)?.[1];
      selection = token
        ? {
            token,
            property: result.trace.evidence.find((e) => e.relation === "优先")?.prop,
            at: result.trace.location,
            digest: fingerprint(result.trace.evidence),
          }
        : undefined;
    }
    if (!grant) {
      for (const row of result.observations ?? []) {
        if (row.progress && (!row.interactions || row.includeOverview)) pageSession.progress = row.progress;
      }
    }
    display(result);
    if (grant) {
      if (result.observations?.some((o) => o.tool === "read_file")) {
        sourceHistory.push(
          { role: "user", content: question },
          {
            role: "assistant",
            content:
              "Prior static analysis only. Re-read sources for current citations. " +
              result.message.slice(0, 1000),
          },
        );
        if (sourceHistory.length > 4) sourceHistory.splice(0, 2);
      }
      continue;
    }
    if (result.status === "unsupported" || result.status === "needs-location") continue;
    const topic = [
      ...new Set([
        ...(result.trace ? ["trace_color"] : []),
        ...(result.observations?.map((o) => o.tool) ?? []),
      ]),
    ].join(",");
    history.push(
      { role: "user", content: question.replace(/\S+\.[jt]sx:\d+/gi, "[selected element]") },
      { role: "assistant", content: topic + " " + result.status },
    );
    if (history.length > 48) history.splice(0, 2);
    await flush();
  }
}
