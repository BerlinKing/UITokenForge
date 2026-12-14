import { batchCli } from "./lib/batch-cli.mjs";
batchCli(process.argv.slice(2)).catch(() => {
  console.error(
    "操作已停止。检查输入、交互授权、浏览器和源码指纹。已写入的批次可用原清单 resume 或 rollback。",
  );
  process.exitCode = 1;
});
