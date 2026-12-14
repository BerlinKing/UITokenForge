import { CliError, type Message, type Provider, type ModelRequest } from "./provider.js";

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
export type Observation = {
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
    components: { tag: string; line: number; target: string }[];
    signals: { kind: "dialog" | "context" | "permission"; file: string; line: number; tag: string }[];
  }[];
  pageIndex?: string[];
  progress?: PageProgress & { invalidated: number; advanced: boolean };
  includeOverview?: boolean;
  interactions?: {
    kind: "dialog" | "context" | "permission";
    count: number;
    samples: { file: string; line: number; tag: string }[];
  }[];
};
export function budgetProvider(provider: Provider, budget = 16000, retry = true, maxUSD?: number) {
  if (!Number.isSafeInteger(budget) || budget < 1) throw new CliError("args");
  let spent = 0,
    input = 0,
    output = 0,
    estimated = 0;
  return {
    get spent() {
      return spent;
    },
    get usage() {
      const priceIn = Number(process.env.GOVERN_UI_INPUT_USD_PER_MILLION);
      const priceOut = Number(process.env.GOVERN_UI_OUTPUT_USD_PER_MILLION);
      const usdEstimate =
        !estimated && [priceIn, priceOut].every((n) => Number.isFinite(n) && n >= 0)
          ? (input * priceIn + output * priceOut) / 1_000_000
          : null;
      return { input, output, estimated, usdEstimate };
    },
    async generate(req: ModelRequest, signal?: AbortSignal) {
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        if (maxUSD !== undefined) {
          const price = this.usage.usdEstimate;
          if (!Number.isFinite(maxUSD) || maxUSD <= 0 || price === null || price >= maxUSD)
            throw new CliError("budget");
        }
        if (spent >= budget) throw new CliError("budget");
        try {
          const reply = await provider.generate(req, signal);
          if (
            reply.usage &&
            [reply.usage.input, reply.usage.output].every((n) => Number.isSafeInteger(n) && n >= 0)
          ) {
            input += reply.usage.input;
            output += reply.usage.output;
          } else estimated += Math.ceil(Buffer.byteLength(JSON.stringify([req, reply])) / 3);
          spent = input + output + estimated;
          return reply;
        } catch (e) {
          if (!retry || attempt || !(e instanceof CliError) || e.code !== "service") throw e;
        }
      }
    },
  };
}
