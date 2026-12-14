import path from "node:path";
import ts from "typescript";
import { RE2JS } from "re2js";
import { CliError } from "./provider.js";

export const discovery = [
  "files",
  "search",
  "references",
  "glob",
  "regex",
  "definition",
  "symbol_references",
] as const;
export type SearchMode = (typeof discovery)[number] | "locate";

export function matcher(kind: string, query: string) {
  if (kind !== "glob" && kind !== "regex") return;
  try {
    if (!query || query.length > 256) throw new Error();
    if (kind === "regex") return RE2JS.compile(query);
    if (query.startsWith("/") || query.includes("\\") || query.split("/").includes("..")) throw new Error();
    const pattern = query
      .replace(/^\.\//, "")
      .match(/\*\*\/|\*\*|\*|\?|\{[\w.,-]+\}|./gu)
      ?.map((token) => {
        if (token === "**/") return "(?:.*/)?";
        if (token === "**") return ".*";
        if (token === "*") return "[^/]*";
        if (token === "?") return "[^/]";
        if (token.startsWith("{") && token.endsWith("}"))
          return (
            "(?:" +
            token
              .slice(1, -1)
              .split(",")
              .map((x) => RE2JS.quote(x))
              .join("|") +
            ")"
          );
        return RE2JS.quote(token);
      })
      .join("");
    return RE2JS.compile("^" + pattern + "$");
  } catch {
    throw new CliError("denied");
  }
}

// TypeScript only sees the validated in-memory snapshot. Never load a project
// plugin, global type package, config file or source outside the authorized tree.
export function symbolLocations(
  sources: Map<string, string>,
  file: string,
  line: number,
  query: string,
  definition: boolean,
  signal: AbortSignal,
  scope: string,
  aliases: { key: string; targets: unknown; base: string }[],
) {
  const files = new Map([...sources].map(([name, text]) => ["/" + name, text]));
  const paths: Record<string, string[]> = Object.create(null);
  for (const { key, targets, base } of aliases) {
    if (!Array.isArray(targets)) continue;
    paths[key] = targets
      .filter((t) => typeof t === "string" && !path.isAbsolute(t))
      .map((t) => path.posix.join(scope, base, t))
      .filter((t) => !t.startsWith("../"));
  }
  const options: ts.CompilerOptions = {
    baseUrl: "/",
    paths,
    allowJs: true,
    checkJs: true,
    noLib: true,
    types: [],
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.Latest,
  };
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getCurrentDirectory: () => "/",
    getDefaultLibFileName: () => "",
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: () => "1",
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name),
    getScriptSnapshot: (name) =>
      files.has(name) ? ts.ScriptSnapshot.fromString(files.get(name)!) : undefined,
    getCancellationToken: () => ({
      isCancellationRequested: () => signal.aborted,
      throwIfCancellationRequested: () => signal.throwIfAborted(),
    }),
  });
  try {
    const name = "/" + file;
    const program = service.getProgram();
    const source = program?.getSourceFile(name);
    if (!source || line < 1 || line > source.getLineStarts().length) return [];
    const positions: number[] = [];
    function visit(n: ts.Node) {
      if (
        ts.isIdentifier(n) &&
        n.text === query &&
        source!.getLineAndCharacterOfPosition(n.getStart(source)).line === line - 1
      )
        positions.push(n.getStart(source));
      ts.forEachChild(n, visit);
    }
    visit(source);
    if (positions.length !== 1) return [];
    const defs = service.getDefinitionAtPosition(name, positions[0]) ?? [];
    const rows: ts.DocumentSpan[] = [...defs];
    if (!definition) {
      // The language service may stop at a renamed import when asked at a use site.
      // Search the underlying declaration as well as the local alias.
      const anchors = [{ fileName: name, textSpan: { start: positions[0] } }, ...defs.slice(0, 8)];
      for (const anchor of anchors) {
        signal.throwIfAborted();
        for (const group of service.findReferences(anchor.fileName, anchor.textSpan.start) ?? [])
          for (const ref of group.references) rows.push(ref);
      }
    }
    const result = new Map<string, { file: string; line: number }>();
    for (const row of rows ?? []) {
      const sf = program?.getSourceFile(row.fileName);
      if (!sf || !files.has(row.fileName)) continue;
      const line = sf.getLineAndCharacterOfPosition(row.textSpan.start).line + 1;
      result.set(row.fileName + ":" + line, { file: row.fileName.slice(1), line });
    }
    return [...result.values()];
  } finally {
    service.dispose();
  }
}
