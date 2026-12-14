import { readFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { CliError, type Message, type Provider, type ModelRequest } from "./provider.js";

export type Scope = { root: string; scope?: string; base?: string; staged?: boolean; spec?: string; confirmed?: boolean; recon?: string };
export type Observation = {
  tool: string; status: "blocked" | "partial" | "static"; message: string;
  counts: Record<string, number>; evidence: unknown[]; omitted: number;
};
const names = {
  map: "Project routes, consumers, module candidates",
  changes: "Git diff, new and historical observations and shared impact",
  init: "Detect scope, theme and design Token candidates",
  recon: "Investigate the supplied annotated UI element scope",
  sweep: "Scan using the supplied confirmed specification",
};
const tools = Object.entries(names).map(([name, description]) => ({
  name, description, parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
}));

export function budgetProvider(provider: Provider, budget = 16000, retry = true) {
  let spent = 0, input = 0, output = 0, estimated = 0;
  return {
    get spent() { return spent; },
    get usage() {
      const priceIn=Number(process.env.GOVERN_UI_INPUT_USD_PER_MILLION);
      const priceOut=Number(process.env.GOVERN_UI_OUTPUT_USD_PER_MILLION);
      const usdEstimate = !estimated && [priceIn,priceOut].every(n=>Number.isFinite(n) && n>=0) ?
        (input*priceIn+output*priceOut)/1_000_000 : null;
      return {input,output,estimated,usdEstimate};
    },
    async generate(req: ModelRequest, signal?: AbortSignal) {
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        if (spent >= budget) throw new CliError("budget");
        try {
          const reply = await provider.generate(req, signal);
          if (reply.usage && [reply.usage.input,reply.usage.output].every(n=>Number.isSafeInteger(n) && n>=0)) {
            input+=reply.usage.input;
            output+=reply.usage.output;
          } else estimated+=Math.ceil(JSON.stringify([req, reply]).length / 2);
          spent=input+output+estimated;
          return reply;
        } catch (e) {
          if (!retry || attempt || !(e instanceof CliError) || e.code !== "service") throw e;
        }
      }
    },
  };
}

export async function survey(options: Scope & { notice: (text: string) => void; history?: Message[] },
  model: string, provider: Provider, signal: AbortSignal, question: string) {
  const { investigate } = await import(new URL("../scripts/lib/investigate.mjs", import.meta.url).href);
  const policy = await Promise.all(["system", "investigate"].map(file =>
    readFile(new URL(`../prompts/${file}.md`, import.meta.url), "utf8")));
  const messages: Message[] = [
    { role: "system", content: policy.join("\n") }, ...(options.history ?? []), { role: "user", content: question },
  ];
  const observations: Observation[] = [];
  const ids = new Set();
  const finish = (warning?: string) => {
    const status: Observation["status"] | "unsupported" = !observations.length ? "unsupported" : observations.some(r => r.status === "blocked") ? "blocked" :
      warning || observations.some(r => r.status === "partial") ? "partial" : "static";
    const message = observations.length ? observations.map(row => {
      const counts = Object.entries(row.counts).map(([k,v]) => k + "=" + v).join(" ");
      return [row.tool + " · " + row.message, counts, ...row.evidence.map(e => JSON.stringify(e)),
        row.omitted ? `另有 ${row.omitted} 项未展示` : ""].filter(Boolean).join("\n");
    }).join("\n") : "当前工具不支持该请求。";
    return { schema: "governui.ask/1" as const, status, observations,
      message: stripVTControlCharacters([message, warning].filter(Boolean).join("\n")) };
  };
  for (let round = 0; round < 5; round++) {
    signal.throwIfAborted();
    let reply;
    try {
      reply = await provider.generate({ model, messages: [...messages], tools }, signal);
    } catch (error) {
      if (observations.length && error instanceof CliError && !signal.aborted) return finish(error.message);
      throw error;
    }
    signal.throwIfAborted();
    if (!reply.calls.length) {
      if (!observations.length && reply.text.trim() !== "UNSUPPORTED") throw new CliError("tools");
      return finish();
    }
    const [call] = reply.calls;
    if (reply.calls.length !== 1 || !Object.hasOwn(names, call.name) || !/^\s*\{\s*\}\s*$/.test(call.arguments) ||
        !/^[\w-]{1,128}$/.test(call.id) || ids.has(call.id)) throw new CliError("denied");
    if (observations.some(o => o.tool === call.name)) return finish("重复调查无新进展，已停止。");
    ids.add(call.id);
    options.notice(`正在执行 ${call.name}…`);
    let result: Observation;
    try {
      result = await investigate(options.root, call.name, options);
    } catch {
      result = { tool: call.name, status: "blocked", message: "检查项目目录、范围或规范输入后重试", counts: {}, evidence: [], omitted: 0 };
    }
    observations.push(result);
    if (result.status === "blocked") return finish();
    messages.push(...(reply.reasoning ?? []), call, { role: "result", id: call.id,
      output: JSON.stringify({ status: result.status, counts: result.counts }) });
  }
  return finish("达到调用轮次上限。");
}
