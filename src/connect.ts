import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { CliError, endpoint, openAI, probe, type Provider } from "./provider.js";

type Config = {
  version: 1;
  provider: "openai";
  endpoint: typeof endpoint;
  model: string;
  credential: "environment" | "session" | "keyring";
};

type Prompt = (label: string, secret?: boolean, signal?: AbortSignal) => Promise<string>;
interface KeyStore {
  getPassword(): Promise<string | undefined>;
  setPassword(value: string): Promise<void>;
}

export interface Connection {
  model?: string;
  allowNetwork?: boolean;
  prompt?: Prompt;
  signal?: AbortSignal;
  notice: (text: string) => void;
}

async function keyStore(): Promise<KeyStore> {
  const { AsyncEntry } = await import("@napi-rs/keyring");
  return new AsyncEntry("govern-ui", "openai:" + endpoint);
}

function validModel(model: unknown): model is string {
  return typeof model === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(model) && !/^sk-/i.test(model);
}

async function load(file: string): Promise<Config | undefined> {
  try {
    const config = JSON.parse(await readFile(file, "utf8"));
    if (config.version !== 1 || config.provider !== "openai" || config.endpoint !== endpoint ||
        !validModel(config.model) || !["environment", "session", "keyring"].includes(config.credential)) {
      throw new CliError("config");
    }
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new CliError("config");
  }
}

async function save(file: string, config: Config) {
  const temp = file + "." + randomUUID();
  try {
    await mkdir(path.dirname(file), { mode: 0o700, recursive: true });
    await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    throw new CliError("storage");
  }
}

export async function authorize(options: Connection, purpose: "probe" | "trace", {
  env = process.env, home = homedir(), store = keyStore, provider = openAI,
}: {
  env?: NodeJS.ProcessEnv; home?: string; store?: () => Promise<KeyStore>;
  provider?: (key: string) => Provider;
} = {}) {
  const { prompt, notice, signal } = options;
  const file = path.join(home, ".govern-ui", "config.json");
  const config = await load(file);
  if (env.OPENAI_BASE_URL && env.OPENAI_BASE_URL.replace(/\/$/, "") !== endpoint) throw new CliError("config");
  const model = options.model ?? env.OPENAI_MODEL ?? config?.model ?? (await prompt?.("OpenAI 模型 ID（留空取消） "));
  if (prompt && !model) throw new CliError("cancelled");
  if (!validModel(model) || model === env.OPENAI_API_KEY) throw new CliError("model");

  const disclosure = purpose === "trace"
    ? "发送问题、治理指令、工具定义和匿名证据关系。请勿在问题中包含敏感内容。不会附加源码、文件名或截图。"
    : "仅发送鉴权凭据、模型 ID、固定测试消息和空工具定义，不发送项目内容。";
  notice(`OpenAI · ${endpoint}/responses · ${model}\n${disclosure}请求可能产生模型费用。`);
  const yes = async (label: string) => /^(y|yes)$/i.test((await prompt?.(label + " [y/N] ")) ?? "");
  if (!options.allowNetwork && !await yes(purpose === "trace" ? "允许本次只读调查外发？" : "允许本次连接测试？")) {
    throw new CliError(prompt ? "cancelled" : "consent");
  }
  let key = env.OPENAI_API_KEY?.trim();
  let credential: Config["credential"] = "environment";
  if (!key && config?.credential === "keyring") {
    credential = "keyring";
    try {
      key = await (await store()).getPassword();
    } catch {
      notice("系统密钥存储不可用，请改用环境变量或本次会话输入。");
    }
  }
  if (!key && prompt) {
    credential = "session";
    key = await prompt("OpenAI API Key（隐藏输入，留空取消） ", true);
    if (!key) throw new CliError("cancelled");
  }
  if (!key || !/^[!-~]+$/.test(key)) throw new CliError("key");
  const token = key;
  return {
    model,
    provider: provider(token),
    async saveSettings() {
      if (prompt && await yes("连接成功。保存模型设置到用户目录？")) {
        if (credential === "session" && await yes("将本次输入的 Key 保存到系统密钥存储？已有同端点凭据将被替换。")) {
          try {
            await (await store()).setPassword(token);
            credential = "keyring";
          } catch {
            notice("系统密钥存储不可用，Key 仅用于本次会话。");
          }
        }
        await save(file, { version: 1, provider: "openai", endpoint, model, credential });
      }
    },
  };
}

export async function connect(options: Connection, deps?: Parameters<typeof authorize>[2]) {
  const { provider, model, saveSettings } = await authorize(options, "probe", deps);
  const usage = await probe(provider, model, options.signal);
  await saveSettings();
  return { status: "connected", provider: "openai", endpoint, model, toolCalling: true, usage };
}
