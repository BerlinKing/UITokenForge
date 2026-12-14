import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { batch } from "./batch.mjs";
import { digest } from "./coverage.mjs";

export async function batchCli([action, root, input, ...extra]) {
  if (!root || extra.length || (action === "identity" ? input : !input)) throw Error("Invalid arguments");
  const manifest =
    action === "draft" ? { token: input } : input ? JSON.parse(await readFile(input, "utf8")) : {};
  const result = await batch(action, root, manifest, terminalApproval);
  console.log(JSON.stringify(result, null, 2));
  if (
    result.blocks?.length ||
    result.errors?.length ||
    result.accepted === false ||
    ["recovery-required", "restored", "verification-failed", "blocked", "baseline-blocked"].includes(
      result.status,
    )
  )
    process.exitCode = 2;
}

export async function terminalApproval(kind, details, signal) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const nonce = digest([kind, details, Date.now()]).slice(0, 12);
  console.error(JSON.stringify(details, null, 2));
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question("确认 " + kind + " 请输入 " + nonce + "，其他输入取消 › ", {
      signal: AbortSignal.any([AbortSignal.timeout(300000), ...(signal ? [signal] : [])]),
    });
    return answer === nonce;
  } finally {
    rl.close();
  }
}
