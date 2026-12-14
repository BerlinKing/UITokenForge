import { stripVTControlCharacters } from "node:util";
import { discovery, type SearchMode } from "./discovery.js";
import { Registry, registerDiscovery, type Args } from "./registry.js";
import { Workspace } from "./workspace.js";
import { CliError } from "./provider.js";
import type { Observation } from "./survey.js";

export function sourceTools() {
  const r = new Registry();
  const query = { query: "text", page: "page" } as const;
  r.add(
    "list_directory",
    "List directories and code files. Use . for the authorized root, otherwise a relative directory. Page from zero.",
    { directory: "text", page: "page" },
  );
  r.add("files", "List source files by partial path. Empty query lists all. Page from zero.", query);
  r.add(
    "search",
    "Find literal text. Returns file handles and matching line numbers. Page from zero.",
    query,
  );
  r.add("references", "Find exact identifiers. Page from zero.", query);
  r.add(
    "read_file",
    "Read up to 40 numbered lines from a returned handle, start at absolute line 1 or later.",
    { handle: "text", start: "line", end: "line" },
  );
  registerDiscovery(r);
  return r;
}

const sensitive =
  /-----BEGIN [^\n]*PRIVATE KEY|\bsk-[\w-]{8,}|bearer\s+\S+|(?:password|secret|api[_-]?key|access[_-]?token)["']?\s*[:=]\s*["'`]|:\/\/[^/\s]+:[^/\s]+@/i;

export class SourceReview {
  private cites = new Map<string, { file: string; handle: string }>();
  private allowed = new Set<string>();
  private seen = new Set<string>();

  constructor(private ws: Workspace) {}

  canRead(handle: string) {
    return this.allowed.has(handle);
  }
  async inspect(
    name: string,
    args: Args,
    prepared?: Awaited<ReturnType<Workspace["lookup"]>>,
  ): Promise<{ result: Observation; summary: Record<string, unknown> }> {
    if (name === "list_directory") {
      const { items, more } = await this.ws.listDirectory(String(args.directory), Number(args.page));
      const visible = items.filter((item) => !sensitive.test(item.name));
      return {
        result: {
          tool: name,
          status: more ? "partial" : "static",
          counts: { entries: visible.length },
          evidence: visible,
          message: "目录项 " + visible.map((item) => item.name).join("、"),
          omitted: Number(more),
        },
        summary: { items: visible, more },
      };
    }
    if (name !== "read_file") {
      if (!discovery.some((n) => n === name)) throw new CliError("denied");
      const { hits, more, skipped } = await this.ws.search(
        String(args.query),
        Number(args.page),
        name as SearchMode,
        args.handle as string | undefined,
      );
      const items = hits
        .filter((h) => !sensitive.test(h.file))
        .map(({ file, line, handle }) => {
          this.allowed.add(handle);
          return { file, line, handle };
        });
      return {
        result: {
          tool: name,
          status: more || skipped ? "partial" : "static",
          counts: { matches: items.length, skipped },
          evidence: items,
          omitted: Number(more),
          message: "源码位置",
        },
        summary: { items, more, nextPage: more ? Number(args.page) + 1 : null },
      };
    }
    const handle = String(args.handle),
      start = Number(args.start),
      end = Number(args.end);
    if (!this.allowed.has(handle) || end < start || end - start >= 40) throw new CliError("denied");
    const { file, text } = prepared ?? (await this.ws.lookup(handle));
    if (
      sensitive.test(text) ||
      [process.env.GOVERN_UI_COMPAT_KEY, process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY].some(
        (key) => key && text.includes(key),
      )
    )
      throw new CliError("denied");
    const rows = text.split("\n");
    const lines = rows.slice(start - 1, end).flatMap((raw, i) => {
      const line = start + i;
      if (this.seen.has(file + ":" + line)) return [];
      this.seen.add(file + ":" + line);
      return [{ line, text: stripVTControlCharacters(raw.slice(0, 360)), truncated: raw.length > 360 }];
    });
    return {
      result: {
        tool: name,
        status: lines.some((l) => l.truncated) || !lines.length ? "partial" : "static",
        counts: { lines: lines.length },
        evidence: lines.map(({ line }) => ({ file, line, handle })),
        message: "本地查阅",
        omitted: 0,
      },
      summary: {
        file,
        lines,
        totalLines: rows.length,
        nextStart: end < rows.length ? end + 1 : null,
        noNewLines: !lines.length,
      },
    };
  }

  record(id: string, result: Observation) {
    if (result.tool !== "read_file") return;
    for (const row of result.evidence) {
      const { file, line, handle } = row as { file: string; line: number; handle: string };
      this.cites.set(id + ":" + line, { file, handle });
    }
  }

  async render(text: string) {
    const verified = new Set<string>();
    const report: string[] = [];
    let omitted = 0;
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const ids = [...line.matchAll(/\[(E\d+:\d+)\]/g)].map((m) => m[1]);
      if (
        !ids.length ||
        ids.some((id) => !this.cites.has(id)) ||
        /\[E\d|\.[cm]?[jt]sx?\s*:\d|\x1b/.test(line.replace(/\[E\d+:\d+\]/g, ""))
      ) {
        omitted++;
        continue;
      }
      report.push(
        line.replace(/\[(E\d+:\d+)\]/g, (_, id: string) => {
          const hit = this.cites.get(id)!;
          verified.add(hit.handle);
          return "[" + hit.file + ":" + id.split(":")[1] + "]";
        }),
      );
    }
    if (!report.length) return;
    for (const handle of verified) await this.ws.lookup(handle);
    if (omitted) report.push("已略去未附有效源码引用的行。");
    return report.join("\n");
  }
}
