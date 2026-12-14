import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PageNote } from "./product.js";
import type { PageProgress } from "./survey.js";
import { CliError, type Message } from "./provider.js";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export type Selection = { token: string; property?: string; at: string; digest: string };
export async function projectMemory(directory: string, channel: string, home = homedir()) {
  const root = await realpath(directory);
  const info = await lstat(root);
  const project = digest(JSON.stringify([root, info.dev, info.ino]));
  const base = path.join(home, ".govern-ui", "projects", project);
  const file = path.join(base, digest(channel) + ".json");
  async function check() {
    for (const dir of [path.dirname(path.dirname(base)), path.dirname(base), base, file]) {
      const meta = await lstat(dir).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (meta?.isSymbolicLink()) throw new CliError("storage");
    }
    const parent = await realpath(home);
    if (parent === root || parent.startsWith(root + path.sep) || root === path.join(parent, ".govern-ui"))
      throw new CliError("storage");
  }
  async function fingerprint() {
    const { inventoryFiles } = await import(new URL("../scripts/lib/sweep/init.mjs", import.meta.url).href);
    const files = await inventoryFiles(root);
    const hash = createHash("sha256");
    const { aliasResolver } = await import(new URL("../scripts/lib/product-map.mjs", import.meta.url).href);
    const parsed = new Map();
    const aliases = aliasResolver(root, parsed);
    for (const folder of new Set<string>(files.codeFiles.map((f: string) => path.dirname(f))))
      await aliases(path.join(folder, "index.ts"));
    hash.update(JSON.stringify([...parsed].sort(([a], [b]) => a.localeCompare(b))));
    const configs = new Set(["tsconfig.json", "package.json"]);
    for (const file of files.codeFiles) {
      for (let dir = path.dirname(file); dir !== "."; dir = path.dirname(dir)) {
        configs.add(path.join(dir, "tsconfig.json"));
        configs.add(path.join(dir, "package.json"));
      }
    }
    for (const name of [
      ...files.codeFiles,
      ...files.cssFiles,
      ...configs,
      "spec.json",
      "registry.json",
      "ratchet.json",
    ].sort()) {
      const f = path.join(root, name);
      const meta = await lstat(f).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
      if (meta?.isFile()) hash.update(JSON.stringify([name, digest(await readFile(f, "utf8"))]));
    }
    return hash.digest("hex");
  }
  async function load() {
    await check();
    const raw = await readFile(file, "utf8").catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (
      data.schema !== "governui.session/1" ||
      data.project !== project ||
      data.channel !== digest(channel) ||
      !Array.isArray(data.history) ||
      data.history.length > 48 ||
      !data.history.every(
        (m: Message, i: number) =>
          m.role === (i % 2 ? "assistant" : "user") &&
          "content" in m &&
          typeof m.content === "string" &&
          m.content.length <= 2000,
      )
    ) {
      throw new CliError("stale");
    }
    return data;
  }
  async function save(
    history: Message[],
    selection?: Selection,
    progress?: PageProgress,
    notes: PageNote[] = [],
    shown: string[] = [],
  ) {
    await check();
    const next = {
      notes,
      shown: shown.slice(-20000),
      progress: progress && { total: progress.total, completed: progress.completed },
      selection,
      schema: "governui.session/1",
      project,
      channel: digest(channel),
      source: await fingerprint(),
      history: history.slice(-48),
    };
    await mkdir(base, { recursive: true, mode: 0o700 });
    const temp = file + "." + randomUUID();
    await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  }
  return {
    project,
    save,
    async shown(): Promise<string[]> {
      const items = (await load())?.shown ?? [];
      if (
        !Array.isArray(items) ||
        items.length > 20000 ||
        !items.every((v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))
      )
        throw new CliError("stale");
      return items;
    },
    async notes(): Promise<PageNote[]> {
      const notes = (await load())?.notes ?? [];
      if (
        !Array.isArray(notes) ||
        notes.length > 500 ||
        !notes.every(
          (n) =>
            typeof n?.id === "string" &&
            /^[a-f0-9]{16}$/.test(n.id) &&
            typeof n.revision === "string" &&
            /^[a-f0-9]{64}$/.test(n.revision) &&
            (n.parts === undefined ||
              (Array.isArray(n.parts) &&
                n.parts.length === 5 &&
                n.parts.every((part: unknown) => typeof part === "string" && /^[a-f0-9]{64}$/.test(part)))) &&
            typeof n.note === "string" &&
            n.note.length <= 300 &&
            !/[\x00-\x1f]/.test(n.note),
        )
      )
        throw new CliError("stale");
      return notes.map(({ id, revision, note, parts }) => ({ id, revision, note, parts }));
    },
    async checkpoint(): Promise<PageProgress | undefined> {
      const p = (await load())?.progress;
      if (!p) return;
      if (
        !Number.isSafeInteger(p.total) ||
        p.total < 0 ||
        !Array.isArray(p.completed) ||
        p.completed.length > p.total ||
        !p.completed.every((v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))
      )
        throw new CliError("stale");
      return { total: p.total, completed: [...new Set<string>(p.completed)] };
    },
    async selection(): Promise<Selection | undefined> {
      const data = await load();
      const s = data?.selection;
      if (
        !s ||
        !/^--[\w-]+$/.test(s.token) ||
        typeof s.at !== "string" ||
        data.source !== (await fingerprint())
      )
        return;
      return { token: s.token, at: s.at, digest: s.digest, property: s.property };
    },
    async resume(): Promise<Message[]> {
      const data = await load();
      if (!data || data.source !== (await fingerprint())) throw new CliError("stale");
      return data.history.map(({ role, content }: { role: string; content: string }) => ({ role, content }));
    },
    async clear() {
      await check();
      await rm(file, { force: true });
    },
    async show() {
      const data = await load();
      return data && { history: data.history, stale: data.source !== (await fingerprint()) };
    },
  };
}
