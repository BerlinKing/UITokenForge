export type ReasoningItem = { role: "reasoning"; encrypted: string };

export type Message =
  | ReasoningItem
  | { role: "user" | "assistant" | "system"; content: string }
  | { role: "call"; id: string; name: string; arguments: string }
  | { role: "result"; id: string; output: string };

export interface ModelRequest {
  model: string;
  messages: Message[];
  tools: { name: string; description: string; parameters: Record<string, unknown> }[];
  forceTool?: string;
  parallel?: boolean;
  maxOutputTokens?: number;
}

export interface ModelReply {
  text: string;
  calls: Extract<Message, { role: "call" }>[];
  reasoning?: ReasoningItem[];
  usage?: Usage;
}

export interface Provider {
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelReply>;
}

const errors = {
  stale: "本地记录缺失、版本不兼容或项目已变化。请核对并开始新会话。",
  auth: "凭据无效或没有模型访问权限。",
  limit: "请求受限或额度不足，请检查账户后重试。",
  timeout: "请求超时，未自动重试。",
  cancelled: "已取消。",
  network: "连接失败，请检查网络。",
  tools: "模型未完成所需的工具调用，请检查模型能力。",
  invalid: "模型或请求参数不可用，请检查所选模型。",
  response: "没有收到完整、有效的模型响应。",
  service: "模型服务暂时不可用。",
  config: "配置无效。请核对服务商、端点及凭据绑定。",
  model: "请使用 --model 或 OPENAI_MODEL 指定模型 ID。",
  key: "缺少有效凭据。请设置对应服务商的环境变量或在交互终端中隐藏输入。",
  consent: "未授权外发。非交互模型请求需要显式指定 --allow-network。",
  storage: "无法保存本地设置。未将密钥写入配置文件。",
  denied: "拒绝了未注册的工具或不符合约定的参数。",
  location: "请指定项目内有效的 JSX/TSX 文件和行号。不能读取越界路径、链接或过大的文件。",
  budget: "已到达本轮调查上限，停止调用模型。",
  question: "请提供简短的问题，移除密钥和敏感信息后重试。",
  args: "参数无效。请查看 govern-ui --help。请勿在命令行传入密钥。",
};

export type Usage = {input:number;output:number;cached?:number;cacheWrite?:number};

// Normalize only counters reported by the provider. Cache reads are part of
// prompt_tokens for compatible APIs and separate inputs on Anthropic.
export function reportedUsage(body:unknown,kind:"openai"|"anthropic"|"compatible"): Usage|undefined {
  if(!record(body)||!record(body.usage)) return;
  const u=body.usage;
  const compatible=kind==="compatible",claude=kind==="anthropic";
  const input=u[compatible?"prompt_tokens":"input_tokens"];
  const output=u[compatible?"completion_tokens":"output_tokens"];
  const detail=u[compatible?"prompt_tokens_details":"input_tokens_details"];
  const cached=(claude?u.cache_read_input_tokens:(record(detail)?detail.cached_tokens:undefined)??u.prompt_cache_hit_tokens)??0;
  const write=claude?u.cache_creation_input_tokens??0:0;
  const valid=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
  if(!valid(input)||!valid(output)||!valid(cached)||!valid(write))return;
  const total=claude?input+cached+write:input;
  if(!valid(total)||cached+write>total)return;
  return {input:total,output,...(cached?{cached}:{}),...(write?{cacheWrite:write}:{})};
}

export class CliError extends Error {
  usage?: Usage;
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
  }
}

export const endpoint = "https://api.openai.com/v1";

function encode(message: Message) {
  if (message.role === "reasoning") return { type: "reasoning", encrypted_content: message.encrypted, summary: [] };
  if (message.role === "call") return {
    type: "function_call", call_id: message.id, name: message.name, arguments: message.arguments,
  };
  if (message.role === "result") return { type: "function_call_output", call_id: message.id, output: message.output };
  return message;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function decode(body: unknown): ModelReply {
  if (!record(body) || body.status !== "completed" || !Array.isArray(body.output)) throw new CliError("response");
  const reply: ModelReply = { text: "", calls: [] };
  for (const item of body.output) {
    if (!record(item)) throw new CliError("response");
    if (item.type === "reasoning" && typeof item.encrypted_content === "string") {
      (reply.reasoning ??= []).push({ role: "reasoning", encrypted: item.encrypted_content });
    } else if (item.type === "function_call") {
      if (typeof item.call_id !== "string" || !item.call_id || typeof item.name !== "string" ||
          typeof item.arguments !== "string") throw new CliError("response");
      reply.calls.push({ role: "call", id: item.call_id, name: item.name, arguments: item.arguments });
    } else if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (record(part) && part.type === "output_text" && typeof part.text === "string") reply.text += part.text;
      }
    }
  }
  const usage = reportedUsage(body,"openai");
  if(usage)reply.usage=usage;
  return reply;
}

export function openAI(key: string, send = fetch, timeoutMs = 30000): Provider {
  return {
    async generate(req, signal) {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const timer = setTimeout(cancel, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        signal?.throwIfAborted();
        const response = await send(endpoint + "/responses", {
          method: "POST", redirect: "error", signal: controller.signal,
          headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
          body: JSON.stringify({
            include: ["reasoning.encrypted_content"], parallel_tool_calls: req.parallel ?? false,
            model: req.model, input: req.messages.map(encode), store: false, max_output_tokens: req.maxOutputTokens,
            tools: req.tools.map(tool => ({ ...tool, type: "function", strict: true })),
            tool_choice: req.forceTool ? { type: "function", name: req.forceTool } : undefined,
          }),
        });
        const body:unknown = await response.json().catch(()=>null);
        try {
          if (response.status === 401 || response.status === 403) throw new CliError("auth");
          if (response.status === 429) throw new CliError("limit");
          if (response.status === 408 || response.status === 504) throw new CliError("timeout");
          if (response.status >= 500) throw new CliError("service");
          if (!response.ok) {
            const param = record(body) && record(body.error) ? body.error.param : null;
            throw new CliError(typeof param === "string" && /^tool(s|_choice)/.test(param) ? "tools" : "invalid");
          }
          return decode(body);
        } catch (e) {
          if (e instanceof CliError) e.usage=reportedUsage(body,"openai");
          throw e;
        }
      } catch (error) {
        if (signal?.aborted) throw new CliError("cancelled");
        if (controller.signal.aborted) throw new CliError("timeout");
        if (error instanceof CliError) throw error;
        throw new CliError(error instanceof SyntaxError ? "response" : "network");
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      }
    },
  };
}

export function replay(replies: (ModelReply | CliError)[]): Provider {
  const queue = [...replies];
  return { async generate(_, signal) {
    if (signal?.aborted) throw new CliError("cancelled");
    const next = queue.shift();
    if (!next) throw new CliError("response");
    if (next instanceof CliError) throw next;
    return structuredClone(next);
  } };
}

// A fixed, empty tool checks calling support without executing code or reading a repository.
export async function probe(provider: Provider, model: string, signal?: AbortSignal) {
  const name = "connection_check";
  const reply = await provider.generate({
    model, messages: [{ role: "user", content: "Call connection_check once with no arguments." }],
    tools: [{ name, description: "Check tool calling support.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false } }],
    forceTool: name,
  }, signal);
  const [call] = reply.calls;
  if (reply.calls.length !== 1 || call.name !== name || !call.id || call.arguments.replace(/\s/g, "") !== "{}") {
    throw new CliError("tools");
  }
  return reply.usage;
}
