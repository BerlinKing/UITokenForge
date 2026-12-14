import { matcher, discovery } from "./discovery.js";
import { CliError, type ModelRequest } from "./provider.js";
import type { Call } from "./task.js";
type Fields = Record<string, "text" | "line" | "page" | readonly string[]>;
type Entry = {
  definition: ModelRequest["tools"][number];
  fields: Fields;
  effect: "read" | "proposal" | "approval";
  version: 1;
  output: "evidence/1";
  timeout: number;
  retry: boolean;
  external: "summary";
  cost: number;
};
export type Args = Record<string, string | number>;
const query = { query: "text", page: "page" } as const;
export class Registry {
  private entries = new Map<string, Entry>();
  add(name: string, description: string, fields: Fields = {}, effect: Entry["effect"] = "read") {
    if (this.entries.has(name)) throw new CliError("denied");
    const properties = Object.fromEntries(
      Object.entries(fields).map(([key, type]) => [
        key,
        type === "line"
          ? { type: "integer", minimum: 1, maximum: 200000 }
          : type === "page"
            ? { type: "integer", minimum: 0, maximum: 100 }
            : type === "text"
              ? { type: "string" }
              : { type: "string", enum: type },
      ]),
    );
    this.entries.set(name, {
      definition: {
        name,
        description,
        parameters: {
          type: "object",
          properties,
          required: Object.keys(fields),
          additionalProperties: false,
        },
      },
      fields,
      effect,
      version: 1,
      external: "summary",
      output: "evidence/1",
      timeout: effect === "approval" ? 300000 : 60000,
      retry: effect === "read",
      cost: 1,
    });
  }
  // A read may still change the selected target, ask for consent or stage a
  // proposal. Only independent tools may share a model response.
  canGroup(name: string, scope: string) {
    if (this.entries.get(name)?.effect !== "read") return false;
    return (
      [
        "map",
        "design",
        "init",
        "read",
        "read_file",
        "list_directory",
        ...discovery,
        "git_diff",
        "git_status",
      ].includes(name) ||
      (scope === "." && ["changes", "recon", "sweep"].includes(name))
    );
  }
  definitions() {
    return Array.from(this.entries.values(), (v) => structuredClone(v.definition));
  }
  parse(call: Call) {
    const entry = this.entries.get(call.name);
    if (!entry || typeof call.arguments !== "string" || call.arguments.length > 2048)
      throw new CliError("denied");
    let args: Args;
    try {
      args = JSON.parse(call.arguments);
    } catch {
      throw new CliError("denied");
    }
    if (!args || Array.isArray(args) || typeof args !== "object") throw new CliError("denied");
    // Normalize only lossless numeric values on read-only requests. Never
    // infer a path, handle, choice, write parameter or approval.
    if (entry.effect === "read") {
      if (
        entry.fields.page === "page" &&
        !Object.hasOwn(args, "page") &&
        !Object.hasOwn(entry.fields, "handle")
      )
        args.page = 0;
      for (const [key, type] of Object.entries(entry.fields)) {
        const v = args[key];
        if ((type === "line" || type === "page") && typeof v === "string" && /^(0|[1-9]\d{0,5})$/.test(v))
          args[key] = Number(v);
      }
    }
    if (Object.keys(args).length !== Object.keys(entry.fields).length) throw new CliError("denied");
    for (const [key, type] of Object.entries(entry.fields)) {
      const v = args[key];
      if (
        !Object.hasOwn(args, key) ||
        (type === "line"
          ? typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > 200000
          : type === "page"
            ? typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > 100
            : typeof v !== "string" ||
              v.length > 256 ||
              /[\x00-\x1f]/.test(v) ||
              (type !== "text" && !type.includes(v)))
      )
        throw new CliError("denied");
    }
    if (call.name === "regex" || call.name === "glob") matcher(call.name, String(args.query));
    return args;
  }
}
export function registerDiscovery(r: Registry) {
  r.add("glob", "Scope-relative file glob (* ** ? {ts,tsx}). Page from 0.", query);
  r.add("regex", "RE2 pattern per line. Page from 0.", query);
  const symbol = { handle: "text", query: "text", page: "page" } as const;
  r.add("definition", "JS/TS definition of query identifier on returned handle line.", symbol);
  r.add("symbol_references", "JS/TS references of query identifier on returned handle line.", symbol);
}
export const domains = {
  map: "Inspect page and component JSX, controls, event bindings and shared consumers. Returns page and component handles for read.",
  changes: "Only for explicit Git diff or change review requests. Never for product discovery.",
  design:
    "Inspect design systems, component variants, state styles, design scales and light/dark differences. Local static evidence only.",
  init: "Discover project conventions and theme candidates.",
  recon: "Investigate the user supplied annotated UI scope.",
  sweep: "Scan against the user supplied confirmed policy.",
};
export function registry(pinned: boolean, action?: string) {
  const r = new Registry();
  const property = ["color", "background-color", "border-color"];
  r.add(
    "trace_color",
    "Trace the selected element's CSS property. Without an explicit selection first locate or select a control.",
    { property },
  );
  if (pinned) return r;
  if (action)
    r.add(
      "execute",
      "Request terminal review for the current preview. Only the operator can approve.",
      { action: [action] },
      "approval",
    );
  r.add(
    "assets",
    "Check a user-named icon, image, component file, style, CSS class or Token for consumers, public exports and isolated trial eligibility.",
    { name: "text" },
  );
  r.add(
    "preview",
    "Draft a local coverage matrix and exact migration preview for a user-named CSS variable or current.",
    { token: "text" },
    "proposal",
  );
  r.add(
    "consumers",
    "Reverse lookup for a CSS variable from the question or use current for the traced Token.",
    { token: "text" },
  );
  r.add(
    "plan",
    "Propose or revise steps as a comma-separated list of locate,inspect,compare,consumers,preview,verify,recover,deliver.",
    { steps: "text" },
    "proposal",
  );
  r.add(
    "snippet",
    "Request a redacted window only when summaries are insufficient. Requires the user's separate local approval.",
    { handle: "text" },
  );
  for (const [k, v] of Object.entries(domains)) r.add(k, v);
  r.add(
    "files",
    "List project source files by partial name. Empty query lists all. Pages start at zero.",
    query,
  );
  r.add("search", "Find literal text in source, paged from zero. Returns local handles.", query);
  r.add("references", "Find exact symbol or CSS token occurrences. Pages start at zero.", query);
  r.add("locate", "Locate a button by label e.g. Save. A unique result selects it for trace_color.", query);
  r.add("read", "Inspect a source window near a handle from a previous tool. Page from zero.", {
    handle: "text",
    page: "page",
  });
  r.add("select", "Select a JSX element by a returned handle.", { handle: "text" });
  registerDiscovery(r);
  r.add(
    "task_list",
    "Show current plan, evidence, gaps and remaining steps. Cannot approve or mark work complete.",
  );
  r.add("git_diff", "Tracked code change counts by file. Use for requested Git review only.", {
    area: ["staged", "unstaged"],
    page: "page",
  });
  r.add("git_status", "Read working tree status.");
  return r;
}
