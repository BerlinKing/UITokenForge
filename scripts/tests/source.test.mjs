import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chat, askAgent } from "../../dist/agent.js";
import { Workspace } from "../../dist/workspace.js";
import { SourceReview, sourceTools } from "../../dist/source.js";
import { productMap } from "../lib/product-map.mjs";
import { replay } from "../../dist/provider.js";

async function project(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "govern-proof-"));
  t.after(() => rm(dir, { recursive: true }));
  async function put(file, text) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  return { dir, put };
}
const call = (name, args = {}) => ({
  text: "",
  calls: [{ role: "call", id: name, name, arguments: JSON.stringify(args) }],
});
const done = (text = "DONE") => ({ text, calls: [] });

test("source access is explicit, range limited and revoked without history spill", async (t) => {
  const { dir, put } = await project(t);
  await put("src/App.tsx", 'const label="internalLabel";\n' + "let unused;\n".repeat(50));
  await put("outside.tsx", "notVisible");
  const inputs = [
    "/source",
    "no",
    "地图",
    "/source",
    "yes",
    "源码问题",
    "追问细节",
    "/revoke",
    "地图",
    "/exit",
  ];
  const answers = [],
    requests = [];
  let turn = 0;
  await chat(
    {
      root: dir,
      scope: "src",
      model: "test",
      allowNetwork: true,
      notice() {},
      prompt: async (label) => {
        if (label.includes("输入 yes")) {
          assert.match(label, /api.openai.com/);
          assert.match(label, /src/);
        }
        return inputs.shift();
      },
    },
    (answer) => answers.push(answer),
    {
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({
        async generate(req) {
          requests.push(req);
          const n = ++turn;
          const enabled = n > 2 && n <= 8;
          assert.equal(
            req.tools.some((t) => t.name === "read_file"),
            enabled,
          );
          const last = req.messages.at(-1);
          if (!enabled) {
            assert.doesNotMatch(JSON.stringify(req), /internalLabel|源码问题|追问细节/);
            return last.role === "user" ? call("map") : done();
          }
          assert.ok(
            req.tools.every((t) =>
              ["list_directory", "files", "read_file", "references", "search", "glob", "regex", "definition", "symbol_references"].includes(t.name),
            ),
          );
          if (n === 6) assert.match(JSON.stringify(req.messages), /源码问题/);
          if (n === 3 || n === 6) return call("files", { query: "", page: 0 });
          const receipt = JSON.parse(last.output);
          if (n === 4 || n === 7) {
            assert.equal(receipt.items.length, 1);
            return call("read_file", { handle: receipt.items[0].handle, start: 1, end: 100 });
          }
          assert.equal(receipt.lines.length, 40);
          assert.equal(receipt.nextStart, 41);
          assert.match(receipt.lines[0], /internalLabel/);
          return done("内容 [E2:1]\n伪造 [E2:41]\n伪造 [E1:1]");
        },
      }),
    },
  );
  assert.equal(turn, 10);
  assert.match(answers[1].message, /内容 \[src\/App.tsx:1\]/);
  assert.doesNotMatch(answers[1].message, /伪造/);
  assert.doesNotMatch(JSON.stringify(requests), /outside.tsx|notVisible/);
});

test("source rejects stale citations, links, forged handles and sensitive files", async (t) => {
  const { dir, put } = await project(t);
  await put("App.tsx", "const a = 1;");
  await put("auth.ts", 'const password = "sensitive";');
  await put("secrets.ts", "excluded");
  await symlink(path.join(dir, "App.tsx"), path.join(dir, "link.tsx"));
  const ws = await Workspace.open(dir, ".", new AbortController().signal);
  const review = new SourceReview(ws);
  await assert.rejects(review.inspect("list_directory", { directory: "../", page: 0 }), { code: "location" });
  const listing = await review.inspect("list_directory", { directory: ".", page: 0 });
  assert.doesNotMatch(JSON.stringify(listing), /secrets.ts|link.tsx/);
  const files = await review.inspect("files", { query: "", page: 0 });
  const { items } = files.summary;
  assert.deepEqual(items.map((i) => i.file).sort(), ["App.tsx", "auth.ts"]);
  const read = (handle) => review.inspect("read_file", { handle, start: 1, end: 1 });
  await assert.rejects(read("not-issued"), { code: "denied" });
  await assert.rejects(read(items.find((i) => i.file === "auth.ts").handle), { code: "denied" });
  const answer = await read(items.find((i) => i.file === "App.tsx").handle);
  review.record("E2", answer.result);
  assert.equal(await review.render("bad [E1:1]"), undefined);
  await put("App.tsx", "changed");
  await assert.rejects(review.render("old [E2:1]"), { code: "stale" });
  assert.throws(() => sourceTools().parse(call("read_file", { handle: "x", start: 0, end: 1 }).calls[0]));
});

test("symbolic routes match controller by local ID across full and scoped chat maps", async (t) => {
  const { dir, put } = await project(t);
  const scope = "app/pages/search";
  await put("app/tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}');
  await put("app/src/Panel.tsx", "export const Panel = () => <button/>;");
  await put(scope + "/config.tsx", "export const entry={id:Keys.Lookup,path:paths[Keys.Lookup]};");
  await put(scope + "/plugin.ts", "class Plugin {get routeId(){return Keys.Lookup}}");
  await put(
    scope + "/controller.tsx",
    'import Screen from "./ui/Screen"; class C {get routeId(){return Keys.Lookup} content(){return <Screen/>}}',
  );
  await put(scope + "/ui/Screen.tsx", 'import {Panel} from "@/Panel"; export default ()=><Panel/>');
  await put("components/Nav/index.tsx", "export default () => <nav/>;");
  await put("tooling/pages/Preview.tsx", "export default () => <span/>;");
  await put(
    "app/routes.ts",
    'import {index,route} from "@react-router/dev/routes"; export default [index("screens/Home.tsx"),route("info","screens/Info.tsx")];',
  );
  await put("app/screens/Home.tsx", "export default () => <main/>;");
  await put("app/screens/Info.tsx", "export default () => <article/>;");
  const full = await productMap(dir),
    narrow = await productMap(dir, { scope });
  assert.equal(full.summary.pages, 3);
  assert.equal(narrow.summary.pages, 1);
  const page = narrow.entries.find((e) => e.pageCandidate);
  assert.equal(page.file, scope + "/ui/Screen.tsx");
  assert.equal(page.calls[0].target, "app/src/Panel.tsx");
  const r = await askAgent({
    root: dir,
    scope,
    question: "页面分析",
    notice() {},
    session: { model: "test", provider: replay([call("map"), done()]) },
  });
  assert.equal(r.observations[0].counts.pages, 1);
  assert.match(r.message, /ui\/Screen\.tsx/);
  assert.match(r.message, /paths\[Keys.Lookup\]/);
  assert.doesNotMatch(r.message, /src\/Panel/);
});

test("hidden-state follow-up reaches non-page components, sharing counts only", async (t) => {
  const { dir, put } = await project(t);
  await put(
    "components/Hidden.tsx",
    "export function A(){if(!canManagePlan)return null;return <section onContextMenu={menu}><EditDialog/></section>}",
  );
  let output;
  const result = await askAgent({
    root: dir,
    question: "追查右键、弹窗和权限",
    notice() {},
    session: {
      model: "test",
      provider: {
        async generate(req) {
          if (req.messages.at(-1).role === "user") return call("map");
          output = req.messages.at(-1).output;
          return done();
        },
      },
    },
  });
  assert.equal(result.status, "partial");
  assert.match(result.message, /右键事件 · 1 处/);
  assert.match(result.message, /canManagePlan/);
  assert.match(result.message, /EditDialog/);
  assert.doesNotMatch(output, /Hidden|canManagePlan|EditDialog/);
  const leads = JSON.parse(output).leads;
  assert.deepEqual(leads.map(l => l.kind), ["dialog", "context", "permission"]);
  assert.ok(leads.every(l => /^F[a-f0-9]{18}$/.test(l.handle)));
});

test("range correction and one citation repair stay inside the original read-only task", async (t) => {
  const { dir, put } = await project(t);
  await put("view.ts", "const heading = 'Hello';");
  const inputs = ["/source", "yes", "分析", "/exit"];
  const answers = [];
  let n = 0,
    handle;
  await chat(
    { root: dir, model: "test", allowNetwork: true, prompt: async () => inputs.shift(), notice() {} },
    (r) => answers.push(r),
    {
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({
        async generate(req) {
          n++;
          if (n === 1) return call("files", { query: "", page: 0 });
          if (n === 2) {
            handle = JSON.parse(req.messages.at(-1).output).items[0].handle;
            return call("read_file", { handle, start: 2, end: 1 });
          }
          if (n === 3) {
            assert.match(req.messages.at(-1).output, /end must/);
            const retry = call("read_file", { handle, start: 1, end: 1 });
            retry.calls[0].id = "fixed";
            return retry;
          }
          if (n === 4) return done("unsupported evidence [E3:77]");
          assert.equal(req.tools.length, 0);
          assert.deepEqual(req.messages.map(m => m.role), ["system", "user"]);
          const recap = JSON.parse(req.messages[1].content);
          assert.deepEqual(recap.excerpts, [{file:"view.ts", lines:["[E3:1] const heading = 'Hello';"]}]);
          return done("标题为 Hello [E3:1]");
        },
      }),
    },
  );
  assert.equal(n, 5);
  assert.match(answers[0].message, /标题为 Hello \[view.ts:1\]/);
});
