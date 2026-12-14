import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir, symlink, link } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { designSystem, filterDesign, formatDesign } from "../lib/design.mjs";
import { draft, digest, inventory } from "../lib/coverage.mjs";
import { askAgent, chat } from "../../dist/agent.js";
async function project(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "govern-design-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file, body) => {
    const p = path.join(root, file);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, typeof body === "string" ? body : JSON.stringify(body));
  };
  await put(
    "theme/base.css",
    `:root{--ink:#fff;--panel:var(--ink);--overlay:#fff;--font-title:22px;--radius-sm:4px;--space-2:8px}
 [data-theme="dark"]{--ink:#111;--overlay:#222}
 .dialog{--ink:#ccc}
 .save:hover{color:var(--panel);padding:12px;border-radius:var(--radius-sm)}
 @media(max-width:600px){:root{--ink:#999}}
 `,
  );
  return { root, put };
}
test("light aliases retain distinct dark values, local overrides and unbound styles", async (t) => {
  const { root, put } = await project(t);
  await put(
    "ui/Save.tsx",
    `const primary="bg-[var(--panel)] hover:bg-[var(--overlay)] disabled:opacity-50";
 const options=cva("rounded-lg",{variants:{variant:{primary,secondary:"bg-white"}},defaultVariants:{variant:"primary"}});
 export const Save=()=> <button style={{fontSize:14,padding:"8px",boxShadow:"0 0 4px #abc"}} className={ready?"text-lg":"text-sm"}/>;`,
  );
  const r = await designSystem(root);
  assert.equal(r.spec.status, "none");
  assert.equal(r.independent.length, 1);
  assert.equal(r.tokens.find((t) => t.name === "--panel").dark.value, "#111");
  assert.equal(r.locals.length, 2);
  assert.equal(r.counts.literals, 4);
  assert.ok(r.styles.some((s) => s.state === "disabled" && s.variant === "primary" && s.isDefault));
  assert.equal(filterDesign(r, "primary").tokens.length, 2);
  assert.equal(
    r.components[0].variants.find((v) => v.name === "primary").states.hover[0].value,
    "hover:bg-[var(--overlay)]",
  );
  assert.ok(r.styles.some((s) => s.category === "shadow" && s.inline));
  assert.ok(r.styles.some((s) => s.state === "hover" && s.selector === ".save:hover"));
  assert.match(formatDesign(r, "圆角"), /--radius-sm/);
  assert.match(formatDesign(r), /浅色一致、深色分离/);
});
test("never choose a cascade winner for conflicts, cycles, missing or media-only bindings", async (t) => {
  const { root, put } = await project(t);
  await put(
    "more.css",
    ":root{--ink:red;--a:var(--b);--b:var(--a);--link:var(--no)} @media (prefers-color-scheme:dark){:root{--night:#000}}",
  );
  await put("bad.css", "{");
  const r = await designSystem(root),
    token = (name) => r.tokens.find((t) => t.name === name);
  assert.equal(token("--ink").light.reason, "conflicting-light");
  assert.equal(token("--ink").dark.value, "#111");
  assert.equal(token("--b").dark.reason, "cycle-or-limit");
  assert.equal(token("--night").light.reason, "missing-light");
  assert.equal(token("--night").dark.value, "#000");
  assert.equal(token("--link").dark.reason, "missing-binding");
  assert.ok(r.gaps.some((g) => g.file === "bad.css"));
});
test("draft rules, locked mismatch and exact batch revalidation keep approvals separate", async (t) => {
  const { root, put } = await project(t);
  const rules = {
    "--panel": { property: "background", role: "panel", locked: true, bindings: { dark: "#111" } },
    "--space-2": { property: "any", requireDark: true },
  };
  await put("spec.json", { schema: "uitokenforge.spec/2", project: "demo", canonicalTokens: rules });
  const r = await designSystem(root, { confirmed: true });
  assert.equal(r.spec.status, "draft");
  assert.ok(r.issues.some((i) => i.name === "--space-2" && i.problems.includes("dark-required")));
  const batch = draft(await inventory(root), "--panel");
  batch.spec.canonicalTokens = rules;
  batch.origin = "fixture";
  batch.confirmed = digest(batch.spec);
  await put("audit.json", batch);
  const scan = () => designSystem(root, { spec: "audit.json" });
  const confirmed = await scan();
  assert.equal(confirmed.spec.status, "confirmed");
  assert.match(formatDesign(confirmed, "panel"), /锁定/);
  await put("theme/new.css", ".dark{--panel:#123}");
  const stale = await scan();
  assert.equal(stale.spec.status, "stale");
  assert.ok(stale.issues.some((i) => i.problems.includes("mismatch-dark")));
  const rev = (r, n) => r.tokens.find((t) => t.name === n).revision;
  assert.notEqual(rev(stale, "--panel"), rev(confirmed, "--panel"));
  assert.equal(rev(stale, "--space-2"), rev(confirmed, "--space-2"));
});
test("scope, linked files, sensitive names and cancellation", async (t) => {
  const { root, put } = await project(t);
  await put("outside.css", ":root{--outside:red}");
  await put("theme/credentials.css", ":root{--secret:red}");
  await symlink(path.join(root, "outside.css"), path.join(root, "theme/link.css"));
  await link(path.join(root, "outside.css"), path.join(root, "theme/hard.css"));
  assert.doesNotMatch(JSON.stringify(await designSystem(root, { scope: "theme" })), /--outside|--secret/);
  await assert.rejects(designSystem(root, { scope: "theme", spec: "../spec.json" }));
  await assert.rejects(designSystem(root, { signal: AbortSignal.abort() }), { name: "AbortError" });
});
test("anonymous tool sends categories only and /design never calls a provider", async (t) => {
  const { root } = await project(t);
  let n = 0;
  const reply = await askAgent({
    root,
    question: "设计系统有哪些属性？",
    notice() {},
    session: {
      model: "mock",
      provider: {
        async generate(req) {
          if (!n++) return { text: "", calls: [{ role: "call", name: "design", id: "d", arguments: "{}" }] };
          assert.doesNotMatch(JSON.stringify(req), /theme\/base|--panel|#fff|--overlay/);
          assert.equal(JSON.parse(req.messages.at(-1).output).counts.independent, 1);
          return { text: "DONE", calls: [] };
        },
      },
    },
  });
  assert.equal(n, 2);
  assert.match(reply.message, /--panel/);
  const log = [],
    inputs = ["/design 圆角", "/exit"];
  await chat(
    {
      root,
      allowNetwork: true,
      model: "mock",
      notice: (s) => log.push(s),
      prompt: async () => inputs.shift(),
    },
    () => {},
    {
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({
        generate() {
          assert.fail("unexpected model");
        },
      }),
    },
  );
  assert.match(log.join("\n"), /--radius-sm/);
});

test("compound conditions and CSS fallbacks stay distinct from missing references", async (t) => {
  const { root, put } = await project(t);
  await put(
    "button.tsx",
    'const b=cva("p-2",{compoundVariants:[{wide:true,size:"md",class:"h-10"}]});export const Dot=()=> <span className="border-[var(--ring,white)] bg-[var(--missing)]"/>',
  );
  const r = await designSystem(root);
  assert.equal(r.components[0].variants[0].name, "wide=true & size=md");
  assert.deepEqual(
    r.gaps.filter((g) => g.reason === "missing-reference").map((g) => g.name),
    ["--missing"],
  );
  assert.match(formatDesign(r, "--ring"), /回退 white/);
});

test("shadowed class constants and dynamic variant input never inherit a global guess", async (t) => {
  const { root, put } = await project(t);
  await put(
    "local.tsx",
    'const tone="bg-red-500";export function Local({tone}){return <button className={tone}/>;}',
  );
  const r = await designSystem(root);
  assert.ok(!r.styles.some((s) => s.value === "bg-red-500"));
  assert.ok(r.gaps.some((g) => g.reason === "dynamic-class" && g.file === "local.tsx"));
});
