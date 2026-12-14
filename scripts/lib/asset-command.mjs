import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { executePlan, inspectAsset } from "./autonomy.mjs";
import { iconRecovery } from "./assets.mjs";
import { terminalApproval } from "./batch-cli.mjs";

export async function assetCommand(
  root,
  [action, name, ...args],
  { approve, home = homedir(), signal = new AbortController().signal } = {},
) {
  signal.throwIfAborted();
  const schema = "governui.asset/1";
  if (
    !name ||
    !["inspect", "delete", "status", "restore"].includes(action) ||
    (action === "delete"
      ? args.length !== 2 || args[0] !== "--plan" || !/^[a-f0-9]{64}$/.test(args[1])
      : args.length)
  )
    throw Error("Invalid asset command");
  if (action === "status" || action === "restore") {
    if (action === "restore" && !approve) return { schema, status: "blocked", reason: "terminal-required" };
    return { schema, ...(await iconRecovery(root, action, name, approve, home, signal)) };
  }
  const { proposal, observation } = await inspectAsset(root, name, { question: name, signal });
  const findings = observation.evidence[0];
  const preview = {
    schema,
    status: "inspected",
    query: name,
    authorized: false,
    plan: proposal?.p.id,
    message: observation.message,
    counts: observation.counts,
    findings,
    cases: proposal?.p.map.rows
      .filter((r) => !r.na)
      .map((r) => ({ id: r.id, key: r.key, theme: r.theme, selector: r.selector })),
  };
  if (action === "inspect") return preview;
  if (!proposal || proposal.p.id !== args[1])
    return { ...preview, status: "blocked", reason: "unavailable-or-stale-plan" };
  if (!approve) return { ...preview, status: "blocked", reason: "terminal-required" };
  const result = await executePlan(root, proposal, "delete", approve, signal, home);
  return {
    schema,
    plan: proposal.p.id,
    message: result.message,
    status: result.status,
    ...result.evidence[0],
  };
}
export async function assetCli([action, root, ...args]) {
  if (!root || root.startsWith("-")) throw Error("Expected repository");
  const controller = new AbortController(),
    abort = () => controller.abort();
  process.once("SIGINT", abort);
  try {
    const result = await assetCommand(root, [action, ...args], {
      signal: controller.signal,
      approve: process.stdin.isTTY && process.stderr.isTTY ? terminalApproval : undefined,
    });
    console.log(stripVTControlCharacters(JSON.stringify(result, null, 2)));
    if (
      ["blocked", "conflict", "recovery-required", "failed"].includes(result.status) ||
      (action === "delete" && result.status !== "deleted")
    )
      process.exitCode = 2;
  } finally {
    process.off("SIGINT", abort);
  }
}
