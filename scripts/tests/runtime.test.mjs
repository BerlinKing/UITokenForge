import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Task } from "../../dist/task.js";
import { inventory, draft, coverage } from "../lib/coverage.mjs";
import { investigate } from "../lib/investigate.mjs";
const root = fileURLToPath(new URL("./fixtures/agent", import.meta.url));

test("R12 replay distinguishes a narrow scan from a complete consumer inventory", async () => {
  const inv = await inventory(root);
  const narrow = await investigate(root, "map", { scope: "packages" });
  const full = await investigate(root, "map");
  assert.equal(narrow.counts.pages, 0);
  assert.equal(full.counts.pages, 2);
  assert.ok(
    full.evidence.some(
      (e) => e.file === "apps/settings/Page.tsx" && e.line === 3 && e.reason === "dynamic-class",
    ),
  );
  const m = draft(inv, "--color-action");
  assert.equal(m.functions.length, 2);
  assert.equal(coverage(inv, m).accepted, false);
  assert.equal((await inventory(root)).source, inv.source);
});

test("R13 plan revisions cannot import authority, fabricate results or reuse IDs", () => {
  const task = new Task("save", ".");
  const c = { id: "a", name: "map" };
  assert.throws(() => task.record(c, {}, "rev", "static", {}));
  task.plan(["locate", "compare"]);
  task.begin(c);
  assert.equal(task.record(c, {}, "rev", "static", {}), "E1");
  assert.throws(() => task.begin(c));
  assert.throws(() => task.plan(["shell"]));
  const snapshot = task.snapshot("pause");
  snapshot.steps[0].status = "verified";
  assert.equal(task.snapshot("pause").steps[0].status, "static");
  assert.equal(Task.readOnly({ ...snapshot, approved: true }).readOnly, true);
  assert.throws(() => Task.readOnly({ schema: "unknown" }));
});

import { askAgent } from "../../dist/agent.js";
import { replay } from "../../dist/provider.js";
import { Workspace } from "../../dist/workspace.js";
import { cp, mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
const call = (name, args = {}, id = name) => ({
  usage: { input: 2000, output: 50 },
  text: "",
  calls: [{ role: "call", name, id, arguments: JSON.stringify(args) }],
});
const end = (text = "DONE") => ({ text, calls: [] });
const run = (replies, options = {}) =>
  askAgent({
    root,
    question: "保存按钮的文字颜色来自哪里？",
    notice() {},
    session: { model: "test", provider: replay(replies) },
    ...options,
  });
const locate = call("locate", { query: "保存", page: 0 });
const color = call("trace_color", { property: "color" });
test("AC23 locates from label, traces theme without path and records tool IDs", async () => {
  const r = await run([locate, color, end('{"focus":"theme","evidence":[1,3,4]}')]);
  assert.equal(r.trace.location, "packages/ui/Button.tsx:4");
  assert.equal(r.focus, "theme");
  assert.deepEqual(
    r.task.steps.map((s) => s.id),
    ["locate", "trace_color"],
  );
});
test("R15 R16 scope, stale handles, symlinks, redaction, duplicate labels and paging", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "read-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  await cp(root, dir, { recursive: true });
  await writeFile(path.join(dir, "secrets.ts"), "const save=1");
  await symlink(path.join(dir, "packages/ui"), path.join(dir, "alias"));
  await writeFile(path.join(dir, "other.tsx"), "<button>Save</button>");
  assert.equal((await run([locate], { root: dir })).status, "needs-location");
  const w = await Workspace.open(dir, "packages/ui", new AbortController().signal);
  await assert.rejects(w.resolve("other.tsx"));
  const x = await w.search("Save", 0, "locate");
  assert.equal(x.hits.length, 1);
  const id = x.hits[0].handle;
  await assert.rejects((await Workspace.open(dir, ".", w.signal)).lookup(id));
  await writeFile(path.join(dir, x.hits[0].file), "changed");
  await assert.rejects(w.lookup(id), { code: "stale" });
  await assert.rejects(run([call("files", { query: "", page: -1 })]), { code: "denied" });
  await assert.rejects(run([call("map", { write: true })]), { code: "denied" });
  await assert.rejects(run([call("read", { handle: "../a", page: 0 })]), { code: "denied" });
});
test("AC24-25 revises plans across six useful steps and rejects invented citations", async () => {
  const r = await run([
    call("plan", { steps: "locate,inspect" }),
    locate,
    color,
    call("plan", { steps: "consumers,compare,deliver" }, "revise"),
    call("consumers", { token: "current" }),
    call("map"),
    end('{"claims":["E5.retain","E6.gaps"]}'),
  ]);
  assert.equal(r.task.plans.length, 3);
  assert.equal(r.task.steps.length, 6);
  assert.match(r.message, /不能直接删除/);
  assert.match(r.message, /dynamic-class/);
  const bad = await run([call("map"), end('{"claims":["E5.verified"],"answer":"fake"}')]);
  assert.doesNotMatch(bad.message, /fake/);
  assert.match(bad.message, /仅展示工具/);
});
test("AC28 repeated tool with different parameters continues, budget and stalls stop", async () => {
  const q = (v, id) => call("search", { query: v, page: 0 }, id);
  const r = await run([q("Save", "one"), q("Button", "two"), q("Button", "three")]);
  assert.equal(r.observations.length, 2);
  assert.match(r.message, /无新进展/);
  const limited = await run([q("Save", "one"), q("Button", "two")], { maxSteps: 1 });
  assert.equal(limited.task.steps.length, 1);
  assert.match(limited.message, /预算/);
});
test("AC25 long chat rechecks a prior selection without leaking source", async (t) => {
  const { chat } = await import("../../dist/agent.js");
  const home = await mkdtemp(path.join(tmpdir(), "conversation-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const questions = [
    "保存按钮的文字颜色来自哪里",
    "主题",
    "入口",
    "页面",
    "约定",
    "这个 Token 能删除吗",
    "/exit",
  ];
  const results = [],
    requests = [];
  const model = replay([
    locate,
    color,
    end('{"focus":"source","evidence":[1]}'),
    ...["init", "map", "map", "init"].flatMap((k) => [call(k), end()]),
    call("consumers", { token: "current" }),
    end(),
  ]);
  await chat(
    { root, model: "test", allowNetwork: true, prompt: async () => questions.shift(), notice() {} },
    (r) => results.push(r),
    {
      home,
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({
        generate(req) {
          requests.push(req);
          return model.generate(req);
        },
      }),
    },
  );
  assert.equal(results.at(-1).observations[0].counts.usages, 2);
  assert.match(JSON.stringify(requests.at(-1)), /保存按钮/);
  assert.doesNotMatch(JSON.stringify(requests), /Button.tsx|\.button.primary|action|#5144/);
});
test("snippet is opt-in for a specific endpoint and a rejection sends no source", async () => {
  const requests = [];
  const provider = {
    async generate(req) {
      requests.push(req);
      if (requests.length === 1) return locate;
      if (requests.length === 2)
        return call("snippet", { handle: JSON.parse(req.messages.at(-1).output).hits[0].handle });
      return end();
    },
  };
  let prompt = "";
  await run([], {
    endpoint: "https://test.invalid",
    session: { model: "test", provider },
    prompt: async (s) => {
      prompt = s;
      return "no";
    },
  });
  assert.match(prompt, /test.invalid/);
  assert.doesNotMatch(JSON.stringify(requests), /className|Button.tsx/);
  assert.equal(JSON.parse(requests[2].messages.at(-1).output).denied, true);
});

test("A3 full preview binds both callers, flags dynamic line, rejects narrow scope", async () => {
  const preview = call("preview", { token: "--color-action" });
  const options = { question: "治理 --color-action" };
  const result = await run([preview, end()], options);
  const view = result.observations[0];
  assert.equal(view.counts.functions, 2);
  assert.equal(view.counts.red, 66);
  assert.equal(view.counts.yellow, 2);
  assert.equal(view.counts.files, 0);
  assert.ok(view.evidence.some((e) => e.file === "apps/settings/Page.tsx" && e.line === 3));
  assert.equal((await run([preview], { ...options, scope: "packages" })).status, "needs-location");
  await assert.rejects(run([call("preview", { token: "--color-action", approved: true })], options));
});

import { propose, authorizePlan } from "../lib/autonomy.mjs";
test("A3 approval binds source, exact offsets, reviewed exemptions and immutable plan", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "preview-"));
  t.after(() => rm(dir, { recursive: true }));
  const css = ":root{--old:red;--new:red} button{color:var(--old)}";
  await writeFile(
    path.join(dir, "index.html"),
    '<link rel="stylesheet" href="/app.css"><button>Save</button>',
  );
  await writeFile(path.join(dir, "app.css"), css);
  const plan = await propose(dir, "--old", {
    question: "迁移 --old 到 --new",
    url: "http://localhost:3000/",
  });
  assert.deepEqual(plan.p.blocks, []);
  assert.equal(plan.p.files[0].edits[0].offset, css.lastIndexOf("--old"));
  assert.equal(await authorizePlan(dir, plan), false);
  assert.equal(await authorizePlan(dir, plan, async () => false), false);
  assert.equal(
    await authorizePlan(dir, plan, async () => {
      await writeFile(path.join(dir, "app.css"), css + " ");
      return true;
    }),
    false,
  );
});

test("Host plan can name investigation tools without executing them", async () => {
  const r = await run([
    call("plan", { steps: "locate,trace_color,compare,map,consumers,verify,deliver" }),
    locate,
    color,
    end(),
  ]);
  assert.deepEqual(r.task.plans.at(-1), [
    "locate",
    "inspect",
    "compare",
    "consumers",
    "consumers",
    "verify",
    "deliver",
  ]);
  assert.deepEqual(
    r.task.steps.map((s) => s.tool),
    ["plan", "locate", "trace_color"],
  );
});

test("A malformed prose plan grants nothing and can be corrected on the next call", async () => {
  const r = await run([
    call("plan", { steps: "trace selected button color, change files" }),
    locate,
    color,
    end(),
  ]);
  assert.equal(r.task.plans.length, 1);
  assert.equal(r.trace.location, "packages/ui/Button.tsx:4");
});

test("Missing or exhausted price budget stops before the next model call", async (t) => {
  const env = ["GOVERN_UI_INPUT_USD_PER_MILLION", "GOVERN_UI_OUTPUT_USD_PER_MILLION"];
  for (const name of env) {
    const old = process.env[name];
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
    delete process.env[name];
  }
  await assert.rejects(run([locate], { maxUSD: 1 }), { code: "budget" });
  for (const name of env) process.env[name] = "1";
  await assert.rejects(run([locate], { maxUSD: 0.001 }), {code:"budget"});
  const expensive = {...locate, usage:{input:20000,output:50}};
  const answer = await run([expensive, color], { maxUSD: 0.01 });
  assert.equal(answer.task.steps.length, 1);
  assert.equal(answer.status, "partial");
});

import { withSite } from "../lib/static-site.mjs";
import { createServer } from "node:http";
test("Static server requires an approved fixed port, limits files, closes after failure", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "serve-"));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(
    path.join(dir, "index.html"),
    '<link rel="stylesheet" href="app.css"><button>Save</button>',
  );
  await writeFile(path.join(dir, "app.css"), "button{}");
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port,
    url = "http://127.0.0.1:" + port + "/";
  const m = { port, functions: [{ states: [{ url }] }] };
  await assert.rejects(
    withSite(
      dir,
      m,
      async () => true,
      async () => {},
    ),
    { code: "EADDRINUSE" },
  );
  await new Promise((resolve) => probe.close(resolve));
  await assert.rejects(
    withSite(
      dir,
      m,
      async () => false,
      async () => {},
    ),
    /Cancelled/,
  );
  await assert.rejects(
    withSite(
      dir,
      m,
      async () => true,
      async () => {
        assert.equal((await fetch(url + "package.json")).status, 404);
        assert.equal(await (await fetch(url + "app.css")).text(), "button{}");
        throw Error("stop");
      },
    ),
    /stop/,
  );
  await assert.rejects(fetch(url));
});

test("Execution tools are absent until an eligible exact preview is reviewed", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "staged-"));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(
    path.join(dir, "index.html"),
    '<link rel="stylesheet" href="/app.css"><button>Save</button>',
  );
  await writeFile(path.join(dir, "app.css"), ":root{--old:red;--new:red} button{color:var(--old)}");
  const calls = [];
  const replies = [call("preview", { token: "--old" }), call("execute", { action: "apply" })];
  const r = await askAgent({
    root: dir,
    question: "迁移 --old 到 --new",
    url: "http://localhost:3000/",
    execute: "apply",
    notice() {},
    approve: async () => false,
    session: {
      model: "test",
      provider: {
        async generate(request) {
          calls.push(request.tools.some((t) => t.name === "execute"));
          return replies.shift();
        },
      },
    },
  });
  assert.deepEqual(calls, [false, true]);
  assert.equal(r.status, "blocked");
  assert.equal(r.task.steps.at(-1).status, "blocked");
});

test("A3 suggests a background role and stops on mixed uses", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "role-"));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(
    path.join(dir, "index.html"),
    '<link rel="stylesheet" href="app.css"><button>Save</button>',
  );
  const css = ":root{--old:red;--new:red} button{background-color:var(--old)}";
  const preview = () =>
    propose(dir, "--old", { question: "迁移 --old 到 --new", url: "http://localhost:3000/" });
  await writeFile(path.join(dir, "app.css"), css);
  assert.equal((await preview()).m.spec.canonicalTokens["--new"].property, "background");
  await writeFile(path.join(dir, "app.css"), css + " button{color:var(--old)}");
  assert.equal((await preview()).p.files.length, 0);
});

test("Product follow-up renders local JSX evidence even when the model stops after map and changes", async (t) => {
  const { chat, formatAnswer } = await import("../../dist/agent.js");
  const home = await mkdtemp(path.join(tmpdir(), "product-chat-"));
  t.after(() => rm(home, { recursive: true }));
  const questions = [
    "cd /private/test",
    "npm run build",
    "node dist/cli.js chat --project scripts/tests/fixtures/agent",
    "帮我理解这个产品，梳理页面、模块和功能结构。",
    "请继续阅读页面和组件源码，理解每个页面的业务功能、交互状态和设计意图，用中文总结，不要直接输出 JSON。",
    "/exit",
  ];
  const model = replay([call("init"), call("map"), end(), call("map"), call("changes"), end()]);
  const requests = [],
    results = [],
    notices = [];
  await chat(
    {
      root,
      model: "test",
      allowNetwork: true,
      prompt: async () => questions.shift(),
      notice: (s) => notices.push(s),
    },
    (r) => results.push(r),
    {
      home,
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({
        generate(req) {
          requests.push(req);
          return model.generate(req);
        },
      }),
    },
  );
  assert.equal(results.length, 2);
  assert.equal(notices.filter((s) => s.includes("请先输入 /exit")).length, 3);
  for (const r of results) {
    const text = formatAnswer(r);
    assert.match(text, /2 个页面复用/);
    assert.match(text, /Button.tsx:4.*Save.*未见显式点击绑定/);
    assert.match(text, /tone/);
    assert.match(text, /settings\/Page.tsx:3.*dynamic-class/);
    assert.doesNotMatch(text, /\{"|runtimeVerified=|files=|保存成功/);
  }
  assert.match(results[1].message, /无法判断代码变更/);
  assert.doesNotMatch(JSON.stringify(requests), /Button\.tsx|bg-old-panel|tone|private\/test|apps\/settings/);
  const { pages, controls } = JSON.parse(requests[2].messages.at(-1).output);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].components[0], controls[0].handle);
  assert.equal(controls[0].callers, 2);
});

test("Interactive map keeps evidence after an invalid follow-up, without running or echoing rejected calls", async () => {
  const map = call("map");
  const cases = [
    [
      { text: "", calls: [...call("init").calls, ...call("read", { handle: "private", page: 0 }).calls] },
      /多个工具/,
    ],
    [call("read", { handle: "private" }), /read 的参数/],
    [call("read", { handle: "private", page: 0 }), /源码位置/],
    [call("private"), /当前阶段不可用/],
    [call("init", {}, "map"), /编号重复/],
    [call("execute", { action: "apply", approved: true }), /当前阶段不可用/],
  ];
  for (const [bad, reason] of cases) {
    const notices = [];
    const r = await run([map, bad], {
      prompt: async () => assert.fail("unexpected prompt"),
      notice: (s) => notices.push(s),
    });
    assert.equal(r.status, "partial");
    assert.match(r.message, /Save/);
    assert.match(r.message, reason);
    assert.match(r.task.reason, reason);
    assert.deepEqual(
      r.task.steps.map((s) => s.tool),
      ["map"],
    );
    assert.deepEqual(notices, ["正在执行 map…"]);
    assert.doesNotMatch(r.message, /private|approved/);
  }
});

test("DeepSeek-compatible chat survives parallel requests after map and a denied first call", async (t) => {
  const { chat } = await import("../../dist/agent.js");
  const { alternative } = await import("../../dist/adapters.js");
  const home = await mkdtemp(path.join(tmpdir(), "chat-denial-"));
  t.after(() => rm(home, { recursive: true }));
  const questions = [
    "帮我理解这个产品，梳理页面、模块、功能、交互状态和设计意图。",
    "继续",
    "调查主题",
    "/exit",
  ];
  const step = (id, name) => ({ id, type: "function", function: { name, arguments: "{}" } });
  const responses = [
    [step("one", "map")],
    [step("two", "init"), step("three", "map")],
    [],
    [step("four", "shell")],
    [step("five", "init")],
    [],
  ];
  const results = [],
    notices = [],
    requests = [];
  const provider = alternative(
    "compatible",
    "https://api.deepseek.com/chat/completions",
    "fake",
    async (_, options) => {
      requests.push(JSON.parse(options.body));
      const tool_calls = responses.shift();
      return Response.json({
        choices: [{ message: { content: tool_calls.length ? null : "DONE", tool_calls } }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      });
    },
  );
  await chat(
    {
      root,
      model: "deepseek-flash",
      allowNetwork: true,
      prompt: async () => questions.shift(),
      notice: (s) => notices.push(s),
    },
    (r) => results.push(r),
    {
      home,
      env: { OPENAI_API_KEY: "fake" },
      provider: () => provider,
    },
  );
  assert.equal(requests.length, 6);
  assert.equal(requests[1].messages.at(-1).tool_call_id, "one");
  const group = requests[2].messages.slice(-3);
  assert.deepEqual(
    group[0].tool_calls.map((c) => c.id),
    ["two", "three"],
  );
  assert.deepEqual(
    group.slice(1).map((r) => r.tool_call_id),
    ["two", "three"],
  );
  assert.equal(JSON.parse(group[1].content).counts.modules, 3);
  assert.equal(JSON.parse(group[2].content).noNewEvidence, true);
  assert.doesNotMatch(JSON.stringify(requests.slice(3)), /"shell"|"three"/);
  assert.equal(results.length, 2);
  assert.doesNotMatch(results[0].message, /多个工具/);
  assert.deepEqual(
    results[0].observations.map((r) => r.tool),
    ["map", "init"],
  );
  assert.match(results[0].message, /Save/);
  assert.equal(results[1].observations[0].tool, "init");
  assert.ok(notices.some((s) => s.includes("可以继续提问")));
});

test("Product investigation suppresses alias reads, redirects once and keeps the useful answer", async () => {
  const ws = await Workspace.open(root, ".", new AbortController().signal);
  const desk = await ws.source("apps/desk/Page.tsx");
  const aliases = (await ws.lines(desk.handle, 0)).hits;
  const notices = [],
    requests = [];
  const replies = [
    call("map"),
    ...aliases.map((h, i) => call("read", { handle: h.handle, page: 0 }, "read" + i)),
  ];
  const r = await run([], {
    question: "帮我理解这个产品，梳理页面、模块、功能、交互状态和设计意图。",
    notice: (s) => notices.push(s),
    session: {
      model: "offline",
      provider: {
        async generate(req) {
          requests.push(req);
          return replies.shift() ?? assert.fail("Repeated aliases should have stopped");
        },
      },
    },
  });
  assert.equal(requests.length, 4);
  const output = (i) => JSON.parse(requests[i].messages.at(-1).output);
  assert.equal(output(1).inspectedSources.length, 3);
  assert.ok(output(1).pages.some((p) => p.dynamicStyle));
  assert.equal(output(2).more, false);
  assert.deepEqual(output(2).hits, []);
  assert.equal(output(3).noNewLines, true);
  assert.deepEqual(
    r.observations.map((o) => o.tool),
    ["map", "read"],
  );
  assert.equal(notices.filter((n) => n.includes("read")).length, 1);
  assert.match(r.message, /Save/);
  assert.match(r.message, /设计意图（推测）/);
  assert.match(r.message, /停止重复读取/);
  assert.doesNotMatch(r.message, /查阅位置|调查上限/);
  assert.doesNotMatch(JSON.stringify(requests), /apps\/desk|tone|bg-old-panel|Button\.tsx/);
});

test("Overlapping reads only report new lines, preserving pagination, snippet access and source invalidation", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "windows-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = "view.tsx";
  const source = Array.from({ length: 30 }, (_, i) => "const value" + i + " = " + i + ";").join("\n");
  await writeFile(path.join(dir, file), source);
  const ws = await Workspace.open(dir, ".", new AbortController().signal);
  const { handle } = await ws.source(file);
  const first = await ws.readWindow(handle, 0);
  assert.equal(first.hits.length, 12);
  assert.equal(first.more, true);
  const shifted = await ws.readWindow(first.hits[7].handle, 0);
  assert.deepEqual(
    shifted.hits.map((h) => h.line),
    [13, 14, 15],
  );
  const next = await ws.readWindow(handle, 1);
  assert.deepEqual(
    next.hits.map((h) => h.line),
    [16, 17, 18, 19, 20, 21, 22, 23, 24],
  );
  assert.equal((await ws.readWindow(handle, 2)).more, false);
  assert.equal((await ws.lines(handle, 0)).hits.length, 12);
  assert.equal((await ws.readWindow(handle, 0)).hits.length, 0);
  await writeFile(path.join(dir, file), source + " ");
  await assert.rejects(ws.readWindow(handle, 0), { code: "stale" });
  assert.equal((await ws.readWindow((await ws.source(file)).handle, 0)).hits.length, 12);
});

const together = (...replies) => ({
  text: "",
  calls: replies.flatMap((r) => r.calls),
  usage: { input: 100, output: 20 },
});
test("A group is preflighted before any tool runs, including IDs, handles, authority and remaining budget", async () => {
  const first = call("init");
  for (const last of [
    call("execute", { action: "apply" }),
    call("snippet", { handle: "private" }),
    call("map", { write: true }),
    call("read", { handle: "fake", page: 0 }),
    call("shell"),
    call("map", {}, "init"),
    call("select", { handle: "fake" }),
  ]) {
    const notices = [];
    const result = await run([call("map"), together(first, last)], {
      notice: (s) => notices.push(s),
      prompt: async () => assert.fail("unexpected prompt"),
    });
    assert.deepEqual(notices, ["正在执行 map…"]);
    assert.deepEqual(
      result.observations.map((o) => o.tool),
      ["map"],
    );
    assert.match(result.message, /已停止/);
  }
  const limited = await run([call("map"), together(first, call("files", { query: "", page: 0 }))], {
    maxSteps: 2,
  });
  assert.match(limited.message, /预算/);
  assert.equal(limited.task.steps.length, 1);
  const duplicate = new Task("duplicate", ".");
  for (const id of ["a", "b"]) {
    const request = call("init", {}, id).calls[0];
    duplicate.begin(request);
    duplicate.record(request, {}, "unchanged", "static", {});
    assert.throws(() => duplicate.begin(request), { code: "denied" });
  }
});

test("Two independent reads after map share one model round with separate receipts and no source disclosure", async () => {
  const requests = [];
  const answer = await run([], {
    session: {
      model: "replay",
      provider: {
        async generate(req) {
          requests.push(req);
          if (requests.length === 1) return call("map");
          if (requests.length === 2) {
            const { pages } = JSON.parse(req.messages.at(-1).output);
            return together(...pages.map(({ handle }, i) => call("read", { handle, page: 0 }, "page" + i)));
          }
          return end();
        },
      },
    },
  });
  assert.equal(requests.length, 3);
  const batch = requests[2].messages.slice(-4);
  assert.deepEqual(
    batch.map((m) => [m.role, m.id]),
    [
      ["call", "page0"],
      ["call", "page1"],
      ["result", "page0"],
      ["result", "page1"],
    ],
  );
  assert.deepEqual(
    batch.slice(2).map((r) => JSON.parse(r.output).receipt),
    ["E2", "E3"],
  );
  assert.doesNotMatch(JSON.stringify(requests), /apps\/desk|tone|bg-old-panel|Button\.tsx/);
  assert.equal(answer.task.budget.attempted, 3);
  assert.match(answer.message, /补充查阅了 2 个文件/);
  assert.doesNotMatch(answer.message, /拒绝|已停止/);
});

test("chat renders map claims once and completes the three-file read summary", async () => {
  let handles;
  const answer = await run([], {
    question: "帮我理解这个产品，梳理页面、模块、功能、交互状态和设计意图。",
    session: {
      model: "replay",
      provider: {
        async generate(req) {
          if (!req.messages.some((m) => m.role === "result")) return call("map");
          const receipt = JSON.parse(req.messages.at(-1).output);
          if (!handles) assert.ok(receipt.claims.includes("E1.impact"));
          handles ??= receipt.inspectedSources;
          if (handles.length) return call("read", { handle: handles.shift(), page: 0 }, "r" + handles.length);
          return end('{"claims":["E1.impact","E1.gaps","E1.runtime"]}');
        },
      },
    },
  });
  assert.equal(answer.message.match(/\[E1\]/g)?.length, 1);
  assert.match(answer.message, /\[E1\] 找到 2 个候选页面，2 个共享依赖/);
  assert.match(answer.message, /1 处静态分析缺口，不能判定全覆盖/);
  assert.match(answer.message, /尚未在浏览器验证/);
  assert.match(answer.message, /补充查阅了 3 个文件，共 \d+ 行。$/);
  assert.doesNotMatch(answer.message, /页面候选|尚未进行实景验证/);
  const invalid = await run([call("map"), end('{"claims":["E1.impact","E1.verified"]}')]);
  assert.match(invalid.message, /仅展示工具/);
});

test("map retains late pages and JSX route targets without sending the local index", async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), "map-overflow-"));
  t.after(() => rm(project, { recursive: true }));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.join(project, "pages"));
  for (let i = 0; i < 62; i++)
    await writeFile(path.join(project, "pages", i + ".tsx"), 'export default () => <main className={theme}/>;');
  await writeFile(path.join(project, "PrivateDashboard.tsx"), 'export default () => <button>private label</button>;');
  await writeFile(path.join(project, "Routes.tsx"),
    'import View from "./PrivateDashboard"; export const Routes = () => <Route path="/private" element={<View/>}/>;');
  let output;
  const answer = await run([], { root: project, session: { model: "local", provider: {
    async generate(req) {
      if (req.messages.at(-1).role === "user") return call("map");
      output = req.messages.at(-1).output;
      return end();
    },
  } } });
  assert.equal(answer.status, "partial");
  assert.equal(answer.observations[0].pageIndex.length, 63);
  assert.match(answer.message, /已展开 8 个/);
  assert.match(answer.message, /仅识别入口（55 个/);
  assert.match(answer.message, /PrivateDashboard.tsx/);
  assert.equal(JSON.parse(output).uninspectedPages, 55);
  assert.doesNotMatch(output, /PrivateDashboard|private label|\.tsx|pageIndex/);
});

test("chat protects malformed local commands and recovers from failed requests in the same session", async (t) => {
  const { chat } = await import("../../dist/agent.js");
  const { CliError } = await import("../../dist/provider.js");
  const home = await mkdtemp(path.join(tmpdir(), "chat-recovery-"));
  t.after(() => rm(home, { recursive: true }));
  const failures = ["network", "response", "limit", "timeout", "budget", "service", "service"];
  const input = ["/execute wrong private", "/review", "/unknown private", "password=private",
    ...failures.slice(1).map(() => "试一次"), "分析页面", "/usage", "/exit"];
  const log = [], answers = [];
  let requests = 0;
  await chat({
    root, model: "test", allowNetwork: true, prompt: async () => input.shift(),
    notice: (s) => log.push(s),
  }, (r) => answers.push(r), {
    home, env: { OPENAI_API_KEY: "fake" }, provider: () => ({
      async generate(req) {
        requests++;
        assert.doesNotMatch(JSON.stringify(req.messages), /private|password=|\/review/);
        if (failures.length) throw new CliError(failures.shift());
        return req.messages.at(-1).role === "user" ? call("map") : end();
      },
    }),
  });
  assert.equal(requests, 9);
  assert.equal(log.filter((s) => s.includes("未发送给模型")).length, 3);
  assert.equal(log.filter((s) => s.includes("可以继续提问")).length, 7);
  assert.equal(answers.length, 1);
  assert.match(answers[0].message, /Save/);
});

test("follow-up requests fresh evidence once and renders only local facts", async () => {
  const history = [
    { role: "user", content: "分析页面" },
    { role: "assistant", content: "map partial" },
  ];
  const answer = await run([end("init,map partial"), call("init"), end("invented")],
    { history, question: "调查主题和样式约定" });
  assert.match(answer.message, /\.dark/);
  assert.match(answer.message, /tokens.css/);
  assert.doesNotMatch(answer.message, /invented|init,map partial/);
  await assert.rejects(run([end("no evidence"), end("still no evidence")], { history }), { code: "tools" });
  const trace = await run([locate, color, end('{"focus":"theme","evidence":[1,3]}')]);
  assert.doesNotMatch(trace.message, /"handle"|<button|matches=/);
  const consumers = await run([call("consumers", { token: "--color-action" }),
    end('{"focus":"theme","evidence":[1]}')], { question: "--color-action 能否删除？" });
  assert.match(consumers.message, /2 条静态引用路径/);
  assert.match(consumers.message, /apps\/desk\/Page.tsx:2 → Button/);
  assert.match(consumers.message, /apps\/settings\/Page.tsx:3 → Button/);
  assert.doesNotMatch(consumers.message, /"file"|没有可核查/);
});

test("product report keeps conditional dialogs, permission clues, busy controls and context menus local", async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), "product-states-"));
  t.after(() => rm(project, { recursive: true }));
  await writeFile(path.join(project, "Page.tsx"), `
    export default () => <main onContextMenu={menu}>
      {error && <dialog open>失败</dialog>}
      {canDownload && <button disabled={loading}>导出</button>}
    </main>;`);
  const r = await run([call("map"), end()], { root: project });
  assert.match(r.message, /右键菜单/);
  assert.match(r.message, /error 为真时渲染 dialog/);
  assert.match(r.message, /canDownload 为真时渲染 button，可能涉及权限/);
  assert.match(r.message, /disabled 由 loading 控制/);
  assert.match(r.message, /尚未在浏览器验证/);
});
