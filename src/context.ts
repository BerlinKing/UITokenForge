import type { Message } from "./provider.js";
import type { Observation } from "./survey.js";
import type { Trace } from "./tools.js";

// Keep the initial scope, the latest trace, decisions and recent turns. Only
// anonymous summaries and user text are eligible for the remote context.
export function recall(history: Message[], question: string) {
  const pairs = [];
  for (let i = 0; i + 1 < history.length; i += 2) {
    const a = history[i],
      b = history[i + 1];
    if (a.role !== "user" || b.role !== "assistant") continue;
    const tokens = a.content.toLowerCase().match(/[a-z0-9_-]{3,}|[\u4e00-\u9fff]{2}/g) ?? [];
    const relevance = tokens.filter((v) => question.toLowerCase().includes(v)).length;
    pairs.push({ i, a, b, relevance });
  }
  const keep = new Set([
    pairs[0],
    ...pairs.slice(-3),
    [...pairs].reverse().find((p) => p.b.content.includes("trace_color")),
    ...pairs
      .filter((p) => p.relevance)
      .sort((a, b) => b.relevance - a.relevance || b.i - a.i)
      .slice(0, 2),
  ]);
  return pairs.filter((p) => keep.has(p)).flatMap((p) => [p.a, p.b]);
}

export function redactSnippet(lines: string[]) {
  return lines
    .map((line) =>
      line
        .replace(/(["'])(?:\\.|(?!\1).)*\1/g, "[string]")
        .replace(/(?:https?:\/\/|\/Users\/|\/home\/)\S+|[\w+/=-]{24,}/gi, "[redacted]")
        .replace(
          /^.*(?:password|secret|credential|bearer|token\s*[:=]|api[_-]?key|private key|sk-).*$/i,
          "[redacted]",
        ),
    )
    .join("\n")
    .slice(0, 1200);
}

export function facts(row: Observation, trace?: Trace) {
  const c = row.counts;
  const claims: Record<string, string> = {};
  if (row.status === "blocked") return { blocked: "调查缺少必要条件。" };
  if (row.tool === "map") {
    claims.impact = "发现 " + c.pages + " 个页面候选和 " + c.shared + " 个共享依赖。";
    if (c.gaps) claims.gaps = "仍有 " + c.gaps + " 处静态分析缺口，不能判定全覆盖。";
    if (!c.runtimeVerified) claims.runtime = "尚未进行实景验证。";
  }
  if (row.tool === "init") claims.conventions = "识别到 " + c.tokens + " 个 Token 候选，仍需核对适用范围。";
  if (row.tool === "changes")
    claims.impact = "直接变更 " + c.direct + " 项，另有 " + c.affected + " 个受影响对象。";
  if (trace?.evidence.some((r) => r.relation === "优先")) claims.source = trace.conclusion;
  if (trace?.evidence.some((r) => r.relation === "被覆盖"))
    claims.override = "同一属性有多条声明，需区分生效项和被覆盖项。";
  if (row.tool === "consumers" && c.usages) claims.retain = "该 Token 存在引用，不能直接删除。";
  return claims;
}

// The model chooses supported claims and their order. Only local facts can
// supply values, paths, actions or verification outcomes.
export function explain(
  text: string,
  receipts: Map<string, Record<string, string>>,
  rendered: ReadonlySet<string> = new Set(),
) {
  if (!text || text === "DONE" || text === "UNSUPPORTED") return "";
  try {
    const { claims } = JSON.parse(text);
    if (!Array.isArray(claims) || !claims.length || claims.length > 12) throw Error();
    return [...new Set(claims)]
      .flatMap((item) => {
        if (typeof item !== "string") throw Error();
        const [id, key, ...rest] = item.split(".");
        const known = receipts.get(id);
        if (!known || rest.length || !Object.hasOwn(known, key)) throw Error();
        // Validate even when the detailed local report already covers this receipt.
        return rendered.has(id) ? [] : ["[" + id + "] " + known[key]];
      })
      .join("\n");
  } catch {
    return "回答没有可核查的证据引用，以下仅展示工具结果。";
  }
}
