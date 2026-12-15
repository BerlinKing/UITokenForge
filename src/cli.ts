#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { connect, clearConfig } from "./connect.js";
import { CliError } from "./provider.js";

const help = `Govern UI · 本地 UI 治理工具

  govern-ui batch draft 目录 --token-name\n  govern-ui batch identity 目录 | batch preview|verify|apply|series|resume|rollback|assets|delete 目录 清单.json
  govern-ui token [项目目录] --变量名 [--to --目标变量] [--scope 路径] [--spec 范围内文件] [--json]
  govern-ui tailwind <repo> --preset <path> --tokens <path> [--scope <path>] [--compiled-stdin] [--json | --patch]
  govern-ui components <repo> [--scope <path>] [--name Button] [--owner <file>] [--contract <file.json>] [--json | --html]
  govern-ui components <repo> --contract <file.json> (--emit-baseline [--baseline <file.json>] | --baseline <file.json> [--exceptions <file.json>] [--enforce] [--json])
  govern-ui design [项目目录] [--scope 路径] [--filter 关键词] [--spec 范围内文件] [--json]
  govern-ui map [项目目录] [--scope 路径] [--recon 文件] [--previous 文件] [--json]
  govern-ui changes [项目目录] [--scope 路径] [--base 提交] [--staged] [--json]
  govern-ui chat [--project 目录] [--model 模型ID] [--remember] [--resume]
  ask 和 chat 可指定 --max-steps 步数 --max-tokens 单轮预算 --max-usd 估算费用阈值
  模型命令可指定 --provider openai|anthropic|compatible
  govern-ui ask "问题" [--scope 路径] [--base 提交] [--staged] [--spec 文件 --confirmed-spec] [--recon 文件] [--at 文件.tsx:行号] [--project 目录] [--model 模型ID] [--allow-network] [--json]
  govern-ui ask "迁移 --old 到 --new" --url http://127.0.0.1:3000/ [--execute verify|apply] [--checks test,build]
  静态按钮样例可用 --serve-port 端口 代替 --url，单独确认后启动
  govern-ui ask "清理 obsolete.svg" --execute delete
  govern-ui asset inspect|delete 目录 名称 [--plan 预览指纹]
  govern-ui asset status|restore 目录 备份号
  govern-ui migrate preview|verify|apply 目录 --旧变量 --新变量 [--spec 已核验批次.json] [--only 1,3] [--url 地址 | --serve-port 端口] [--checks test,build] [--plan 预览指纹]
  govern-ui recover status|resume|rollback 批次号 [项目目录]
  govern-ui connect [--model 模型ID] [--allow-network] [--json]
  govern-ui config clear\n  govern-ui --help | --version

components、map、design、tailwind、token 和 changes 默认使用当前目录，不需要 API Key 或模型连接。
connect 测试所选服务商的连接与工具调用，可能产生费用。默认使用 OpenAI，可用 OPENAI_MODEL 指定模型。
从 OPENAI_API_KEY、已保存的系统凭据或隐藏输入读取 Key。非交互模式需 --allow-network。
ask 支持项目调查、变更检查和指定元素的颜色追踪。问题和匿名证据关系将发送给模型。`;

async function ask(label: string, secret = false, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const muted = new Writable({
    write(_data, _encoding, done) {
      done();
    },
  });
  const input = createInterface({
    input: process.stdin,
    output: secret ? muted : process.stderr,
    terminal: true,
  });
  const cancel = new AbortController();
  const abort = () => cancel.abort();
  signal?.addEventListener("abort", abort, { once: true });
  input.once("SIGINT", abort);
  input.once("close", () => cancel.abort());
  try {
    if (secret) process.stderr.write(label);
    return (await input.question(secret ? "" : label, { signal: cancel.signal })).trim();
  } catch {
    throw new CliError("cancelled");
  } finally {
    signal?.removeEventListener("abort", abort);
    input.close();
    if (secret) process.stderr.write("\n");
  }
}

async function main([command, ...args]: string[]) {
  if (command === "config" && args.length === 1 && args[0] === "clear") {
    await clearConfig();
    console.log("已清除连接配置。系统密钥、环境变量、项目会话和回退记录保持不变。");
    return;
  }
  if (command === "asset") {
    const { assetCli } = await import(new URL("../scripts/lib/asset-command.mjs", import.meta.url).href);
    return assetCli(args);
  }
  if (command === "migrate") {
    const { migrationCli } = await import(new URL("../scripts/lib/migration.mjs", import.meta.url).href);
    return migrationCli(args);
  }
  if (command === "recover") {
    if (
      args.length < 2 ||
      args.length > 3 ||
      (args[0] !== "status" && (!process.stdin.isTTY || !process.stderr.isTTY))
    )
      throw new CliError("args");
    const { recover } = await import(new URL("../scripts/lib/batch.mjs", import.meta.url).href);
    const { terminalApproval } = await import(new URL("../scripts/lib/batch-cli.mjs", import.meta.url).href);
    const result = await recover(args[2] ?? ".", args[0], args[1], terminalApproval);
    console.log(JSON.stringify(result, null, 2));
    if (!["rolled-back", "verified", "inspected"].includes(result.status)) process.exitCode = 2;
    return;
  }
  if (command === "batch") {
    const { batchCli } = await import(new URL("../scripts/lib/batch-cli.mjs", import.meta.url).href);
    return batchCli(args);
  }
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  if ((!command && !interactive) || command === "-h" || command === "--help") {
    console.log(help);
    return;
  }
  if (command === "--version" || command === "-v") {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    console.log(pkg.version);
    return;
  }
  if (command === "components" || command === "map" || command === "changes" || command === "design" || command === "tailwind" || command === "token") {
    const root = args.length && !args[0].startsWith("-") ? args.shift() : ".";
    const { runLocal } = await import(new URL("../scripts/lib/local-command.mjs", import.meta.url).href);
    await runLocal([command, root, ...args]);
    return;
  }
  if (command && command !== "connect" && command !== "ask" && command !== "chat") throw new CliError("args");
  const question = command === "ask" ? args.shift() : undefined;
  if (command === "ask" && (!question || question.startsWith("-"))) throw new CliError("question");
  const { values } = parseArgs({
    args,
    options: {
      "serve-port": { type: "string" },
      execute: { type: "string" },
      checks: { type: "string" },
      url: { type: "string" },
      "max-tokens": { type: "string" },
      "max-usd": { type: "string" },
      "max-steps": { type: "string" },
      provider: { type: "string" },
      remember: { type: "boolean" },
      resume: { type: "boolean" },
      scope: { type: "string" },
      base: { type: "string" },
      staged: { type: "boolean" },
      spec: { type: "string" },
      "confirmed-spec": { type: "boolean" },
      recon: { type: "string" },
      at: { type: "string" },
      project: { type: "string" },
      model: { type: "string" },
      "allow-network": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (command !== "ask" && values.at !== undefined) throw new CliError("args");
  if (
    command === "connect" &&
    Object.keys(values).some((k) => !["model", "json", "allow-network", "provider"].includes(k))
  )
    throw new CliError("args");
  if (
    values.execute !== undefined &&
    (command !== "ask" || !["verify", "apply", "delete"].includes(values.execute))
  )
    throw new CliError("args");
  const prompt = interactive && !values.json ? ask : undefined;
  if (!command) {
    console.error(
      `Govern UI · ${process.cwd()}\n本地调查可使用 govern-ui map 或 govern-ui changes。颜色溯源可使用 govern-ui ask "文字颜色来自哪里？"。`,
    );
    const choice = await ask("输入 chat 开始对话，connect 测试连接，回车退出 ");
    if (!choice) return;
    if (choice !== "chat" && choice !== "connect") throw new CliError("args");
    command = choice;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  try {
    const options = {
      maxTokens: values["max-tokens"] === undefined ? undefined : Number(values["max-tokens"]),
      maxUSD: values["max-usd"] === undefined ? undefined : Number(values["max-usd"]),
      maxSteps: values["max-steps"] === undefined ? undefined : Number(values["max-steps"]),
      service: values.provider,
      model: values.model,
      allowNetwork: values["allow-network"],
      prompt,
      signal: controller.signal,
      notice: (message: string) => console.error(message),
    };
    const { terminalApproval } = await import(new URL("../scripts/lib/batch-cli.mjs", import.meta.url).href);
    const scope = {
      port: values["serve-port"] === undefined ? undefined : Number(values["serve-port"]),
      url: values.url,
      execute: values.execute,
      checks: values.checks?.split(","),
      approve: prompt ? terminalApproval : undefined,
      root: values.project ?? ".",
      scope: values.scope,
      base: values.base,
      staged: values.staged,
      spec: values.spec,
      confirmed: values["confirmed-spec"],
      recon: values.recon,
    };
    if (command === "chat") {
      if (!prompt) throw new CliError("args");
      const { chat, formatAnswer } = await import("./agent.js");
      console.error(
        "/execute verify|apply|delete 目标 仅本轮请求执行，/review 文件，/decide 范围 change|keep|defer 理由，/decisions 查看，/usage 用量，/exit 结束，/reset 清空，/history 查看，/undo 撤回，/save 保存，/forget 删除本地会话。",
      );
      await chat(
        { ...options, ...scope, prompt, remember: values.remember, resume: values.resume },
        (result) => console.log(formatAnswer(result)),
      );
      return;
    }
    if (command === "ask" && question) {
      const { askAgent, formatAnswer } = await import("./agent.js");
      const result = await askAgent({ ...options, ...scope, question, at: values.at });
      console.log(values.json ? JSON.stringify(result) : formatAnswer(result));
      if (result.status !== "verified" && (values.execute || result.status !== "static"))
        process.exitCode = 2;
      return;
    }
    const result = await connect(options);
    console.log(values.json ? JSON.stringify(result) : `✓ ${result.model} 已连接，工具调用测试通过。`);
  } finally {
    process.off("SIGINT", abort);
  }
}

main(process.argv.slice(2)).catch((error) => {
  const safe = error instanceof CliError ? error : new CliError("args");
  const [command, ...args] = process.argv.slice(2);
  if ((command === "connect" || command === "ask") && args.includes("--json")) {
    console.log(JSON.stringify({ status: "error", code: safe.code, message: safe.message }));
  } else if (command === "batch") {
    console.error(
      "操作已停止。检查输入、交互授权、浏览器和源码指纹。已写入的批次可用原清单 resume 或 rollback。",
    );
  } else if (command === "components" || command === "map" || command === "changes" || command === "design" || command === "tailwind" || command === "token") {
    console.error("govern-ui: 请检查本地命令参数、项目路径和输入文件。");
  } else console.error("govern-ui: " + safe.message);
  process.exitCode = safe.code === "cancelled" ? 130 : 1;
});
