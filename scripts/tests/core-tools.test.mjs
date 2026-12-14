import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { matcher } from "../../dist/discovery.js";
import { Workspace } from "../../dist/workspace.js";
import { askAgent, chat } from "../../dist/agent.js";
import { SourceReview } from "../../dist/source.js";
import { registry } from "../../dist/registry.js";
import { parallelReads } from "../../dist/scheduler.js";
import { openAI, reportedUsage, CliError } from "../../dist/provider.js";
import { alternative } from "../../dist/adapters.js";
import { budgetProvider } from "../../dist/survey.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "govern-architecture-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(path.join(root, "app"));
  const put = (f, s) => writeFile(path.join(root, f), s);
  await put("app/ui.ts", "export function save(){return 1}");
  await put(
    "app/page.tsx",
    'import {save as commit} from "./ui";\nexport const App=()=> <button onClick={commit}>Save</button>',
  );
  await put("app/extra.ts", "export function save(){return 2}\nsave()");
  await put("app/credentials.ts", "const save=1");
  await put("outside.ts", "export const hidden=1");
  await symlink(path.join(root, "outside.ts"), path.join(root, "app/link.ts"));
  const ws = await Workspace.open(root, "app", new AbortController().signal);
  return { root, put, ws };
}
const call = (name, args, id = name) => ({ role: "call", name, arguments: JSON.stringify(args), id });
test("glob, RE2 and TypeScript use the authorized snapshot and respect renamed symbols", async (t) => {
  const { ws, put } = await fixture(t);
  assert.ok(matcher("glob", "**/🔍.ts").matcher("app/🔍.ts").matches());
  const files = await ws.search("**/*.{ts,tsx}", 0, "glob");
  assert.deepEqual(
    files.hits.map((x) => x.file),
    ["app/extra.ts", "app/page.tsx", "app/ui.ts"],
  );
  const results = await ws.search("onClick=\\{commit\\}", 0, "regex");
  assert.equal(results.hits.length, 1);
  const handle = results.hits[0].handle;
  const defs = await ws.search("commit", 0, "definition", handle);
  assert.deepEqual(
    defs.hits.map((h) => [h.file, h.line]),
    [["app/ui.ts", 1]],
  );
  const refs = await ws.search("commit", 0, "symbol_references", handle);
  assert.ok(refs.hits.some((h) => h.file === "app/page.tsx" && h.line === 2));
  assert.ok(refs.hits.some((h) => h.file === "app/ui.ts"));
  assert.ok(!refs.hits.some((h) => h.file === "app/extra.ts"));
  await assert.rejects(ws.search("../**", 0, "glob"), { code: "denied" });
  await assert.rejects(ws.search("(?=bad)", 0, "regex"), { code: "denied" });
  await put("app/page.tsx", "export const App=()=>null");
  await assert.rejects(ws.search("commit", 0, "definition", handle), { code: "stale" });
});
test("source discovery permits reading only returned locations", async (t) => {
  const { ws } = await fixture(t);
  const review = new SourceReview(ws);
  const { summary } = await review.inspect("regex", { query: "onClick", page: 0 });
  const r = await review.inspect("definition", { query: "commit", handle: summary.items[0].handle, page: 0 });
  assert.equal(r.summary.items[0].file, "app/ui.ts");
  assert.equal(
    (await review.inspect("read_file", { handle: r.summary.items[0].handle, start: 1, end: 1 })).summary.lines
      .length,
    1,
  );
});
test("Git diff separates tracked scopes and stages and does not send file names", async (t) => {
  const { ws, root, put } = await fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  await put("app/ui.ts", "export function save(){return 3}\n");
  git("add", "app/ui.ts");
  await put("app/extra.ts", "export function save(){return 2}\nsave()\nsave()");
  await put("app/credentials.ts", "do not send");
  await put("outside.ts", "changed");
  assert.deepEqual((await ws.gitDiff(true, 0)).rows, [{ file: "app/ui.ts", added: 1, removed: 1 }]);
  const result = await ws.gitDiff(false, 0);
  assert.deepEqual(
    result.rows.map((r) => r.file),
    ["app/extra.ts"],
  );
  let n = 0;
  const r = await askAgent({
    root,
    scope: "app",
    question: "检查本次改动",
    notice() {},
    session: {
      model: "local",
      provider: {
        generate: async (req) => {
          assert.doesNotMatch(JSON.stringify(req), /extra\.ts|credentials\.ts|outside\.ts|ui\.ts/);
          if (!n++)
            return {
              text: "",
              calls: [
                call("git_diff", { area: "staged", page: 0 }),
                call("git_diff", { area: "unstaged", page: 0 }, "other"),
              ],
            };
          return { text: "DONE", calls: [] };
        },
      },
    },
  });
  assert.deepEqual(
    r.observations.map((o) => o.evidence[0].file),
    ["app/ui.ts", "app/extra.ts"],
  );
});
test("bounded workers preserve order and stop scheduling on abort", async () => {
  let count = 0,
    max = 0;
  const c = new AbortController();
  const ids = [1, 2, 3, 4, 5];
  const out = await parallelReads(
    ids,
    async (i) => {
      max = Math.max(max, ++count);
      await new Promise((r) => setTimeout(r, 6 - i));
      count--;
      return i;
    },
    c.signal,
  );
  assert.deepEqual(out, ids);
  assert.equal(max, 3);
  let started = 0;
  await assert.rejects(
    parallelReads(
      ids,
      async () => {
        started++;
        c.abort();
      },
      c.signal,
    ),
    { name: "AbortError" },
  );
  assert.equal(started, 1);
});
test("numeric parameter normalization never changes authorization or path arguments", () => {
  const r = registry(false, "apply");
  assert.deepEqual(r.parse(call("regex", { query: "abc" })), { query: "abc", page: 0 });
  assert.equal(r.parse(call("search", { query: "abc", page: "5" })).page, 5);
  for (const c of [
    call("search", { query: "abc", page: "-1" }),
    call("execute", { action: "apply", approved: true }),
    call("glob", { query: "../**" }),
    call("regex", { query: "(" }),
  ])
    assert.throws(() => r.parse(c), { code: "denied" });
});
test("anonymous discovery and task list keep paths and source local", async (t) => {
  const { root } = await fixture(t);
  const commands = ["查找保存操作", "/tasks", "/exit"],
    log = [];
  let n = 0;
  await chat(
    {
      root,
      scope: "app",
      model: "test",
      allowNetwork: true,
      notice: (s) => log.push(s),
      prompt: async () => commands.shift(),
    },
    (r) => log.push(r.message),
    {
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({
        generate: async (req) => {
          assert.doesNotMatch(JSON.stringify(req), /app\/page|app\/ui|function save|<button/);
          n++;
          if (n === 1)
            return {
              text: "",
              calls: [call("regex", { query: "onClick" }), call("glob", { query: "**/*.tsx" })],
            };
          if (n === 2) {
            const handle = JSON.parse(req.messages.at(-2).output).hits[0].handle;
            return { text: "", calls: [call("definition", { query: "commit", handle, page: "0" })] };
          }
          if (n === 3) return { text: "", calls: [call("task_list", {})] };
          assert.equal(JSON.parse(req.messages.at(-1).output).receipts.length, 3);
          return { text: "DONE", calls: [] };
        },
      }),
    },
  );
  assert.match(log.join("\n"), /app\/ui.ts:1/);
  assert.match(log.join("\n"), /工具步数 4\/20/);
  assert.match(log.join("\n"), /工具缺口 (无|E\d+)/);
  assert.equal(n, 4);
});
test("usage counts provider cache categories and charges failed responses before retry", async (t) => {
  const usage = reportedUsage(
    {
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 3,
        output_tokens: 7,
      },
    },
    "anthropic",
  );
  assert.deepEqual(usage, { input: 18, output: 7, cached: 5, cacheWrite: 3 });
  assert.deepEqual(
    reportedUsage(
      { usage: { prompt_tokens: 20, prompt_cache_hit_tokens: 10, completion_tokens: 5 } },
      "compatible",
    ),
    { input: 20, output: 5, cached: 10 },
  );
  assert.equal(
    reportedUsage(
      { usage: { input_tokens: 2, input_tokens_details: { cached_tokens: 5 }, output_tokens: 0 } },
      "openai",
    ),
    undefined,
  );
  for (const [i, key] of ["INPUT", "OUTPUT", "CACHE_READ", "CACHE_WRITE"].entries()) {
    const name = "GOVERN_UI_" + key + "_USD_PER_MILLION",
      old = process.env[name];
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
    process.env[name] = String(i + 1);
  }
  let n = 0;
  const provider = alternative("anthropic", "https://example.invalid", "fake", async () =>
    ++n === 1
      ? Response.json(
          {
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 5,
              cache_creation_input_tokens: 3,
              output_tokens: 7,
            },
          },
          { status: 503 },
        )
      : Response.json({ content: [], usage: { input_tokens: 10, output_tokens: 3 } }),
  );
  const meter = budgetProvider(provider, 2000, true, 1);
  const req = { model: "test", tools: [], messages: [] };
  await meter.generate(req);
  assert.equal(meter.usage.usdEstimate, 67 / 1_000_000);
  assert.equal(meter.usage.failedRequests, 1);
  assert.equal(meter.spent, 38);
  const unknown = budgetProvider(
    {
      generate: async () => {
        throw new CliError("service");
      },
    },
    2000,
    true,
    1,
  );
  await assert.rejects(unknown.generate(req), { code: "service" });
  assert.equal(unknown.usage.unknownRequests, 1);
  assert.equal(unknown.usage.usdEstimate, null);
  await assert.rejects(unknown.generate(req), { code: "budget" });
  const incomplete = budgetProvider(
    openAI("x", async () =>
      Response.json({ status: "incomplete", usage: { input_tokens: 50, output_tokens: 5 } }),
    ),
  );
  await assert.rejects(incomplete.generate(req), { code: "response" });
  assert.equal(incomplete.spent, 55);
});

test("symbol lookup honors scoped aliases without using external paths", async (t) => {
  const { ws, put } = await fixture(t);
  await put("app/tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }));
  await put("app/page.tsx", 'import {save as commit} from "@/ui";\ncommit();');
  const handle = (await ws.search("commit()", 0, "search")).hits[0].handle;
  const found = await ws.search("commit", 0, "definition", handle);
  assert.deepEqual(
    found.hits.map((h) => h.file),
    ["app/ui.ts"],
  );
});

test("one malformed pattern can be corrected without any tool dispatch or scope expansion", async (t) => {
  const { root } = await fixture(t);
  const notices = [];
  let n = 0;
  const result = await askAgent({
    root,
    scope: "app",
    question: "定位按钮",
    notice: (s) => notices.push(s),
    session: {
      model: "local",
      provider: {
        generate: async (req) => {
          n++;
          if (n === 1) return { text: "", calls: [call("regex", { query: "(" })] };
          if (n === 2) {
            assert.match(req.messages.at(-1).output, /RE2/);
            return { text: "", calls: [call("regex", { query: "onClick" }, "fixed")] };
          }
          return { text: "DONE", calls: [] };
        },
      },
    },
  });
  assert.equal(notices.length, 1);
  assert.match(result.message, /app\/page.tsx:2/);
  assert.equal(result.task.budget.attempted, 2);
});
