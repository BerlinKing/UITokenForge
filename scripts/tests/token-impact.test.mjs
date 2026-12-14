import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { tokenImpact, formatImpact } from "../lib/token-impact.mjs";
import { askAgent, chat } from "../../dist/agent.js";
import { inventory, draft, digest } from "../lib/coverage.mjs";
import { pagePlan } from "../lib/page-verification.mjs";
async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "token-impact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (f, text) => {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), typeof text === "string" ? text : JSON.stringify(text));
  };
  await put(
    "theme.css",
    ":root{--base:#fff;--brand:var(--base);--button:var(--brand);--panel:#fff}.dark{--base:#222;--brand:#444;--panel:#333}",
  );
  return { root, put };
}
test("one declaration, transitive aliases, two instances on one line, reexports and another page", async (t) => {
  const { root, put } = await setup(t);
  await put("ui/ui.css", ".save.primary:hover{color:var(--button)} .unused{color:var(--base)}");
  await put(
    "ui/Controls.tsx",
    'import "./ui.css";export const Save=()=> <button className="save primary">Save</button>;export const Cancel=()=> <button className="save">Cancel</button>',
  );
  await put("ui/index.ts", 'export {Save as Confirm,Cancel} from "./Controls"');
  await put(
    "pages/desk.tsx",
    'import {Confirm} from "../ui";const Panel=()=> <Confirm/>;export default function Desk(){return <><Panel/><Panel/></>}',
  );
  await put(
    "pages/admin.tsx",
    'import {Confirm,Cancel} from "../ui";export default ()=> <><Confirm/><Cancel/></>',
  );
  await put("pages/other.tsx", 'import {Cancel} from "../ui";export default ()=> <Cancel/>');
  const r = await tokenImpact(root, "--base", { to: "--panel" });
  assert.equal(r.aliases.length, 2);
  assert.equal(r.counts.definitions, 5);
  assert.equal(r.references.length, 2);
  assert.deepEqual(r.references.find((s) => s.name === "--button").modes, ["light"]);
  assert.equal(r.unowned.length, 1);
  assert.equal(r.paths.length, 3);
  assert.equal(r.counts.pages, 2);
  assert.equal(new Set(r.paths.map((p) => p.id)).size, 3);
  assert.ok(
    r.paths.every((p) => p.feature === "Save" && p.states.includes("hover") && p.status === "yellow"),
  );
  assert.equal(r.coverage.expectedPerPath, 34);
  assert.equal(r.comparison.decision, "retain");
  assert.deepEqual(r.comparison.differences, ["dark"]);
  assert.equal(r.authorized, false);
  assert.match(formatImpact(r), /未归属/);
});
test("static CVA selections and Tailwind adapters retain matching consumers only", async (t) => {
  const { root, put } = await setup(t);
  await put(
    "tailwind.config.ts",
    'export default {theme:{extend:{colors:{brand:{DEFAULT:"var(--brand)"}}}}}',
  );
  await put(
    "UI.tsx",
    'const paint=cva("p-2",{variants:{variant:{primary:"hover:bg-brand",secondary:"text-black"}},defaultVariants:{variant:"primary"}});function wrap(props){return cn(paint(props))};export const Button=props=><button className={wrap(props)}>Go</button>',
  );
  await put(
    "pages/desk.tsx",
    'import {Button} from "../UI";export default ()=> <><Button/><Button variant="secondary"/><Button variant="primary"/></>',
  );
  const r = await tokenImpact(root, "--brand");
  assert.equal(r.adapters.length, 1);
  assert.equal(r.paths.length, 2);
  assert.ok(
    r.paths.every(
      (p) => p.states.includes("hover") && p.property === "background-color" && p.variant === "primary",
    ),
  );
  assert.equal(r.references[0].adapter.file, "tailwind.config.ts");
});
test("component-scoped CSS modules, inline styles, local override and dynamic gaps", async (t) => {
  const { root, put } = await setup(t);
  await put("A.module.css", ".label{color:var(--base)}");
  await put("B.module.css", ".label{color:#123}");
  await put(
    "pages/one.tsx",
    'import css from "../A.module.css";export default ()=> <p className={css.label}>Name</p>',
  );
  await put(
    "pages/two.tsx",
    'import css from "../B.module.css";export default ()=> <p className={css.label}>Other</p>',
  );
  await put(
    "pages/three.tsx",
    'export default ()=> <button style={{color:"var(--base)","--base":"red"}}>Submit</button>',
  );
  await put(
    "runtime.ts",
    'const a=getComputedStyle(el).getPropertyValue(name);const b=el.style.getPropertyValue("--base")',
  );
  const r = await tokenImpact(root, "--base");
  assert.deepEqual(r.paths.map((p) => p.feature).sort(), ["Name", "Submit"]);
  assert.equal(r.unowned[0].file, "runtime.ts");
  assert.ok(r.gaps.some((g) => g.reason === "dynamic-token"));
  assert.ok(r.definitions.some((d) => d.mode === "local"));
  assert.equal(r.decision, "retain");
});
test("scoped scans and absent, cyclic or changed references never grant deletion", async (t) => {
  const { root, put } = await setup(t);
  await put("app/pages/page.tsx", 'export default ()=> <button style={{color:"var(--no)"}}>OK</button>');
  await put("app/credentials.css", ":root{--private-secret:#aaa}");
  await symlink(path.join(root, "theme.css"), path.join(root, "app/link.css"));
  const scoped = await tokenImpact(root, "--base", { scope: "app" });
  assert.equal(scoped.definitions.length, 0);
  assert.equal(scoped.decision, "defer");
  assert.ok(scoped.exclusions.includes("outside-scope"));
  assert.doesNotMatch(JSON.stringify(scoped), /private-secret|theme.css|#222/);
  await assert.rejects(tokenImpact(root, "--base", { scope: "../" }));
  await assert.rejects(tokenImpact(root, "--base", { signal: AbortSignal.abort() }));
  await put("cycle.css", ":root{--a:var(--b);--b:var(--a)}");
  const r = await tokenImpact(root, "--a");
  assert.equal(r.aliases.length, 2);
  assert.ok(r.gaps.some((g) => g.reason === "cycle-or-limit"));
  assert.equal(r.authorized, false);
  assert.throws(() =>
    pagePlan({ entry: "home", routes: [] }, { entry: "home", token: "--wrong", cases: [] }, r),
  );
});
test("equal values alone don't propose a migration, confirmed context can only open a preview", async (t) => {
  const { root, put } = await setup(t);
  await put("pages/x.tsx", 'export default ()=> <button style={{color:"var(--ink)"}}>Go</button>');
  await put("ink.css", ":root{--ink:red;--next:red}");
  const scan = () => tokenImpact(root, "--ink", { to: "--next", spec: "review.json" });
  const batch = draft(await inventory(root), "--ink");
  const meta = { role: "button", state: "default", property: "text" };
  batch.spec.canonicalTokens = { "--ink": meta, "--next": { ...meta } };
  await put("review.json", batch.spec);
  assert.equal((await scan()).comparison.decision, "defer");
  batch.origin = "reviewed example";
  batch.confirmed = digest(batch.spec);
  await put("review.json", batch);
  const r = await scan();
  assert.equal(r.comparison.decision, "preview");
  assert.equal(r.comparison.authorized, false);
  batch.spec.canonicalTokens["--next"].locked = true;
  batch.confirmed = digest(batch.spec);
  await put("review.json", batch);
  assert.equal((await scan()).comparison.decision, "retain");
});
test("anonymous and local chat share the report but only counts and decisions leave the workspace", async (t) => {
  const { root, put } = await setup(t);
  await put(
    "pages/account.tsx",
    'export default ()=> <button style={{color:"var(--brand)"}}>HiddenLabel</button>',
  );
  let n = 0;
  const answer = await askAgent({
    root,
    question: "--brand 能删吗",
    notice() {},
    session: {
      model: "mock",
      provider: {
        async generate(req) {
          if (!n++)
            return {
              text: "",
              calls: [{ role: "call", id: "a", name: "consumers", arguments: '{"token":"--brand"}' }],
            };
          assert.doesNotMatch(JSON.stringify(req), /HiddenLabel|account.tsx|theme.css|#444/);
          assert.equal(JSON.parse(req.messages.at(-1).output).decision, "retain");
          return { text: "DONE", calls: [] };
        },
      },
    },
  });
  assert.match(answer.message, /HiddenLabel/);
  assert.equal(n, 2);
  const log = [],
    commands = ["/token --brand --to --panel", "/exit"];
  await chat(
    {
      root,
      model: "mock",
      allowNetwork: true,
      notice: (m) => log.push(m),
      prompt: async () => commands.shift(),
    },
    () => {},
    {
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({
        generate() {
          assert.fail("no requests");
        },
      }),
    },
  );
  assert.match(log.join("\n"), /保留差异/);
});

test("qualified CSS selectors cannot expand to unrelated controls, supplemental sources stay unassigned", async (t) => {
  const { root, put } = await setup(t);
  await put("app.css", '.hero button[aria-label="Send"]{color:var(--base)}#other{color:var(--base)}');
  await put(
    "pages/home.tsx",
    'export default ()=> <><section className="hero"><button aria-label="Send"/> <button aria-label="Cancel"/></section><button aria-label="Send"/><div id="other">Help</div></>',
  );
  await put("sample.vue", '<template><main style="color: var(--base)">Text</main></template>');
  const report = await tokenImpact(root, "--base");
  assert.deepEqual(report.paths.map((p) => p.feature).sort(), ["Help", "Send"]);
  assert.equal(report.unowned.length, 1);
  assert.equal(report.unowned[0].file, "sample.vue");
  assert.equal(report.coverage.yellow + report.coverage.red, 68);
});

test("selector and media themes intersect with the resolved alias chain", async (t) => {
  const { root, put } = await setup(t);
  await put(
    "styles.css",
    ".dark .send{color:var(--brand)}@media(prefers-color-scheme:dark){.send{background:var(--base)}}",
  );
  await put("pages/home.tsx", 'export default ()=> <button className="send">Send</button>');
  const report = await tokenImpact(root, "--base");
  assert.equal(report.paths.length, 1);
  assert.deepEqual(report.unowned[0].modes, []);
  assert.ok(report.paths[0].coverage.red.includes("light"));
  assert.ok(report.paths[0].coverage.yellow.includes("dark"));
});
