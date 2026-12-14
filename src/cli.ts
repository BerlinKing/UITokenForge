#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { connect } from "./connect.js";
import { CliError } from "./provider.js";

const help = `Govern UI · 本地 UI 治理工具

  govern-ui map [项目目录] [--scope 路径] [--recon 文件] [--previous 文件] [--json]
  govern-ui changes [项目目录] [--scope 路径] [--base 提交] [--staged] [--json]
  govern-ui ask "颜色问题" [--at 文件.tsx:行号] [--project 目录] [--model 模型ID] [--allow-network] [--json]
  govern-ui connect [--model 模型ID] [--allow-network] [--json]
  govern-ui --help | --version

map 和 changes 默认使用当前目录，不需要 API Key 或模型连接。
connect 仅测试 OpenAI 连接与工具调用，可能产生费用。模型可用 OPENAI_MODEL 指定。
从 OPENAI_API_KEY、已保存的系统凭据或隐藏输入读取 Key。非交互模式需 --allow-network。
ask 只读追踪指定元素的文字、背景或边框颜色。问题和匿名证据关系将发送给模型。`;

async function ask(label: string, secret = false, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const muted = new Writable({ write(_data, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: secret ? muted : process.stderr, terminal: true });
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
  if (command === "map" || command === "changes") {
    const root = args.length && !args[0].startsWith("-") ? args.shift() : ".";
    const { runLocal } = await import(new URL("../scripts/lib/local-command.mjs", import.meta.url).href);
    await runLocal([command, root, ...args]);
    return;
  }
  if (command && command !== "connect" && command !== "ask") throw new CliError("args");
  const question = command === "ask" ? args.shift() : undefined;
  if (command === "ask" && (!question || question.startsWith("-"))) throw new CliError("question");
  const { values } = parseArgs({ args, options: {
    at: { type: "string" }, project: { type: "string" },
    model: { type: "string" }, "allow-network": { type: "boolean" }, json: { type: "boolean" },
  } });
  if (command !== "ask" && (values.at !== undefined || values.project !== undefined)) throw new CliError("args");
  const prompt = interactive && !values.json ? ask : undefined;
  if (!command) {
    console.error(`Govern UI · ${process.cwd()}\n本地调查可使用 govern-ui map 或 govern-ui changes。颜色溯源可使用 govern-ui ask "文字颜色来自哪里？"。`);
    if (!/^y(es)?$/i.test(await ask("配置并测试 OpenAI 连接？ [y/N] "))) return;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  try {
    const options = {
      model: values.model, allowNetwork: values["allow-network"], prompt,
      signal: controller.signal, notice: (message: string) => console.error(message),
    };
    if (command === "ask" && question) {
      const { askAgent, formatAnswer } = await import("./agent.js");
      const result = await askAgent({ ...options, root: values.project ?? ".", question, at: values.at });
      console.log(values.json ? JSON.stringify(result) : formatAnswer(result));
      if (result.status !== "static") process.exitCode = 2;
      return;
    }
    const result = await connect(options);
    console.log(values.json ? JSON.stringify(result) : `✓ ${result.model} 已连接，工具调用测试通过。`);
  } finally {
    process.off("SIGINT", abort);
  }
}

main(process.argv.slice(2)).catch(error => {
  const safe = error instanceof CliError ? error : new CliError("args");
  const [command, ...args] = process.argv.slice(2);
  if ((command === "connect" || command === "ask") && args.includes("--json")) {
    console.log(JSON.stringify({ status: "error", code: safe.code, message: safe.message }));
  } else if (command === "map" || command === "changes") {
    console.error("govern-ui: 请检查本地命令参数、项目路径和输入文件。");
  } else console.error("govern-ui: " + safe.message);
  process.exitCode = safe.code === "cancelled" ? 130 : 1;
});
