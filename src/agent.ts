import { readFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { authorize, type Connection } from "./connect.js";
import { CliError, type Message, type Provider } from "./provider.js";
import { executeTool, parseTarget, summarizeTrace, toolDefinitions, type Trace } from "./tools.js";

import { projectMemory } from "./memory.js";
import { budgetProvider, survey, type Scope, type Observation } from "./survey.js";

type Investigation = Connection & Scope & {
  history?: Message[];
  session?: { model: string; provider: Provider };
  root: string;
  question: string;
  at?: string;
  timeoutMs?: number;
};
type Focus = "source" | "cascade" | "theme";
type Result = {
  schema: "governui.ask/1";
  usage?: ReturnType<typeof budgetProvider>["usage"];
  observations?: Observation[];
  status: "blocked" | "static" | "partial" | "needs-location" | "unsupported";
  message: string;
  trace?: Trace;
  focus?: Focus;
  warning?: string;
};
const schema = "governui.ask/1";
const clarify = "请指定唯一的 JSX/TSX 元素位置，例如 packages/ui/Button.tsx:4。";
const limit = 4;

async function loadInstructions(domain: "trace-color") {
  const files = ["system", domain];
  return (await Promise.all(files.map(name =>
    readFile(new URL(`../prompts/${name}.md`, import.meta.url), "utf8")))).join("\n");
}

function questionText(question: string) {
  const text = question.trim();
  if (!text || text.length > 2000 || /sk-[a-z0-9_-]{8,}|bearer\s+\S+|-----BEGIN .*PRIVATE KEY|(?:api[_-]?key|password|secret)\s*[:=]/i.test(text) ||
      (process.env.OPENAI_API_KEY && text.includes(process.env.OPENAI_API_KEY))) throw new CliError("question");
  return text;
}

// Models can select a supported explanation. They cannot introduce claims or citations.
function selectFocus(text: string, trace: Trace): Focus | undefined {
  let answer;
  try { answer = JSON.parse(text); } catch { return; }
  if (!answer || !["source", "cascade", "theme"].includes(answer.focus) || !Array.isArray(answer.evidence)) return;
  const rows = summarizeTrace(trace).evidence;
  const ids = new Set(answer.evidence);
  if (answer.evidence.some((id: unknown) => !Number.isInteger(id) || !rows.some(r => r.id === id))) return;
  const selected = rows.filter(r => ids.has(r.id));
  if (rows.length && !selected.some(r => r.role === "winner")) return;
  if (answer.focus === "cascade" && !selected.some(r => r.role === "overridden")) return;
  if (answer.focus === "theme" && !selected.some(r => r.role === "binding")) return;
  return answer.focus;
}

function complete(trace: Trace, focus?: Focus, warning?: string): Result {
  const [winner] = trace.evidence;
  const extra = focus === "cascade" ? " 已按 !important、类选择器数量和声明顺序比较优先级。" :
    focus === "theme" ? " 变量定义是主题候选，实际取值还需核对继承范围。" : "";
  return {
    schema, status: trace.status, focus, warning,
    message: winner ? trace.conclusion + extra : trace.conclusion,
    trace,
  };
}

async function investigate(options: Investigation, model: string, provider: Provider, signal: AbortSignal,
  question: string, initial: string): Promise<Result> {
  const messages: Message[] = [
    { role: "system", content: await loadInstructions("trace-color") },
    ...(options.history ?? []), { role: "user", content: question },
  ];
  const ids = new Set<string>();
  let target = parseTarget(initial);
  let trace: Trace | undefined;
  for (let round = 0; round < limit; round++) {
    signal.throwIfAborted();
    const reply = await provider.generate({ model, messages: [...messages], tools: toolDefinitions() }, signal);
    signal.throwIfAborted();
    if (!reply.calls.length) {
      if (!trace) {
        if (reply.text.trim() === "UNSUPPORTED") return { schema, status: "unsupported", message: "当前仅支持追踪文字、背景或边框颜色的来源。" };
        throw new CliError("tools");
      }
      const focus = selectFocus(reply.text, trace);
      return complete(trace, focus, focus ? undefined : "模型未给出有效证据编号，仅展示本地调查结果。");
    }
    const [call] = reply.calls;
    if (reply.calls.length !== 1 || !/^[\w-]{1,128}$/.test(call.id) || ids.has(call.id)) throw new CliError("denied");
    if (trace) throw new CliError("budget");
    ids.add(call.id);
    options.notice("正在追踪所选元素与直接导入的 CSS…");
    const result = await executeTool(call.name, call.arguments, options.root, target, signal);
    signal.throwIfAborted();
    messages.push(...(reply.reasoning ?? []), call, {
      role: "result", id: call.id, output: JSON.stringify(summarizeTrace(result)),
    });
    if (result.needsLocation) {
      if (!options.prompt || round >= limit - 2) return { schema, status: "needs-location", message: clarify };
      const next = await options.prompt(clarify + " ", false, signal);
      if (!next) throw new CliError("cancelled");
      target = parseTarget(next);
      messages.push({ role: "user", content: "I selected a different location locally. Retry the same property." });
    } else trace = result;
  }
  throw new CliError("budget");
}

export async function askAgent(options: Investigation, deps?: Parameters<typeof authorize>[2]): Promise<Result> {
  if (options.signal?.aborted) throw new CliError("cancelled");
  const input = questionText(options.question);
  const mentions = [...input.matchAll(/[^\s，。？！、"'`<>]+\.[jt]sx:\d+/gi)];
  const inline = mentions.length === 1 ? mentions[0][0] : undefined;
  const local = options.at || mentions.length || /按钮.*色|文字颜色|边框色|背景色|button.*colou?r/i.test(input);
  const at = options.at ?? inline ?? (local ? await options.prompt?.(clarify + " ", false, options.signal) : undefined);
  const question = mentions.reduce((text, [ref]) => text.replace(ref, "[selected element]"), input);
  if (local && !at) return { schema, status: "needs-location", message: clarify };
  if (at) parseTarget(at);
  const { model, provider } = options.session ?? await authorize(options, "trace", deps);
  const controller = new AbortController();
  const stop = () => controller.abort(new CliError("cancelled"));
  if (options.signal?.aborted) stop();
  options.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => controller.abort(new CliError("budget")), options.timeoutMs ?? 60000);
  try {
    const meter=budgetProvider(provider,16000,!options.session);
    const result = !at ? await survey(options,model,meter,controller.signal,question)
      : await investigate(options,model,meter,controller.signal,question,at);
    return {...result,usage:meter.usage};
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
    ...trace.evidence.map(e => `${e.file}:${e.line}  ${e.selector}  ${e.prop}: ${e.value}${e.important ? " !important" : ""}（${e.relation}）`),
    trace.impact, ...trace.limitations, result.warning,
  ];
  return stripVTControlCharacters(lines.filter(Boolean).join("\n"));
}

export async function chat(options: Connection & Scope & { remember?:boolean; resume?:boolean; prompt: NonNullable<Connection["prompt"]> },
  display: (result: Result) => void, deps?: Parameters<typeof authorize>[2]) {
  const auth = await authorize(options, "trace", deps);
  const session = { model: auth.model, provider: budgetProvider(auth.provider, 48000) };
  const memory = await projectMemory(options.root,auth.url,deps?.home);
  const history: Message[] = options.resume ? await memory.resume() : [];
  let remember = !!options.remember;
  let scopes = new Set<string>();
  const decisions = new Map<string,{choice:string;reason:string}>();
  const clearDecisions = () => { scopes.clear(); decisions.clear(); };
  const flush = async () => { if (remember) await memory.save(history); };
  const help = "可以输入「分析项目页面和依赖」或「调查主题和样式约定」。/usage 查看用量，/exit 退出。";
  const ready = stripVTControlCharacters(`只读会话已启动，当前项目为 ${options.root}。等待你的下一条指令。
${help}`);
  options.notice(ready);
  while (!options.signal?.aborted) {
    const question = (await options.prompt("govern-ui › ", false, options.signal)).trim();
    if (["/exit", "/quit"].includes(question)) break;
    if (!question) continue;
    if (/^(?:开始了吗|开始了没|启动了吗|在吗|你好|您好|hi|hello|ready|help|能做什么|你能做什么|\/help|\/status)[?？!！。]*$/i.test(question)) {
      options.notice(ready);
      continue;
    }
    if (question === "/reset") { history.length = 0; clearDecisions(); await flush(); continue; }
    if (question === "/forget") { history.length = 0; clearDecisions(); await memory.clear(); remember=false; continue; }
    if (question === "/usage") {options.notice(JSON.stringify(session.provider.usage)); continue;}
    if (question === "/history") { options.notice(stripVTControlCharacters(JSON.stringify(history))); continue; }
    if (question === "/undo") { history.splice(-2); await flush(); continue; }
    if (question === "/save") { remember=true; await flush(); continue; }
    // Keep local review evidence and semantic choices out of provider history.
    if (question.startsWith("/review ")) {
      scopes.clear();
      try {
        const manifest=JSON.parse(await readFile(question.slice(8).trim(),"utf8"));
        manifest.decisions={...manifest.decisions,...Object.fromEntries(decisions)};
        const {batch}=await import(new URL("../scripts/lib/batch.mjs",import.meta.url).href);
        const preview=await batch("preview",options.root,manifest);
        for (const card of preview.analysis.cards) scopes.add(card.scope);
        options.notice(stripVTControlCharacters(JSON.stringify({blocks:preview.blocks,cards:preview.analysis.cards})));
      } catch { options.notice("无法读取清单或项目"); }
      continue;
    }
    if (question.startsWith("/decide ")) {
      const match=question.match(/^\/decide ([a-f0-9]{64}) (change|keep|defer) (.+)$/);
      if (match && scopes.has(match[1]) && match[3].trim()) {
        decisions.set(match[1],{choice:match[2],reason:match[3]});
        options.notice("已更新本次语义决定，未授权写入。");
      } else options.notice("请先 /review 并使用对应的范围、选项和理由。");
      continue;
    }
    if (question==="/decisions") {
      options.notice(stripVTControlCharacters(JSON.stringify(Object.fromEntries(decisions))));
      continue;
    }
    let result: Result;
    try {
      result = await askAgent({ ...options, question, session, history });
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== "tools") throw error;
      options.notice("本轮未收到符合要求的工具调用，无法给出调查结论。请换个问法。\n" + help);
      continue;
    }
    display(result);
    if (result.status === "unsupported" || result.status === "needs-location") continue;
    const topic = result.observations?.map(o => o.tool).join(",") ?? "trace_color";
    history.push({ role: "user", content: question.replace(/\S+\.[jt]sx:\d+/gi, "[selected element]") },
      { role: "assistant", content: topic + " " + result.status });
    if (history.length > 6) history.splice(0, 2);
    await flush();
  }
}
