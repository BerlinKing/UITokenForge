import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { productMap } from "../lib/product-map.mjs";
import { investigate } from "../lib/investigate.mjs";
import { pagePlan } from "../lib/page-verification.mjs";
import { stateChecklist } from "../lib/page-knowledge.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "p1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file, data) => {
    const p = path.join(root, file);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, typeof data === "string" ? data : JSON.stringify(data));
  };
  return { root, put };
}
test("workspace package extends, overlapping references and computed route factories stay deterministic", async (t) => {
  const { root, put } = await fixture(t);
  await put("packages/config/package.json", { name: "@team/config", tsconfig: "web.json" });
  await put("packages/config/web.json", { compilerOptions: { paths: { "@app/*": ["../../app/src/*"] } } });
  await put("app/tsconfig.json", { references: [{ path: "tsconfig.a.json" }, { path: "tsconfig.b.json" }] });
  const config = { extends: "@team/config", include: ["src/**/*.tsx"] };
  await put("app/tsconfig.a.json", config);
  await put("app/tsconfig.b.json", config);
  await put("app/src/Home.tsx", "export default ()=> <main/>");
  await put("app/src/Other.tsx", "export default ()=> <main/>");
  await put(
    "app/src/factory.ts",
    'const suffix="home";export const names={home:suffix} as const;export const base="/desk";export function build(slug,Component){return {path:base+"/"+slug,Component}}',
  );
  await put(
    "app/src/router.tsx",
    'import Home from "@app/Home"; import {base,build as route,names} from "./factory"; const suffix="wrong"; export const routes=[route(names.home,Home),{path:`\${base}/settings`,Component:Home},route(unknown,Home)];const link=<Route path={base+"/alias"} element={<Home/>}/>;',
  );
  const parseCache = new Map(),
    map = () => productMap(root, { parseCache });
  const first = await map(),
    routes = first.entries.find((e) => e.file.endsWith("router.tsx")).routes;
  assert.deepEqual(routes.map((r) => r.path).sort(), ["/desk/alias", "/desk/home", "/desk/settings"]);
  assert.ok(routes.every((r) => r.target === "app/src/Home.tsx"));
  assert.ok(first.gaps.some((g) => g.reason === "dynamic-route"));
  await put("app/tsconfig.b.json", { ...config, compilerOptions: { paths: { "@app/*": ["src/Other"] } } });
  const conflict = await map();
  assert.ok(conflict.gaps.some((g) => g.reason === "config-conflict"));
  assert.equal(conflict.entries.filter((e) => e.pageCandidate).length, 0);
  await put("app/tsconfig.b.json", { ...config, exclude: ["src/router.tsx"] });
  assert.equal((await map()).summary.pages, 1);
});
test("per-instance callbacks follow reexports, dispatch, store selectors and retain source locations", async (t) => {
  const { root, put } = await fixture(t);
  await put(
    "pages/home.tsx",
    `import {Panel} from "../Panel"; import {save as persist} from "../barrel";
 export default function Home(){
 const dispatch=useAppDispatch(); const rename=useProjectStore(s=>s.rename);
 const run=()=>{persist();dispatch(commit());rename()};
 return <><Panel onSave={run}/><Panel onSave={()=>cancel()}/></>}`,
  );
  await put(
    "Panel.tsx",
    'import Button from "./Button";export function Panel({onSave:submit}){return <Button onSave={submit}/>;}',
  );
  await put(
    "Button.tsx",
    "export default function Button(props){return <button onClick={()=>props.onSave()}>Save</button>}",
  );
  await put("barrel.ts", 'export {save} from "./save"');
  await put("save.ts", "export function save(){request()}");
  const cache = new Map(),
    map = async () => (await investigate(root, "map", { knowledge: true, parseCache: cache })).knowledge[0];
  const buttons = (p) => p.features.filter((f) => f.tag === "button");
  const page = await map();
  const [save, cancel] = buttons(page);
  const calls = save.handlers[0].calls;
  assert.ok(calls.some((c) => c.file === "save.ts" && c.name === "request"));
  assert.deepEqual(
    calls.filter((c) => c.update).map((c) => c.update.name),
    ["useAppDispatch.commit", "useProjectStore.rename"],
  );
  assert.ok(!calls.some((c) => c.name === "cancel"));
  assert.ok(cancel.handlers[0].calls.some((c) => c.name === "cancel"));
  await put("save.ts", "export function save(){otherRequest()}");
  const changed = buttons(await map());
  assert.notEqual(changed[0].revision, save.revision);
  assert.equal(changed[1].revision, cancel.revision);
});
test("cannot award unsupported exemptions or inject browser evidence", () => {
  const page = {
    entry: "pages/demo.tsx",
    routes: [],
    checklist: stateChecklist([{ kind: "dialog", tag: "Dialog" }]),
  };
  const plan = (r) =>
    pagePlan(page, {
      entry: page.entry,
      cases: [{ state: "toast", id: "a", na: true, basis: "Feedback uses an inline label", ...r }],
    });
  assert.equal(plan({})[0].na, true);
  for (const invalid of [
    { state: "dialog" },
    { basis: "目前没有权限验证" },
    { status: "white" },
    { state: "bogus" },
    { evidence: "fake" },
    { url: "http://localhost/" },
  ])
    assert.throws(() => plan(invalid));
});
