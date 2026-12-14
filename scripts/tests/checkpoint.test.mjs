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

test("inherited paths and referenced projects resolve lazy routes and unambiguous star exports", async (t) => {
  const { root, put } = await fixture(t);
  await put("app/tsconfig.json", '{"references":[{"path":"./tsconfig.web.json"}]}');
  await put("app/tsconfig.web.json", '{"extends":"../configs/base","include":["src/**/*"]}');
  await put("configs/base.json", '{"compilerOptions":{"paths":{"@ui/*":["../lib/*"]}}}');
  await put(
    "app/src/Router.tsx",
    `
    const Home = React.lazy(() => import("./Home"));
    function Local(){return <main/>}
    const view = <Route path="/" element={<Local/>}/>;
    const routes = [{path:"/home", Component:Home}, {path:"/info",lazy:()=>import("./Info")},
      {path:computed, Component:Home}];`,
  );
  await put("app/src/Home.tsx", 'import {Menu} from "@ui/index"; export default () => <Menu/>');
  await put("app/src/Info.tsx", "export default () => <article/>");
  await put("lib/index.ts", 'export * from "./leaf";export * from "./other"');
  await put("lib/other.tsx", "export const Other = () => <aside/>");
  await put("tests/pages/NotAnEntry.tsx", "export default () => <main/>");
  const parseCache = new Map();
  const map = () => productMap(root, { parseCache });
  const r = await map();
  const homes = r.entries.filter((e) => e.pageCandidate && e.file.startsWith("app/"));
  assert.deepEqual(
    homes.map((e) => e.file),
    ["app/src/Home.tsx", "app/src/Info.tsx", "app/src/Router.tsx"],
  );
  assert.equal(homes[0].calls[0].implementation, "lib/leaf.tsx");
  assert.ok(r.gaps.some((g) => g.reason === "dynamic-route"));
  assert.ok(!r.entries.find((e) => e.file.startsWith("tests/")).pageCandidate);
  await put("lib/other.tsx", "export const Menu = () => <aside/>");
  assert.ok((await map()).gaps.some((g) => g.reason === "ambiguous-export"));
  await put(
    "configs/base.json",
    '{"extends":"./base","compilerOptions":{"paths":{"@ui/*":["../absent/*"]}}}',
  );
  assert.ok((await map()).gaps.some((g) => g.reason === "alias" && g.file === "app/src/Home.tsx"));
});

test("knowledge follows nested actions, conditions and tokens without assuming runtime coverage", async (t) => {
  const { root, run, put } = await fixture(t);
  await put(
    "lib/leaf.tsx",
    'import Actions from "./Actions"; export const Menu = () => <dialog><Actions/></dialog>',
  );
  await put(
    "lib/Actions.tsx",
    `export default function Actions() {
    if(error) return <ErrorPane/>;
    if(items.length === 0) return <Empty/>;
    return <div onContextMenu={menu}>{canEdit && <button style={{color:"var(--action)"}} disabled={loading} onClick={rename}>重命名</button>}</div>
  }`,
  );
  const report = await investigate(root, "map", { knowledge: true, interactions: true });
  const page = report.knowledge[0];
  assert.equal(page.checklist.length, 34);
  assert.deepEqual(
    page.checklist.filter((r) => r.status === "yellow").map((r) => r.state),
    ["dialog", "context-menu", "disabled", "loading", "empty", "error", "role"],
  );
  assert.ok(page.checklist.every((r) => r.status === "yellow" || r.status === "red"));
  assert.equal(report.knowledge[2].features.length, 0);
  const output = await run(["/knowledge 重命名"]);
  assert.match(output, /Card → Actions → 重命名.*onClick=rename.*disabled=loading.*canEdit.*Actions.tsx:4/);
  assert.match(output, /--action.*Actions.tsx:4/);
  assert.doesNotMatch(output, /pages\/02.tsx/);
});

test("local page notes require a viewed revision, survive resume, and become stale after edits", async (t) => {
  const { run, put } = await fixture(t);
  const one = await run(["/knowledge 00.tsx"]);
  const id = one.match(/pages\/00.tsx · ([a-f0-9]{16})/)[1];
  const note = "/note " + id + " 项目菜单";
  assert.match(await run([note]), /请在匿名模式/);
  await run(["/knowledge 00.tsx", note, "/pause"]);
  assert.match(await run(["/knowledge 00.tsx"], { resume: true }), /人工说明 项目菜单/);
  await put("lib/leaf.tsx", "export const Menu = () => <aside/>");
  const changed = await run(["/knowledge 00.tsx", "/forget"], { resume: true });
  assert.match(changed, /已停用.*项目菜单/);
  assert.doesNotMatch(changed, /人工说明 项目菜单/);
});

test("localized menu actions retain their handler and enclosing condition", async (t) => {
  const { put, run } = await fixture(t);
  await put(
    "lib/leaf.tsx",
    `export const Menu = () => canManage ? (
    <DropdownMenu>
      <DropdownMenuItem onSelect={() => void project.remove(id)}>
        <Icon/>{I18n.t('project.menuDelete')}
      </DropdownMenuItem>
    </DropdownMenu>
  ) : null`,
  );
  const result = await run(["/knowledge menuDelete"]);
  assert.match(result, /Card → project.menuDelete.*onSelect=project.remove.*条件 canManage.*leaf.tsx:3/);
  assert.match(result, /dropdown 黄×1/);
});

test("component scope links menu, local state and confirmation without mixing adjacent exports", async (t) => {
  const { put, run, root, home } = await fixture(t);
  const source = (method, other) => `
    export function Menu(){
      const [active,setActive] = useState(null);
      function begin(id){setActive(id)}
      const confirm = useCallback(async () => {await api.${method}(active);setActive(null)},[active]);
      return <><button className={busy ? "muted" : "normal"} onClick={()=>begin(id)}>Remove</button>
        <RemoveDialog open={active !== null} onConfirm={confirm}/></>
    }
    export function Unused(){
      return <button onClick={hide}>${other}</button>
    }`;
  await put("lib/leaf.tsx", source("remove", "Unrelated"));
  const map = await investigate(root, "map", { knowledge: true });
  const page = map.knowledge[0];
  assert.ok(!page.features.some((f) => f.owner === "Unused"));
  const action = page.features.find((f) => f.label === "Remove");
  assert.equal(action.dialogs[0].confirm.calls[0].name, "api.remove");
  const id = action.id;
  const report = await run(["/knowledge " + id, "/note " + id + " 需二次确认", "/pause"]);
  assert.match(report, /调用 begin.*leaf.tsx:6/);
  assert.match(report, /更新状态 active.*leaf.tsx:3/);
  assert.match(report, /关联弹窗 RemoveDialog.*leaf.tsx:7/);
  assert.match(report, /确认回调内调用 api.remove.*leaf.tsx:5/);
  assert.match(report, /样式 busy → muted/);
  assert.doesNotMatch(report, /Unrelated/);
  await put("lib/leaf.tsx", source("remove", "Changed"));
  assert.match(await run(["/knowledge " + id], { resume: true }), /功能说明 需二次确认/);
  await put("lib/leaf.tsx", source("archive", "Changed"));
  const stale = await run(["/knowledge " + id], { resume: true });
  assert.match(stale, /已停用，需复核 处理函数/);
  assert.match(stale, /api.archive/);
  const files = await readdir(home, { recursive: true });
  const data = await readFile(
    path.join(
      home,
      files.find((f) => f.endsWith(".json")),
    ),
    "utf8",
  );
  assert.doesNotMatch(data, /api.remove|leaf.tsx|RemoveDialog|setActive/);
});

test("gap batches prioritize dependencies, persist opaque progress and reopen after edits", async (t) => {
  const { run, put } = await fixture(t);
  for (let i = 0; i < 8; i++)
    await put("ui/Item" + i + ".tsx", "export const Item=()=> <main className={tone}/>");
  await put("ui/Route.tsx", 'import Broken from "./missing"');
  const first = await run(["/gaps", "/pause"]);
  assert.match(first, /unresolved-import[\s\S]*Item0.tsx/);
  assert.match(first, /还有 4 处未列出/);
  const next = await run(["/gaps", "/pause"], { resume: true });
  assert.doesNotMatch(next, /Item0.tsx|unresolved-import/);
  assert.match(next, /Item7.tsx/);
  await put("ui/Item0.tsx", "export const Item=()=> <main className={newTone}/>");
  const last = await run(["/gaps", "/forget"], { resume: true });
  assert.match(last, /Item0.tsx/);
  assert.doesNotMatch(last, /Item7.tsx/);
});

test("hidden-interaction follow-up returns new evidence without exposing paths or session hashes", async (t) => {
  const { run, put } = await fixture(t);
  for (let i = 0; i < 7; i++)
    await put("ui/Private" + i + ".tsx", "export const Item=()=> <main onContextMenu={open}/>");
  let n = 0;
  const generate = (req) => {
    assert.doesNotMatch(JSON.stringify(req), /Private[0-9]|\.tsx|[a-f0-9]{64}/);
    return ++n % 2
      ? { calls: [{ role: "call", name: "map", id: "m" + n, arguments: "{}" }], text: "" }
      : { calls: [], text: "DONE" };
  };
  const first = await run(["查右键", "/pause"], {}, generate);
  assert.match(first, /Private0.tsx/);
  const second = await run(["继续调查右键", "/exit"], { resume: true }, generate);
  assert.match(second, /Private6.tsx/);
  assert.doesNotMatch(second, /Private0.tsx/);
});

test("a state note follows its branch across edits to the opposite style", async (t) => {
  const { run, put } = await fixture(t);
  const source = (busy, idle) =>
    `export function Menu(){return <button className={saving ? "${busy}" : "${idle}"} onClick={save}>Save</button>}`;
  await put("lib/leaf.tsx", source("muted", "primary"));
  const initial = await run(["/knowledge 00.tsx"]);
  const id = initial.match(/状态 saving · ([a-f0-9]{16})/)[1];
  await run(["/knowledge 00.tsx", "/note " + id + " 保存中降低强调", "/pause"]);
  await put("lib/leaf.tsx", source("muted", "accent"));
  assert.match(await run(["/knowledge " + id], { resume: true }), /状态说明 保存中降低强调/);
  await put("lib/leaf.tsx", source("critical", "accent"));
  assert.match(await run(["/knowledge " + id], { resume: true }), /已停用，需复核 样式/);
});
