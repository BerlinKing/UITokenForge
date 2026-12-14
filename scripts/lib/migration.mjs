import { stripVTControlCharacters } from "node:util";
import { propose, executePlan } from "./autonomy.mjs";
import { terminalApproval } from "./batch-cli.mjs";
import { tokenImpact } from "./token-impact.mjs";

const flags = new Set(["--url", "--serve-port", "--checks", "--only", "--plan", "--spec"]);
function parse([action, from, to, ...rest]) {
  if (
    !["preview", "verify", "apply"].includes(action) ||
    from === to ||
    ![from, to].every((t) => /^--[\w-]{1,180}$/.test(t) && !flags.has(t))
  )
    throw Error("Invalid migration");
  const args = new Map();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i],
      value = rest[i + 1];
    if (!flags.has(key) || args.has(key) || !value || value.startsWith("--")) throw Error("Invalid option");
    args.set(key, value);
  }
  const id = args.get("--plan"),
    only = args.get("--only");
  if (action === "preview" ? id !== undefined : !/^[a-f0-9]{64}$/.test(id))
    throw Error("Expected preview fingerprint");
  if (only && !/^[1-9]\d*(,[1-9]\d*)*$/.test(only)) throw Error("Invalid selection");
  const checks = args.get("--checks")?.split(",");
  if (checks?.some((n) => !["test", "build", "type-check"].includes(n))) throw Error("Invalid checks");
  return {
    action,
    from,
    to,
    id,
    only: only?.split(",").map(Number),
    options: {
      question: from + " " + to,
      spec: args.get("--spec"),
      batchOnly: true,
      url: args.get("--url"),
      checks,
      port: args.has("--serve-port") ? Number(args.get("--serve-port")) : undefined,
    },
  };
}

// Selection is resolved against the current ordered cards before rebuilding
// the plan. Unselected controls stay in both the baseline and the post-check.
export async function migration(root, args, { approve, signal = new AbortController().signal, home } = {}) {
  const { action, from, to, id, only, options } = parse(args);
  signal.throwIfAborted();
  const proposal = await propose(root, from, { ...options, only, signal });
  const { p, m } = proposal;
  if (options.spec && m.edits.some((e) => (m.spec.legacyTokens?.[e.from]?.token ?? e.to) !== to))
    p.blocks.push("batch contains another target");
  const preview = {
    schema: "governui.migration/1",
    action,
    id: p.id,
    source: m.source,
    status: p.blocks.length || !p.files.length ? "blocked" : "preview",
    authorized: false,
    blocks: p.blocks,
    changes: p.changes,
    checks: m.checks ?? [],
    cards: p.analysis.cards.map(({ edit, scope, decision }, i) => ({
      number: i + 1,
      ...edit,
      choice: decision?.choice ?? "defer",
      skipped: p.skipped.includes(scope),
      consumers: m.functions
        .filter((f) => f.states.some((s) => s.ref === edit.file && s.offset === edit.offset))
        .map(({ page, module, feature }) => ({ page, module, feature })),
    })),
    coverage: p.map.counts,
    gaps: p.map.gaps,
    unowned: p.map.unowned.length,
  };
  if (action === "preview") {
    if (preview.status === "blocked") {
      const impact = await tokenImpact(root, from, { to, signal });
      preview.investigation = { counts: impact.counts, comparison: impact.comparison };
    }
    return preview;
  }
  if (id !== p.id) return { ...preview, status: "blocked", blocks: ["预览已失效，请重新预览。"] };
  if (preview.status === "blocked") return preview;
  if (!approve) return { ...preview, status: "blocked", blocks: ["需要交互终端单独授权。"] };
  const result = await executePlan(root, proposal, action, approve, signal, home);
  const data = result.evidence[0];
  return {
    schema: preview.schema,
    action,
    id: p.id,
    status: result.status,
    message: result.message,
    counts: result.counts,
    changes: data.changes,
    failed: data.failed,
    checks: data.checks,
    remaining: data.remaining?.length,
    visual:data.visual,
    reason: data.reason,
    recovery: data.recovery,
  };
}
export async function migrationCli([action, root, ...args]) {
  if (!root || root.startsWith("-")) throw Error("Expected repository");
  const ctrl = new AbortController(),
    stop = () => ctrl.abort();
  process.once("SIGINT", stop);
  try {
    const result = await migration(root, [action, ...args], {
      signal: ctrl.signal,
      approve: process.stdin.isTTY && process.stderr.isTTY ? terminalApproval : undefined,
    });
    console.log(stripVTControlCharacters(JSON.stringify(result, null, 2)));
    if (!["preview", "verified"].includes(result.status)) process.exitCode = 2;
  } finally {
    process.off("SIGINT", stop);
  }
}
