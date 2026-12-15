import { discovery, type SearchMode } from "./discovery.js";
import { parallelReads } from "./scheduler.js";
import { readFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { authorize, type Connection } from "./connect.js";
import { CliError, type Message, type Provider } from "./provider.js";
import { executeTool, parseTarget, summarizeTrace, type Trace } from "./tools.js";

import { compactTranscript, compactExcerpts, recall, explain, facts, redactSnippet } from "./context.js";
import { Task, fingerprint, operations, type Call, type Operation } from "./task.js";
import { gapLines, describePages, knowledgeReport, pageId, type PageNote } from "./product.js";
import { SourceReview, sourceTools } from "./source.js";
import { Workspace, safeScope } from "./workspace.js";
import { registry, domains, type Args } from "./registry.js";
import { projectMemory, type Selection } from "./memory.js";
import { budgetProvider, type Scope, type Observation, type PageProgress } from "./survey.js";

const sourcePermission = Symbol("session-only source permission");
type Investigation = Connection &
  Scope & {
    history?: Message[];
    pageSession?: { shown?: Set<string>; progress?: PageProgress; parseCache: Map<string, unknown> };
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

async function loadInstructions(domain: "source-summary" | "trace-color" | "runtime" | "source") {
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
    ws.scope === "." &&
    options.approve &&
    !/只读|只看|只查|仅看|仅预览|只预览|不(?:要|允许|能)?(?:写|改|修改|执行|动|删|清理)|禁止(?:修改|写入|执行|删除|清理)|read.only|do not (?:write|edit|change|apply|delete|remove)|preview only|dry.run/i.test(
      question,
    )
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
        if (o.tool === "map" || o.tool === "design" || o.tool === "list_directory") return o.message;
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
        if (o.tool === "consumers") return o.message;
        if (trace && ["locate", "select"].includes(o.tool)) return "";
        if (o.tool === "read" || o.tool === "read_file") {
          for (const hit of o.evidence) readFiles.add((hit as { file: string }).file);
          readLines += o.evidence.length;
          return "";
        }
        if (["locate", "select", ...discovery].includes(o.tool)) {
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
  type Request = { call: Call; args: Args };
  const pending: Request[] = [];
  const search = (name: string, args: Args) =>
    ws.search(String(args.query), Number(args.page), name as SearchMode, args.handle as string | undefined);
  async function runDomain(name: string) {
    const { investigate: domain } = await import(
      new URL("../scripts/lib/investigate.mjs", import.meta.url).href
    );

    if (ws.scope !== "." && ["changes", "sweep", "recon"].includes(name)) throw new CliError("denied");
    const scoped = ws.scope !== ".";
    const terms =
      question.match(
        /--[a-zA-Z0-9_-]+|primary|secondary|disabled|hover|字体|字号|间距|圆角|阴影|透明度|动效|描边|模糊/gi,
      ) ?? [];
    return (await domain(scoped ? await ws.resolve(ws.scope) : ws.root, name, {
      ...(scoped ? { scope: "." } : options),
      signal,
      ...(name === "design"
        ? { spec: options.spec, designFilter: terms.length === 1 ? terms[0] : undefined }
        : {}),
      parseCache: options.pageSession?.parseCache,
      completed: options.pageSession?.progress?.completed,
      shown: options.pageSession?.shown,
      interactions:
        /弹窗|右键|权限|浮层|隐藏交互|隐藏状态|下拉菜单|提示框|消息提示|空状态|加载中|加载失败|异常状态|懒加载|禁用|context menu|permission|dialog|loading|empty state/i.test(
          question,
        ),
      includeOverview: /梳理|理解产品|产品结构|页面结构|overview/i.test(question),
    })) as Observation;
  }
  const inFlight = new Map<string, Promise<Observation>>();
  async function prepare({ call: { name }, args }: Request) {
    if (review) {
      if (name === "read_file") return { source: await ws.lookup(String(args.handle)) };
      return { reviewed: await review.inspect(name, args) };
    }
    if (name === "read") return { window: await ws.lines(String(args.handle), Number(args.page)) };
    if (discovery.some((tool) => tool === name)) return { search: await search(name, args) };
    if (Object.hasOwn(domains, name)) {
      if (!inFlight.has(name)) inFlight.set(name, runDomain(name));
      try {
        return { domain: await inFlight.get(name)! };
      } catch {
        signal.throwIfAborted();
        return { unavailable: true };
      }
    }
    if (name === "git_status" || name === "git_diff") {
      try {
        if (name === "git_status") return { files: await ws.gitStatus() };
        return { diff: await ws.gitDiff(args.area === "staged", Number(args.page)) };
      } catch {
        signal.throwIfAborted();
        return { unavailable: true };
      }
    }
    return {};
  }
  let prepared: Awaited<ReturnType<typeof prepare>>[] = [];
  let groupProgress = false;
  const excerpts: { file: string; lines: string[] }[] = [];
  let citationRetry = false;
  let rangeRetry = false;
  let patternRetry = false;
  for (let round = 0; round <= task.limit; round++) {
    signal.throwIfAborted();
    if (!pending.length) {
      let reply;
      const summarizing =
        !!review &&
        observations.some((o) => o.tool === "read_file" && o.counts.lines) &&
        (citationRetry ||
          round >= limit - 1 ||
          provider.remaining <=
            Math.max(1024, Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 3) * 2) ||
          provider.spent >= (options.maxTokens ?? 16000) * 0.5);
      try {
        // At the budget boundary give the writer only already disclosed
        // lines. Replaying a tool transcript with tools disabled can prompt
        // providers to emit another call as prose instead of citing sources.
        const input: Message[] = summarizing
          ? [
              { role: "system", content: await loadInstructions("source-summary") },
              {
                role: "user",
                content: JSON.stringify({
                  question,
                  previous,
                  ...compactExcerpts(excerpts, provider.remaining),
                }),
              },
            ]
          : compactTranscript(messages, provider.remaining);
        reply = await provider.generate(
          {
            model,
            messages: input,
            tools: summarizing ? [] : tools.definitions(),
            parallel: !initial && !action && !summarizing,
          },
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
          if (
            !patternRetry &&
            round < limit - 1 &&
            ["regex", "glob"].includes(call.name) &&
            tools.definitions().some((t) => t.name === call.name)
          ) {
            patternRetry = true;
            const feedback = {
              error:
                "Expected a valid RE2 pattern or relative glob in query and a zero-based numeric page. Retry with a new ID or use literal search.",
            };
            task.record(call, {}, fingerprint(feedback), "partial", feedback);
            messages.push(...(reply.reasoning ?? []), call, {
              role: "result",
              id: call.id,
              output: JSON.stringify(feedback),
            });
            break;
          }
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
        if (
          typeof args.handle === "string" &&
          (!ws.hasHandle(args.handle) || (review && !review.canRead(args.handle)))
        )
          return rejectCall(grouped ? invalidGroup : call.name + " 引用了本轮未返回的源码位置。");
        if (typeof args.query === "string" && !args.query.trim() && call.name !== "files")
          return rejectCall(grouped ? invalidGroup : call.name + " 缺少有效的搜索内容。");
        pending.push({ call, args });
      }
      if (!pending.length) continue;
      if (grouped || ["git_status", "git_diff"].includes(pending[0].call.name)) {
        inFlight.clear();
        prepared = await parallelReads(pending, prepare, signal);
      }
      messages.push(...(reply.reasoning ?? []), ...reply.calls);
    }
    const { call, args } = pending.shift()!;
    const readyRead = prepared.shift();
    const name = call.name;
    if (name !== "read") options.notice("正在执行 " + name + "…");
    let result: Observation | undefined;
    let summary: Record<string, unknown> = {};
    if (readyRead?.unavailable) {
      result = {
        tool: name,
        status: "blocked",
        message: "无法在当前范围读取，请核对项目与工具输入。",
        counts: {},
        evidence: [],
        omitted: 0,
      };
    } else if (review) {
      ({ result, summary } = readyRead?.reviewed ?? (await review.inspect(name, args, readyRead?.source)));
    } else if (name === "task_list") {
      const list = task.list();
      summary = { ...list, remainingTokens: provider.remaining };
      result = {
        tool: name,
        status: "static",
        message:
          "计划 " +
          list.steps.map((s) => s.operation).join(" → ") +
          "。待核实 " +
          (list.gaps.join("、") || "暂无记录"),
        counts: { steps: list.steps.length, remaining: list.remaining },
        evidence: [],
        omitted: 0,
      };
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
      proposal = undefined;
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
      if (name === "preview") proposal = undefined;
      const token = args.token === "current" ? selection?.token : String(args.token);
      if (
        (name === "preview" && ws.scope !== ".") ||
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
        const { tokenImpact, formatImpact } = await import(
          new URL("../scripts/lib/token-impact.mjs", import.meta.url).href
        );
        try {
          const names = question.match(/--[\w-]+/g) ?? [];
          const to = names.length === 2 && names[0] === token && names[1] !== token ? names[1] : undefined;
          const report = await tokenImpact(await ws.resolve(ws.scope), token, {
            spec: options.spec,
            signal,
            partialScope: ws.scope !== ".",
            to,
          });
          const rows = [...report.paths, ...report.unowned, ...report.gaps];
          summary = { decision: report.decision, comparison: report.comparison?.decision };
          result = {
            tool: name,
            status:
              report.counts.gaps || report.counts.unowned || report.counts.exclusions || !report.counts.usages
                ? "partial"
                : "static",
            message: formatImpact(report),
            counts: report.counts,
            evidence: rows.slice(0, 50),
            omitted: Math.max(0, rows.length - 50),
          };
        } catch {
          signal.throwIfAborted();
          return need("无法完成反查，请核对调查范围和源码版本。");
        }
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
      try {
        result = readyRead?.domain ?? (await runDomain(name));
        result = structuredClone(result);
        if (name === "design" && result.design) summary = result.design;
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
    } else if (name === "git_diff") {
      const { rows, more } = readyRead?.diff ?? (await ws.gitDiff(args.area === "staged", Number(args.page)));
      const totals = rows.reduce(
        (sum, r) => ({ added: sum.added + (r.added ?? 0), removed: sum.removed + (r.removed ?? 0) }),
        { added: 0, removed: 0 },
      );
      result = {
        tool: name,
        status: more ? "partial" : "static",
        message: args.area === "staged" ? "已暂存源码差异" : "未暂存源码差异",
        counts: { files: rows.length, ...totals },
        evidence: rows,
        omitted: Number(more),
      };
      summary = { area: args.area, more, changes: rows.map(({ added, removed }) => ({ added, removed })) };
    } else if (name === "git_status") {
      const files = readyRead?.files ?? (await ws.gitStatus());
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
      if (name !== "locate" && name !== "read" && !discovery.some((tool) => tool === name))
        throw new CliError("denied");
      const window =
        name === "read"
          ? readyRead?.window
            ? ws.consume(readyRead.window)
            : await ws.readWindow(String(args.handle), Number(args.page))
          : (readyRead?.search ?? (await search(name, args)));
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
    const local =
      name === "task_list"
        ? { revision: summary.revision, receipts: summary.receipts }
        : (result ?? (name === "trace_color" ? trace : undefined) ?? summary);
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
        const numbered = lines.map(
          (l) => "[" + evidence + ":" + l.line + "] " + l.text + (l.truncated ? "…" : ""),
        );
        summary.lines = numbered;
        if (numbered.length) excerpts.push({ file: String(summary.file), lines: numbered });
      }
    }
    receipts.set(evidence, claims);
    summary.claims = Object.keys(claims).map((key) => evidence + "." + key);
    if (name === "trace_color" && trace && summary.evidence) {
      const rows = summarizeTrace(trace).evidence;
      summary.finalReply = { focus: "source", evidence: rows.map((row) => row.id) };
    } else if (["map", "design", "init", "consumers", "read"].includes(name)) {
      summary.finalReply = "DONE";
    }
    if (result) {
      if (["map", "design", "consumers"].includes(name) && result.status !== "blocked") {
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
    const meter = budgetProvider(
      provider,
      options.maxTokens ?? 16000,
      !options.session,
      options.maxUSD,
      options.maxTokens !== undefined,
    );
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
  const shown = new Set<string>();
  const pageSession: NonNullable<Investigation["pageSession"]> = { parseCache: new Map(), shown };
  function markShown(row: Observation) {
    for (const key of row.shown ?? []) shown.add(key);
  }
  const history: Message[] = [];
  let selection: Selection | undefined;
  // Notes remain local and never authorize a read, a write or model context.
  let notes: PageNote[] = [];
  let lastTask: Result["task"];
  const viewed = new Map<string, string>();
  const tokenChecks = new Map<string, { token: string; revision: string; lines: string[] }>();
  const verified = new Map<string, { revision: string; checklist: NonNullable<Observation["checklist"]> }>();
  async function surveyBatch(advance: boolean, filter?: string, displayMap = true, gapsOnly = false) {
    const { investigate: domain } = await import(
      new URL("../scripts/lib/investigate.mjs", import.meta.url).href
    );
    const ws = await Workspace.open(options.root, scope, options.signal ?? new AbortController().signal);
    if ((await ws.resolve(scope)) !== directory) throw new CliError("stale");
    const row: Observation = await domain(directory, "map", {
      advance: true,
      gapsOnly,
      knowledge: filter !== undefined,
      allowed: (file: string) => {
        try {
          return !!safeScope(file);
        } catch {
          return false;
        }
      },
      shown,
      completed: pageSession.progress?.completed,
      parseCache: pageSession.parseCache,
    });
    if (!row.progress) throw new CliError("stale");
    if (gapsOnly) row.message = ["静态缺口 " + row.counts.gaps + " 处", ...gapLines(row, scope)].join("\n");
    else if (advance && row.progress.completed.length < row.progress.total) await describePages(ws, row);
    else row.message = progressText(row.progress);
    if (displayMap && row.knowledge)
      for (const page of row.knowledge) {
        const id = pageId(page.entry),
          result = verified.get(id);
        if (result?.revision === page.revision) page.checklist = result.checklist;
        else if (result) {
          verified.delete(id);
          tokenChecks.delete(id);
          row.message += "\n页面已变化，实景记录已停用。";
        }
      }
    if (filter !== undefined && displayMap)
      row.message += "\n" + knowledgeReport(row, scope, filter, notes, viewed);
    if (row.progress.invalidated) {
      history.length = 0;
      selection = undefined;
    }
    markShown(row);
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
    notes = await memory.notes();
    for (const key of await memory.shown()) shown.add(key);
    try {
      history.push(...(await memory.resume()));
      selection = await memory.selection();
    } catch (error) {
      if (
        !(error instanceof CliError) ||
        error.code !== "stale" ||
        (!pageSession.progress && !shown.size && !notes.length)
      )
        throw error;
      history.length = 0;
      options.notice("项目已变化，原对话与选中目标未恢复。正在重新核对页面及依赖。");
    }
    if (pageSession.progress) options.notice((await surveyBatch(false)).message);
  }
  let remember = !!options.remember;
  let grant: Investigation[typeof sourcePermission];
  const sourceHistory: Message[] = [];
  const revoke = () => {
    lastTask = undefined;
    grant = undefined;
    sourceHistory.length = 0;
  };
  let scopes = new Set<string>();
  const decisions = new Map<string, { choice: string; reason: string }>();
  const clearDecisions = () => {
    pageSession.progress = undefined;
    lastTask = undefined;
    pageSession.parseCache.clear();
    shown.clear();
    notes = [];
    viewed.clear();
    verified.clear();
    tokenChecks.clear();
    revoke();
    scopes.clear();
    decisions.clear();
    selection = undefined;
  };
  const flush = async () => {
    if (remember) await memory.save(history, selection, pageSession.progress, notes, [...shown]);
  };
  const help =
    "可以输入「分析项目页面和依赖」或「调查主题和样式约定」。/token --变量名 反查使用路径，/asset inspect 名称 调查废弃资产，/migrate preview --旧变量 --新变量 --url 本机地址 预览迁移，/components [组件名] [来源文件] 调查样式所有权，/design [关键词] 查看设计系统，/knowledge 查看页面地图，/verify-page 页面ID 清单.json 本地验证，/note 页面、功能或状态ID 说明 添加本地备注，/progress 查看进度，/tasks 查看上轮计划与回执，/gaps 继续查看缺口，/next 继续，/pause 保存退出，/source 授权源码调查，/revoke 撤销，/usage 查看用量，/exit 退出。";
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
    if (/^\/asset(?:\s|$)/.test(question)) {
      if (scope !== "." || grant) {
        options.notice("资产清理调查需要完整项目范围的匿名会话，未扩大范围。");
        continue;
      }
      try {
        const { assetCommand } = await import(
          new URL("../scripts/lib/asset-command.mjs", import.meta.url).href
        );
        const result = await assetCommand(directory, question.split(/\s+/).slice(1), {
          approve: options.approve,
          signal: options.signal,
          home: deps?.home,
        });
        options.notice(stripVTControlCharacters(JSON.stringify(result, null, 2)));
        if (["deleted", "restored", "recovery-required"].includes(result.status)) {
          selection = undefined;
          history.length = 0;
          verified.clear();
          tokenChecks.clear();
          pageSession.progress = undefined;
          pageSession.parseCache.clear();
          scopes.clear();
          decisions.clear();
        }
      } catch {
        options.notice(
          "操作已停止。请核对项目、授权和备份。用法 /asset inspect 名称、/asset delete 名称 --plan 预览指纹、/asset status|restore 备份号。",
        );
      }
      continue;
    }
    if (/^\/migrate(?:\s|$)/.test(question)) {
      if (scope !== "." || grant) {
        options.notice("迁移需要完整项目范围的匿名会话。源码调查权限仅用于只读调查。");
        continue;
      }
      try {
        const { migration } = await import(new URL("../scripts/lib/migration.mjs", import.meta.url).href);
        const result = await migration(directory, question.split(/\s+/).slice(1), {
          approve: options.approve,
          signal: options.signal,
          home: deps?.home,
        });
        options.notice(stripVTControlCharacters(JSON.stringify(result, null, 2)));
        if (result.action === "apply" && result.status !== "blocked") {
          selection = undefined;
          history.length = 0;
          pageSession.progress = undefined;
          pageSession.parseCache.clear();
          verified.clear();
          tokenChecks.clear();
          scopes.clear();
          decisions.clear();
        }
      } catch {
        options.notice(
          "用法 /migrate preview|verify|apply --旧变量 --新变量 --url 本机地址 [--only 1,3] [--plan 预览指纹]。请核对参数和项目状态。",
        );
      }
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
      await memory.save(history, selection, pageSession.progress, notes, [...shown]);
      options.notice("已保存普通会话和页面进度。用相同项目、范围和服务端点加 --resume 恢复。");
      break;
    }
    if (/^\/verify-page(?:\s|$)/.test(question)) {
      const match = question.match(/^\/verify-page ([a-f0-9]{16}) (.+\.json)$/);
      if (grant || !match || !viewed.has(match[1])) {
        options.notice("请在匿名模式先用 /knowledge 查看页面，再输入 /verify-page 页面ID 范围内清单.json。");
        continue;
      }
      const [, id, file] = match;
      try {
        const { projectJson } = await import(new URL("../scripts/lib/investigate.mjs", import.meta.url).href);
        const { pagePlan, verifyPage } = await import(
          new URL("../scripts/lib/page-verification.mjs", import.meta.url).href
        );
        const current = async () =>
          (await surveyBatch(false, id, false)).knowledge?.find((p) => pageId(p.entry) === id);
        const page = await current();
        if (!page || page.revision !== viewed.get(id)) throw new CliError("stale");
        const manifest = await projectJson(directory, safeScope(file));
        const impactForPage = async () => {
          if (manifest.token === undefined) return;
          const { tokenImpact } = await import(
            new URL("../scripts/lib/token-impact.mjs", import.meta.url).href
          );
          return tokenImpact(directory, manifest.token, {
            spec: options.spec,
            partialScope: scope !== ".",
            signal: options.signal,
          });
        };
        const impact = await impactForPage();
        const plan = pagePlan(page, manifest, impact);
        options.notice(
          stripVTControlCharacters(
            "本地验证 " +
              page.entry +
              " · 仅允许同源 GET/HEAD，操作可能影响本地页面。请核对网址、角色、数据、步骤和不适用依据。\n" +
              (impact ? "将仅在临时浏览器中替换 " + impact.token + " 以验证绑定。\n" : "") +
              JSON.stringify(manifest.cases, null, 2),
          ),
        );
        if (
          (
            await options.prompt("输入 VERIFY 执行本次清单，其他输入取消 › ", false, options.signal)
          ).trim() !== "VERIFY"
        ) {
          options.notice("已取消本次页面验证。");
          continue;
        }
        const result = await verifyPage(page, plan, options.signal);
        if ((await current())?.revision !== page.revision) throw new CliError("stale");
        if (impact && (await impactForPage()).revision !== impact.revision) throw new CliError("stale");
        tokenChecks.delete(id);
        if (impact)
          tokenChecks.set(id, {
            token: impact.token,
            revision: impact.revision,
            lines: result.checklist
              .filter((r: { detail?: string }) => r.detail?.includes(impact.token + " · "))
              .map((r: { detail: string; state: string }) => r.state + " · " + r.detail),
          });
        verified.set(id, { revision: page.revision, checklist: result.checklist });
        options.notice((await surveyBatch(false, id)).message);
      } catch {
        options.signal?.throwIfAborted();
        options.notice(
          "页面或清单无效、版本变化或浏览器不可用。请核对 /knowledge、清单和 Playwright，本次未采纳结果。",
        );
      }
      continue;
    }
    if (/^\/note(?:\s|$)/.test(question)) {
      const match = question.match(/^\/note ([a-f0-9]{16}) ([^\x00-\x1f]{1,300})$/);
      if (grant || !match || !viewed.has(match[1])) {
        options.notice(
          "请在匿名模式用 /knowledge 查看页面，再用 /note 页面、功能或状态ID 说明（最多 300 字）。",
        );
        continue;
      }
      const [, id, note] = match;
      let row: Observation;
      try {
        row = await surveyBatch(false, id, false);
      } catch {
        options.signal?.throwIfAborted();
        options.notice("无法重新核对页面，未更改备注。");
        continue;
      }
      const page = row.knowledge?.find((p) => pageId(p.entry) === id);
      const features = row.knowledge?.flatMap((p) => p.features) ?? [];
      const feature =
        features.find((f) => f.id === id) ?? features.flatMap((f) => f.variants).find((v) => v.id === id);
      const revision = feature?.revision ?? page?.revision;
      if (!revision || revision !== viewed.get(id)) {
        options.notice("页面证据已变化，请重新 /knowledge 核对后再记录。");
        continue;
      }
      const others = notes.filter((n) => n.id !== id);
      if (others.length >= 500) {
        options.notice("本地备注已达 500 条。");
        continue;
      }
      notes = [...others, { id, revision, note, parts: feature?.parts }];
      await flush();
      options.notice(remember ? "已保存本地备注。" : "已记录到本次会话，/save 或 /pause 后可恢复。");
      continue;
    }
    const knowledge = question.match(/^\/knowledge(?:\s+(.+))?$/);
    const pendingPages =
      pageSession.progress && pageSession.progress.completed.length < pageSession.progress.total;
    const last = history.at(-1);
    const followingMap =
      !last || (last.role === "assistant" && last.content.split(" ")[0].split(",").includes("map"));
    if (
      knowledge ||
      question === "/gaps" ||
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
          true,
          question === "/gaps",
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
    if (/^\/token(?:\s|$)/.test(question)) {
      const match = question.match(/^\/token\s+(--[\w-]+)(?:\s+--to\s+(--[\w-]+))?$/);
      if (!match) {
        options.notice("用法 /token --变量名 [--to --目标变量]");
        continue;
      }
      try {
        if ((await workspace.resolve(scope)) !== directory) throw new CliError("stale");
        const { tokenImpact, formatImpact } = await import(
          new URL("../scripts/lib/token-impact.mjs", import.meta.url).href
        );
        const report = await tokenImpact(directory, match[1], {
          spec: options.spec,
          partialScope: scope !== ".",
          to: match[2],
          signal: options.signal,
        });
        options.notice(formatImpact(report));
        for (const [id, check] of tokenChecks)
          if (check.token === report.token) {
            if (check.revision !== report.revision) {
              tokenChecks.delete(id);
              verified.delete(id);
              options.notice("来源已变化，旧 Token 实景证据已停用。");
            } else options.notice(stripVTControlCharacters(["本次会话实景回执", ...check.lines].join("\n")));
          }
      } catch {
        options.signal?.throwIfAborted();
        options.notice("无法反查，请核对变量名、调查范围和源码版本。");
      }
      continue;
    }
    if (/^\/components(?:\s|$)/.test(question)) {
      try {
        if ((await workspace.resolve(scope)) !== directory) throw new CliError("stale");
        const [, name, ...source] = question.trim().split(/\s+/);
        const { componentReport, formatComponents } = await import(
          new URL("../scripts/lib/component-ownership.mjs", import.meta.url).href
        );
        const report = await componentReport(directory, {
          signal: options.signal, name, owner: source.length ? source.join(" ") : undefined,
        });
        options.notice(formatComponents(report));
      } catch {
        options.signal?.throwIfAborted();
        options.notice("请检查组件名称、范围和来源文件。");
      }
      continue;
    }
    const design = question.match(/^\/design(?:\s+(.+))?$/);
    if (design) {
      try {
        if ((await workspace.resolve(scope)) !== directory) throw new CliError("stale");
        const { designSystem, formatDesign } = await import(
          new URL("../scripts/lib/design.mjs", import.meta.url).href
        );
        const report = await designSystem(directory, {
          signal: options.signal,
          spec: options.spec,
        });
        options.notice(formatDesign(report, design[1]));
      } catch {
        options.signal?.throwIfAborted();
        options.notice("无法核对设计系统，请检查调查范围和规范文件。");
      }
      continue;
    }
    if (question === "/tasks") {
      if (!lastTask) options.notice("暂无本次会话的任务记录。");
      else
        options.notice(
          [
            "计划 " + (lastTask.plans.at(-1)?.join(" → ") || "未设置"),
            ...lastTask.steps.map((s) => s.evidence + " · " + s.tool + " · " + s.status),
            "工具缺口 " + (lastTask.gaps.join("、") || "无"),
            "工具步数 " + lastTask.budget.attempted + "/" + lastTask.budget.limit + " · " + lastTask.stop,
          ].join("\n"),
        );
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
      lastTask = undefined;
      history.splice(-2);
      pageSession.progress = undefined;
      shown.clear();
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
        markShown(row);
        if (row.progress && (!row.interactions || row.includeOverview)) pageSession.progress = row.progress;
      }
    }
    lastTask = result.task;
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
