import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chat } from "../../dist/agent.js";
import { projectMemory } from "../../dist/memory.js";
import { investigate } from "../lib/investigate.mjs";
import { productMap } from "../lib/product-map.mjs";

async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "govern-checkpoint-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, "repo"),
    home = path.join(temp, "home");
  await mkdir(home);
  async function put(file, value) {
    const p = path.join(root, file);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, value);
  }
  await put("tsconfig.json", '{"compilerOptions":{"paths":{"@lib/*":["./lib/*"]}}}');
  await put("lib/leaf.tsx", "export const Menu = () => <dialog>privateLabel</dialog>");
  await put("lib/index.ts", 'export { Menu as Panel } from "./leaf"');
  await put("feature/Wrapper.tsx", 'import {Panel} from "@lib/index"; export default Panel');
  for (let i = 0; i < 11; i++)
    await put(
      "pages/" + String(i).padStart(2, "0") + ".tsx",
      i < 2
        ? 'import Card from "../feature/Wrapper";export default () => <Card/>'
        : "export default () => <main/>",
    );
  async function run(
    commands,
    extra = {},
    generate = () => assert.fail("local commands must not call the model"),
  ) {
    const notices = [];
    await chat(
      {
        root,
        allowNetwork: true,
        model: "demo",
        prompt: async () => commands.shift() ?? "/exit",
        notice: (msg) => notices.push(msg),
        ...extra,
      },
      (r) => notices.push(r.message),
      { env: { OPENAI_API_KEY: "fake" }, home, provider: () => ({ generate }) },
    );
    return notices.join("\n");
  }
  return { home, root, put, run };
}

test("pause, resume, continue and inspect a page without re-reading the first batch through a model", async (t) => {
  const { home, root, run } = await fixture(t);
  let n = 0;
  const one = await run(["分析页面", "/pause"], {}, (req) => {
    if (++n === 1) return { calls: [{ role: "call", id: "a", name: "map", arguments: "{}" }], text: "" };
    assert.doesNotMatch(JSON.stringify(req), /privateLabel|leaf.tsx|Wrapper.tsx|"revision"|"completed"/);
    return { calls: [], text: "DONE" };
  });
  assert.equal(n, 2);
  assert.match(one, /页面进度 8\/11/);
  assert.match(one, /privateLabel/);
  const files = await readdir(home, { recursive: true });
  const session = JSON.parse(
    await readFile(
      path.join(
        home,
        files.find((f) => f.endsWith(".json")),
      ),
      "utf8",
    ),
  );
  assert.equal(session.progress.completed.length, 8);
  assert.doesNotMatch(JSON.stringify(session), /privateLabel|Wrapper.tsx|leaf.tsx/);
  const two = await run(["继续", "/pause"], { resume: true });
  assert.match(two, /页面进度 11\/11/);
  assert.match(two, /pages\/10.tsx/);
  assert.doesNotMatch(two, /pages\/00.tsx/);
  const three = await run(["/knowledge 00.tsx", "/next", "/forget"], { resume: true });
  assert.match(three, /已展开 pages\/00.tsx/);
  assert.match(three, /Card.*lib\/leaf.tsx/);
  assert.match(three, /弹窗 1 处/);
  assert.doesNotMatch(three, /pages\/01.tsx/);
  assert.equal(
    await (await projectMemory(root, "https://api.openai.com/v1/responses", home)).checkpoint(),
    undefined,
  );
});

test("editing a transitive dependency invalidates just the two affected pages on resume", async (t) => {
  const { run, put } = await fixture(t);
  await run(["/next", "/next", "/pause"]);
  await put("lib/leaf.tsx", "export const Menu = () => <button>Updated</button>");
  const output = await run(["/knowledge 00.tsx", "/next", "/pause"], { resume: true });
  assert.match(output, /项目已变化/);
  assert.match(output, /页面进度 9\/11.*作废 2 项/);
  assert.match(output, /待展开 pages\/00.tsx/);
  assert.match(output, /Updated/);
  assert.match(output, /页面进度 11\/11/);
  assert.doesNotMatch(output, /privateLabel|pages\/02.tsx/);
  await put("pages/12.tsx", "export default () => <div/>");
  const more = await run(["/progress", "/next"], { resume: true });
  assert.match(more, /11\/12/);
  assert.match(more, /12\/12/);
});

test("cache follows export edits, refuses cyclic chains and does not cross session scopes", async (t) => {
  const { root, run, put } = await fixture(t);
  const parseCache = new Map();
  const get = () => investigate(root, "map", { parseCache, knowledge: true });
  const first = await get();
  assert.equal(first.knowledge[0].components[0].target, "lib/leaf.tsx");
  const parsed = parseCache.get("pages/00.tsx");
  await put("lib/index.ts", 'export {default as Panel} from "../feature/Wrapper"');
  const second = await get();
  assert.equal(parsed, parseCache.get("pages/00.tsx"));
  assert.ok(second.evidence.some((e) => e.reason === "cyclic-or-deep-export"));
  assert.equal(second.knowledge[0].components[0].target, "feature/Wrapper.tsx");
  await run(["/next", "/pause"]);
  await assert.rejects(run(["/exit"], { resume: true, scope: "pages" }), { code: "stale" });
  await put("lib/index.ts", 'export {Menu as Panel} from "./leaf"');
  await put("pages/12.tsx", 'export {Panel as default} from "@lib/index"');
  const entry = (await productMap(root)).entries.find((e) => e.file === "pages/12.tsx");
  assert.deepEqual(entry.implementation, { file: "lib/leaf.tsx", via: ["pages/12.tsx", "lib/index.ts"] });
});

test("unreadable entries do not count as expanded or displace readable pages", async (t) => {
  const { run, put } = await fixture(t);
  await put("pages/00.tsx", 'export {default} from "../lib/panel"');
  await put("lib/panel.js", "export default function Panel(){return <button>Ready</button>}");
  await put("pages/01.tsx", 'export {default} from "../lib/credentials"');
  await put("lib/credentials.tsx", "export default () => <button>hiddenLabel</button>");
  const result = await run(["/next", "/next", "/next"]);
  assert.match(result, /Ready/);
  assert.doesNotMatch(result, /hiddenLabel/);
  assert.match(result, /页面进度 8\/11/);
  assert.match(result, /页面进度 10\/11/);
  assert.match(result, /剩余入口本轮无法读取/);
});
