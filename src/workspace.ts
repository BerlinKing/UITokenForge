import { matcher, symbolLocations, type SearchMode } from "./discovery.js";
import path from "node:path";
import { lstat, readdir, realpath, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CliError } from "./provider.js";
import { fingerprint } from "./task.js";
import { parseTarget, type Target } from "./tools.js";

const ignore =
  /^(?:\.|node_modules$|dist$|build$|coverage$|out$|vendor$)|(?:^|[-_.])(?:secrets?|credentials?|passwords?|private[-_]?key|env|auth[-_]?tokens?)(?:[-_.]|$)/i;
const code = /\.(?:css|scss|less|[cm]?[jt]sx?|vue|svelte|html)$/i;
const pageSize = 12;
export function safeScope(value = ".") {
  if (value === ".") return value;
  if (
    path.isAbsolute(value) ||
    /[\\\x00-\x1f]/.test(value) ||
    value.split("/").some((p) => !p || ignore.test(p))
  )
    throw new CliError("location");
  return value;
}
type Hit = { file: string; line: number; part: string; handle: string; role: string };
export class Workspace {
  // Handles identify a project, file, line and content version. Keep read
  // coverage local to this task and separate from consented snippet previews.
  private readLines = new Set<string>();
  private handles = new Map<string, { file: string; line: number; version: string }>();
  private constructor(
    readonly root: string,
    readonly scope: string,
    readonly signal: AbortSignal,
  ) {}
  static async open(root: string, scope: string | undefined, signal: AbortSignal) {
    const ws = new Workspace(await realpath(root), safeScope(scope), signal);
    await ws.resolve(ws.scope);
    return ws;
  }
  async resolve(file: string) {
    this.signal.throwIfAborted();
    safeScope(file);
    if (this.scope !== "." && file !== this.scope && !file.startsWith(this.scope + "/"))
      throw new CliError("location");
    const target = path.join(this.root, file);
    if ((await realpath(target).catch(() => "")) !== target) throw new CliError("location");
    return target;
  }
  private async text(file: string) {
    const full = await this.resolve(file);
    const info = await lstat(full);
    if (!code.test(file) || !info.isFile() || info.nlink !== 1 || info.size > 2 * 1024 * 1024)
      throw new CliError("location");
    const data = await readFile(full, { encoding: "utf8", signal: this.signal });
    if (data.includes("\0") || data.includes("\ufffd")) throw new CliError("location");
    return data;
  }
  private remember(file: string, line: number, version: string) {
    const handle = "F" + fingerprint([this.root, this.scope, file, line, version]).slice(0, 18);
    this.handles.set(handle, { file, line, version });
    return handle;
  }
  async source(file: string, line = 1) {
    const text = await this.text(file);
    return { text, handle: this.remember(file, line, fingerprint(text)) };
  }
  hasHandle(handle: string) {
    return this.handles.has(handle);
  }
  async lookup(handle: string) {
    const hit = this.handles.get(handle);
    if (!hit) throw new CliError("denied");
    const text = await this.text(hit.file);
    if (fingerprint(text) !== hit.version) throw new CliError("stale");
    return { ...hit, text };
  }
  async target(handle: string): Promise<Target> {
    const { file, line } = await this.lookup(handle);
    return parseTarget(file + ":" + line);
  }
  async listDirectory(relative: string, page: number) {
    const file = relative === "." ? this.scope : path.join(this.scope, safeScope(relative));
    const full = await this.resolve(file);
    if (!(await lstat(full)).isDirectory()) throw new CliError("location");
    const items = (await readdir(full, { withFileTypes: true }))
      .filter(
        (e) =>
          !ignore.test(e.name) &&
          !/[\\\x00-\x1f]/.test(e.name) &&
          (e.isDirectory() || (e.isFile() && code.test(e.name))),
      )
      .map((e) => ({ name: e.name, directory: e.isDirectory() }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { items: items.slice(page * 40, (page + 1) * 40), more: items.length > (page + 1) * 40 };
  }
  async search(query: string, page: number, mode: SearchMode, handle?: string) {
    const pattern = matcher(mode, query);
    const pathMode = mode === "glob" || mode === "files";
    const anchor =
      mode === "definition" || mode === "symbol_references" ? await this.lookup(handle ?? "") : undefined;
    const sources = new Map<string, string>();
    if (anchor) sources.set(anchor.file, anchor.text);
    const rows: Hit[] = [];
    const queue = [this.scope];
    let bytes = anchor ? Buffer.byteLength(anchor.text) : 0,
      skipped = 0,
      visited = 0;
    const needle = query.trim().toLowerCase();
    if (!needle && mode !== "files") throw new CliError("denied");
    const labels = mode === "locate" && /保存|save/i.test(needle) ? ["保存", "save"] : [needle];
    while (queue.length && rows.length <= (page + 1) * pageSize) {
      this.signal.throwIfAborted();
      if (++visited > 12000 || bytes > 32 * 1024 * 1024) {
        skipped++;
        break;
      }
      const file = queue.pop()!;
      const full = await this.resolve(file);
      if ((await lstat(full)).isDirectory()) {
        const entries = (await readdir(full, { withFileTypes: true })).sort((a, b) =>
          b.name.localeCompare(a.name),
        );
        // Visit the symbol's own package before spending the bounded index
        // on unrelated workspace packages. queue is a LIFO stack.
        if (anchor) {
          const next = path.relative(file, anchor.file).split(path.sep)[0];
          entries.sort((a, b) => Number(a.name === next) - Number(b.name === next));
        }
        for (const e of entries) {
          if (ignore.test(e.name) || /[\\\x00-\x1f]/.test(e.name)) continue;
          if (e.isSymbolicLink()) {
            skipped++;
            continue;
          }
          if (e.isDirectory() || (e.isFile() && code.test(e.name))) queue.push(path.join(file, e.name));
        }
        continue;
      }
      if (anchor && (!/\.[cm]?[jt]sx?$/i.test(file) || file === anchor.file)) continue;
      if (anchor && (sources.size >= 1200 || bytes >= 12 * 1024 * 1024)) {
        skipped++;
        break;
      }
      if (mode === "glob" && !pattern!.test(path.relative(this.scope, file))) continue;
      if (mode === "files" && !file.toLowerCase().includes(needle)) continue;
      if (mode === "locate" && !/\.[jt]sx$/i.test(file)) continue;
      let text;
      try {
        text = await this.text(file);
      } catch {
        this.signal.throwIfAborted();
        skipped++;
        continue;
      }
      bytes += Buffer.byteLength(text);
      if (anchor) {
        if (bytes > 12 * 1024 * 1024) {
          skipped++;
          break;
        }
        sources.set(file, text);
        continue;
      }
      const version = fingerprint(text);
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const part = lines[i];
        if (!pathMode && !(pattern ? pattern.test(part) : labels.some((q) => part.toLowerCase().includes(q))))
          continue;
        if (
          mode === "references" &&
          !part.split(/[^\p{L}\p{N}_$-]+/u).some((v) => v.toLowerCase() === needle)
        )
          continue;
        let index = i;
        if (mode === "locate") {
          while (index > 0 && i - index < 10 && !/<(?:button|Button)\b/.test(lines[index])) index--;
          if (!/<(?:button|Button)\b/.test(lines[index])) continue;
        }
        const handle = this.remember(file, index + 1, version);
        if (!rows.some((row) => row.handle === handle))
          rows.push({
            file,
            line: index + 1,
            handle,
            part: pathMode ? "" : part.trim().slice(0, 240),
            role: /<button\b/.test(lines[index])
              ? "control"
              : /<[A-Z]/.test(lines[index])
                ? "component"
                : /import|export/.test(part)
                  ? "module"
                  : file.endsWith(".css")
                    ? "style"
                    : "source",
          });
        if (pathMode || rows.length > (page + 1) * pageSize) break;
      }
    }
    if (anchor) {
      const { aliasResolver } = await import(new URL("../scripts/lib/product-map.mjs", import.meta.url).href);
      const aliases = await aliasResolver(await this.resolve(this.scope))(
        path.relative(this.scope, anchor.file),
      );
      const locations = symbolLocations(
        sources,
        anchor.file,
        anchor.line,
        query,
        mode === "definition",
        this.signal,
        this.scope,
        aliases,
      );
      const versions = new Map<string, string>();
      for (const { file, line } of locations.slice(0, (page + 1) * pageSize + 1)) {
        const text = sources.get(file)!;
        if (!versions.has(file)) versions.set(file, fingerprint(text));
        rows.push({
          file,
          line,
          handle: this.remember(file, line, versions.get(file)!),
          role: mode,
          part: "",
        });
      }
    }
    const hits = rows.slice(page * pageSize, (page + 1) * pageSize);
    return { hits, skipped, more: rows.length > (page + 1) * pageSize };
  }
  async lines(handle: string, page: number) {
    const { file, line, text } = await this.lookup(handle);
    const all = text.split("\n"),
      start = Math.max(0, line - 5) + page * pageSize;
    const version = fingerprint(text);
    return {
      hits: all.slice(start, start + pageSize).map((s, i) => ({
        file,
        line: start + i + 1,
        part: s.slice(0, 240),
        role: /<button\b/.test(s) ? "control" : "source",
        handle: this.remember(file, start + i + 1, version),
      })),
      more: start + pageSize < all.length,
      skipped: 0,
    };
  }
  async readWindow(handle: string, page: number) {
    return this.consume(await this.lines(handle, page));
  }
  consume(window: Awaited<ReturnType<Workspace["lines"]>>) {
    const hits = window.hits.filter((hit) => !this.readLines.has(hit.handle));
    for (const hit of hits) this.readLines.add(hit.handle);
    return { ...window, hits };
  }
  async gitDiff(staged: boolean, page: number) {
    const { stdout } = await promisify(execFile)(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "diff",
        "--relative",
        "--numstat",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        ...(staged ? ["--cached"] : []),
        "--",
        this.scope,
      ],
      {
        cwd: this.root,
        signal: this.signal,
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
        env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_LITERAL_PATHSPECS: "1" },
      },
    );
    const rows = stdout.split("\0").flatMap((raw) => {
      const match = raw.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (!match) return [];
      const [, added, removed, file] = match;
      try {
        safeScope(file);
      } catch {
        return [];
      }
      if (
        !code.test(file) ||
        (this.scope !== "." && file !== this.scope && !file.startsWith(this.scope + "/"))
      )
        return [];
      return [
        {
          file,
          added: added === "-" ? null : Number(added),
          removed: removed === "-" ? null : Number(removed),
        },
      ];
    });
    return {
      rows: rows.slice(page * pageSize, (page + 1) * pageSize),
      more: rows.length > (page + 1) * pageSize,
    };
  }
  async gitStatus() {
    const args = [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--",
      this.scope,
    ];
    const { stdout } = await promisify(execFile)("git", args, {
      cwd: this.root,
      signal: this.signal,
      timeout: 5000,
      env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_LITERAL_PATHSPECS: "1" },
    });
    return stdout
      .split("\0")
      .filter(Boolean)
      .filter((s) =>
        s
          .slice(3)
          .split("/")
          .every((v) => !ignore.test(v)),
      );
  }
}
