import { CliError, type Usage, type Message, type Provider, type ModelRequest } from "./provider.js";

export type Scope = {
  root: string;
  port?: number;
  maxTokens?: number;
  maxUSD?: number;
  url?: string;
  checks?: string[];
  execute?: string;
  approve?: (kind: string, details: unknown, signal: AbortSignal) => Promise<boolean>;
  scope?: string;
  base?: string;
  staged?: boolean;
  spec?: string;
  confirmed?: boolean;
  recon?: string;
};
export type PageProgress = { completed: string[]; total: number };
type Interaction =
  | "dropdown"
  | "tooltip"
  | "toast"
  | "dialog"
  | "context"
  | "permission"
  | "loading"
  | "empty"
  | "error"
  | "disabled"
  | "lazy";
type Handler = {
  event: string;
  line: number;
  calls: {
    name: string;
    file?: string;
    line: number;
    value?: string;
    depth: number;
    update?: { name: string; line: number; external?: boolean };
  }[];
};
type Edge = { tag: string; file: string; line: number; target: string };
type Checklist = {
  group: string;
  detail?: string;
  state: string;
  status: "green" | "yellow" | "red" | "white";
  count: number;
}[];
export type Observation = {
  design?: { policy: string; categories: { id: string; tokens: number; styles: number }[] };
  checklist?: Checklist;
  tool: string;
  status: "blocked" | "partial" | "static" | "verified" | "failed";
  message: string;
  counts: Record<string, number>;
  evidence: unknown[];
  omitted: number;
  knowledge?: {
    entry: string;
    file: string;
    expanded: boolean;
    routes: { file: string; line: number; path: string }[];
    components: Edge[];
    revision: string;
    module: string;
    checklist: Checklist;
    truncated: boolean;
    gaps: { file: string; line?: number; reason: string }[];
    tokens: { file: string; line: number; name: string }[];
    features: {
      id: string;
      revision: string;
      parts: string[];
      variants: { condition: string; id: string; revision: string; parts: string[] }[];
      owner?: string;
      handlers: Handler[];
      dialogs: { tag: string; line: number; confirm: Handler }[];
      styles: { value: string; when: string[]; line: number }[];
      file: string;
      module: string;
      tag: string;
      line: number;
      label: string;
      actions: string[];
      states: string[];
      chain: Edge[];
    }[];
    signals: { kind: Interaction; file: string; line: number; tag: string }[];
  }[];
  pageIndex?: string[];
  gapBatch?: {
    remaining: number;
    recap?: { file: string; reason: string; line?: number }[];
    items: { file: string; reason: string; line?: number; key: string }[];
  };
  shown?: string[];
  progress?: PageProgress & { invalidated: number; advanced: boolean };
  includeOverview?: boolean;
  interactions?: {
    kind: Interaction;
    count: number;
    remaining: number;
    samples: { key: string; file: string; line: number; tag: string }[];
  }[];
};
export function budgetProvider(
  provider: Provider,
  budget = 16000,
  retry = true,
  maxUSD?: number,
  reserveInput = false,
) {
  if (!Number.isSafeInteger(budget) || budget < 1) throw new CliError("args");
  let spent = 0,
    input = 0,
    output = 0,
    estimated = 0;
  let cached = 0,
    cacheWrite = 0,
    failedRequests = 0,
    unknownRequests = 0;
  const rate = (key: string) => (process.env[key]?.trim() ? Number(process.env[key]) : NaN);
  const priceIn = rate("GOVERN_UI_INPUT_USD_PER_MILLION");
  const priceOut = rate("GOVERN_UI_OUTPUT_USD_PER_MILLION");
  const priceCached = rate("GOVERN_UI_CACHE_READ_USD_PER_MILLION");
  const priceWrite = rate("GOVERN_UI_CACHE_WRITE_USD_PER_MILLION");
  function account(usage?: Usage) {
    if (!usage) return false;
    const read = usage.cached ?? 0,
      write = usage.cacheWrite ?? 0;
    if (
      ![usage.input, usage.output, read, write].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      read + write > usage.input
    )
      return false;
    input += usage.input;
    output += usage.output;
    cached += read;
    cacheWrite += write;
    spent = input + output + estimated;
    return true;
  }
  return {
    get remaining() {
      return Math.max(0, budget - spent);
    },
    get spent() {
      return spent;
    },
    get usage() {
      const cacheRate = cached ? priceCached : 0;
      const writeRate = cacheWrite ? priceWrite : 0;
      const usdEstimate =
        !estimated &&
        !unknownRequests &&
        [priceIn, priceOut, cacheRate, writeRate].every((n) => Number.isFinite(n) && n >= 0)
          ? ((input - cached - cacheWrite) * priceIn +
              output * priceOut +
              cached * cacheRate +
              cacheWrite * writeRate) /
            1_000_000
          : null;
      return { input, output, estimated, usdEstimate, cached, cacheWrite, failedRequests, unknownRequests };
    },
    async generate(req: ModelRequest, signal?: AbortSignal) {
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        // Estimate the input before dispatch. Provider framing and tokenization
        // vary, so this is a spending guard, not a guarantee about the bill.
        const reserve = reserveInput || maxUSD !== undefined;
        const prompt = reserve ? 64 + Math.ceil(Buffer.byteLength(JSON.stringify(req)) / 3) : 0;
        let cap = Math.min(req.maxOutputTokens ?? 4096, budget - spent - prompt);
        if (maxUSD !== undefined) {
          const price = this.usage.usdEstimate;
          if (!Number.isFinite(maxUSD) || maxUSD <= 0 || price === null || price >= maxUSD)
            throw new CliError("budget");
          const reserveRate = Math.max(priceIn, ...[priceCached, priceWrite].filter(Number.isFinite));
          const left = (maxUSD - price) * 1_000_000 - prompt * reserveRate;
          if (left < 0) throw new CliError("budget");
          if (priceOut > 0) cap = Math.min(cap, Math.floor(left / priceOut));
        }
        if (spent >= budget || (reserve && cap < 16)) throw new CliError("budget");
        try {
          const reply = await provider.generate(reserve ? { ...req, maxOutputTokens: cap } : req, signal);
          if (!account(reply.usage))
            estimated += Math.ceil(Buffer.byteLength(JSON.stringify([req, reply])) / 3);
          spent = input + output + estimated;
          return reply;
        } catch (e) {
          if (e instanceof CliError && ["args", "budget", "denied"].includes(e.code)) throw e;
          failedRequests++;
          const known = account(e instanceof CliError ? e.usage : undefined);
          if (!known) unknownRequests++;
          if (
            !retry ||
            attempt ||
            !(e instanceof CliError) ||
            e.code !== "service" ||
            (!known && maxUSD !== undefined)
          )
            throw e;
        }
      }
    },
  };
}
