import path from "node:path";
import { realpath, stat } from "node:fs/promises";
import { CliError, type ModelRequest } from "./provider.js";

const properties = ["color", "background-color", "border-color"] as const;
type Property = typeof properties[number];
export type Target = { scope: string; line: number };
type Evidence = {
  file: string; line: number; selector: string; prop: string; value: string;
  relation: "优先" | "被覆盖" | "变量候选"; important: boolean;
};
export type Trace = {
  status: "static" | "partial"; location: string; needsLocation?: boolean;
  evidence: Evidence[]; limitations: string[]; impact: string; conclusion: string;
};
type Tool = {
  version: number;
  definition: ModelRequest["tools"][number];
  reads: string[];
  writes: false;
  output: string;
  failure: string;
  execute(root: string, target: Target, raw: string, signal: AbortSignal, scope:string): Promise<Trace>;
};

export function parseTarget(input: string): Target {
  const match = /^(.+\.[jt]sx):([1-9]\d*)$/i.exec(input);
  if (!match || /[\x00-\x1f\x7f]/.test(input) || path.isAbsolute(match[1]) ||
      match[1].split(/[\\/]/).includes("..") || !Number.isSafeInteger(Number(match[2]))) {
    throw new CliError("location");
  }
  return { scope: path.normalize(match[1]), line: Number(match[2]) };
}

function parseProperty(raw: string): Property {
  let args;
  try { args = JSON.parse(raw); } catch { throw new CliError("denied"); }
  if (!args || Object.keys(args).length !== 1 || !Object.hasOwn(args, "property") ||
      !properties.includes(args.property)) throw new CliError("denied");
  return args.property;
}

const trace: Tool = {
  version: 1,
  definition: {
    name: "trace_color",
    description: "Trace the selected element's static CSS property. The CLI fixes the file and line.",
    parameters: {
      type: "object", properties: { property: { type: "string", enum: properties } },
      required: ["property"], additionalProperties: false,
    },
  },
  reads: ["selected JSX/TSX element", "direct CSS imports"],
  writes: false,
  output: "governui.plan/1 trace evidence",
  failure: "Reject an invalid target or property. Report incomplete CSS coverage as partial.",
  async execute(root, target, raw, signal, scope) {
    const property = parseProperty(raw);
    const { planTask } = await import(new URL("../scripts/lib/plan.mjs", import.meta.url).href);
    const base = await realpath(root);
    let bytes = 0;
    const checkRead = async (file: string) => {
      signal.throwIfAborted();
      const relative = path.relative(base, file);
      if(scope!=="." && relative!==scope && !relative.startsWith(scope+path.sep)) throw new CliError("location");
      bytes += (await stat(file)).size;
      if (bytes > 2 * 1024 * 1024 || await realpath(file) !== file ||
          relative.split(path.sep).some(part => part.startsWith(".") || part === "node_modules")) {
        throw new CliError("location");
      }
    };
    try {
      const result: Trace = await planTask(base, {
        goal: "trace", readOnly: true, scope: target.scope, line: target.line, property,
      }, { checkRead });
      signal.throwIfAborted();
      return result;
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new CliError("location");
    }
  },
};

const registry = new Map([[trace.definition.name, trace]]);
export function toolDefinitions() {
  return [...registry.values()].map(tool => structuredClone(tool.definition));
}

export async function executeTool(name: string, args: string, root: string, target: Target, signal: AbortSignal, scope=".") {
  const tool = registry.get(name);
  if (!tool || tool.writes || args.length > 256) throw new CliError("denied");
  signal.throwIfAborted();
  return tool.execute(root, target, args, signal, scope);
}

// An allowlist keeps filenames, CSS source, selectors and arbitrary values on the device.
export function summarizeTrace(trace: Trace) {
  const roles = { "优先": "winner", "被覆盖": "overridden", "变量候选": "binding" };
  return {
    status: trace.status,
    evidence: trace.evidence.slice(0, 32).map((row, i) => ({ id: i + 1, role: roles[row.relation] })),
    truncated: trace.evidence.length > 32,
  };
}
