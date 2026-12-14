import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, link } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { assetCommand } from "../lib/asset-command.mjs";
import { inventory } from "../lib/coverage.mjs";
import { chat } from "../../dist/agent.js";

const name = "src/icons/obsolete.svg",
  svg = "<svg><path/></svg>";
async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "asset-tests-"));
  const root = path.join(home, "project");
  t.after(() => rm(home, { recursive: true, force: true }));
  const put = async (f, body) => {
    const file = path.join(root, f);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  };
  await put(name, svg);
  await put("index.html", '<link rel="stylesheet" href="/tokens.css"><button>Save</button>');
  await put("tokens.css", ":root{--a:red;--b:red}button{color:var(--a)}");
  const command = (args, approve) => assetCommand(root, args, { home, approve });
  const inspect = (asset = name) => command(["inspect", asset]);
  return { home, root, put, inspect, command };
}
test("single static icon offers a preview only; stale and noninteractive deletion fail closed", async (t) => {
  const { home, root, put, inspect, command } = await fixture(t);
  const a = await inspect("obsolete");
  assert.equal(a.findings.action, "trial");
  assert.equal(a.authorized, false);
  assert.equal(a.cases.length, 7);
  const args = ["delete", "obsolete", "--plan", a.plan];
  assert.equal((await command(args)).reason, "terminal-required");
  assert.equal((await command(args, async () => "yes")).status, "blocked");
  await put("src/icons/second.svg", "<svg/>");
  const p = await inspect();
  await put("src/icons/second.svg", '<svg id="changed"/>');
  assert.notEqual((await inspect()).plan, p.plan);
  assert.equal(
    (await command(["delete", name, "--plan", p.plan], async () => assert.fail())).reason,
    "unavailable-or-stale-plan",
  );
  assert.equal(await readFile(path.join(root, name), "utf8"), svg);
  assert.deepEqual(await readdir(home), ["project"]);
});
test("ambiguous, missing, public and byte-identical assets are never offered for deletion", async (t) => {
  const { put, inspect } = await fixture(t);
  await put("public/obsolete.svg", svg);
  assert.equal((await inspect("obsolete.svg")).findings.matches.length, 2);
  assert.equal((await inspect("unknown.svg")).findings.action, "investigate");
  assert.equal((await inspect("public/obsolete.svg")).findings.action, "retain");
  const other = await inspect();
  assert.deepEqual(other.findings.duplicates, ["public/obsolete.svg"]);
  assert.equal(other.findings.action, "merge");
  assert.equal(other.plan, undefined);
  await put("hero.png", Buffer.from([1, 2, 3]));
  await put("banner.png", Buffer.from([1, 2, 3]));
  assert.equal((await inspect("banner.png")).findings.action, "merge");
});
test("dynamic loading, exported assets, public URL and encoded names carry file and line evidence", async (t) => {
  const { put, inspect } = await fixture(t);
  await put("src/main.ts", "const path = 'x';\nimport('./icons/'+path+'.svg')");
  const dynamic = await inspect();
  assert.ok(dynamic.findings.risks.some((r) => r.reason === "dynamic-load" && r.line === 2));
  assert.equal(dynamic.plan, undefined);
  await put("src/main.ts", "export {default as Icon} from './icons/obsolete.svg'");
  const ref = (await inspect()).findings;
  assert.equal(ref.action, "retain");
  assert.ok(ref.evidence.some((r) => r.type === "export" && r.line === 1));
  await put("src/main.ts", "");
  await put("index.html", '<img src="/src/icons/%6fbsolete.svg">');
  assert.equal((await inspect()).findings.evidence[0].type, "url");
});
test("build artifacts, unreadable links, and unknown file types block trial", async (t) => {
  const { put, inspect, root } = await fixture(t);
  await put("dist/assets/app.js", 'fetch("src/icons/obsolete.svg")');
  const ref = await inspect();
  assert.equal(ref.findings.evidence[0].type, "build-reference");
  await put("dist/assets/app.js", "const a=1;");
  assert.equal((await inspect()).plan, undefined);
  await rm(path.join(root, "dist"), { recursive: true });
  await put("template.unknown", "no references");
  assert.equal((await inspect()).plan, undefined);
  await rm(path.join(root, "template.unknown"));
  await symlink("index.html", path.join(root, "shadow.html"));
  assert.equal((await inspect()).plan, undefined);
  await rm(path.join(root, "shadow.html"));
  await link(path.join(root, name), path.join(path.dirname(root), "backup"));
  assert.equal((await inspect()).plan, undefined);
});
test("Token contracts and scoped replacement suggestions remain read-only", async (t) => {
  const { root, put, inspect } = await fixture(t);
  await put("src/index.ts", 'export const publicName="--b";');
  assert.equal((await inspect("--b")).findings.action, "retain");
  assert.equal((await inspect("--a")).findings.action, "retain");
  const { project } = await inventory(root);
  const spec = {
    schema: "uitokenforge.spec/2",
    project,
    version: "1",
    legacyTokens: { "--a": { replacement: "--b", role: "action", tier: "T0" } },
    canonicalTokens: { "--b": { property: "text", role: "action" } },
  };
  await put("spec.json", JSON.stringify(spec));
  const a = await inspect("--a");
  assert.equal(a.findings.action, "migrate");
  assert.equal(a.findings.replacement.name, "--b");
  assert.equal(a.plan, undefined);
  spec.canonicalTokens["--b"].locked = true;
  await put("spec.json", JSON.stringify(spec));
  assert.equal((await inspect("--a")).findings.action, "retain");
});
test("style and component ownership includes transitive callers without substring matches", async (t) => {
  const { put, inspect } = await fixture(t);
  await put(
    "ui/Button.tsx",
    'import "./action.css"; export function Button(){return <button className="action"/>}',
  );
  await put("ui/action.css", ".action {color:red}");
  await put("ui/index.ts", 'export { Button } from "./Button"');
  await put("pages/home.tsx", 'import {Button} from "../ui"; export default ()=> <Button/>');
  await put("pages/unrelated.tsx", 'export const ButtonGroup = () => <span className="interaction"/>');
  const component = (await inspect("Button.tsx")).findings;
  assert.ok(component.references.includes("ui/index.ts"));
  assert.ok(!component.references.includes("pages/unrelated.tsx"));
  const style = (await inspect("ui/action.css")).findings;
  assert.ok(style.affected.includes("pages/home.tsx"));
  const cls = (await inspect(".action")).findings;
  assert.equal(cls.definitions.length, 1);
  assert.ok(cls.references.includes("ui/Button.tsx"));
  assert.ok(!cls.references.includes("pages/unrelated.tsx"));
});
test("inspection chat command stays local and only full project scope may request cleanup", async (t) => {
  const { root } = await fixture(t);
  for (const scope of [".", "src"]) {
    const log = [],
      commands = ["/asset inspect obsolete.svg", "/exit"];
    await chat(
      {
        root,
        scope,
        model: "mock",
        allowNetwork: true,
        notice: (v) => log.push(v),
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
    assert.match(log.join("\n"), scope === "." ? /governui.asset/ : /完整项目范围/);
  }
});
test("invalid paths and backups are rejected before approval", async (t) => {
  const { command, inspect } = await fixture(t);
  await assert.rejects(inspect("../outside.svg"));
  await assert.rejects(command(["restore", "../../other"], async () => assert.fail()));
  await assert.rejects(command(["delete", name, "--write", "true"], async () => assert.fail()));
});

test("hidden CSS escape, missing state coverage and script-driven pages stay read-only", async (t) => {
  const { put, inspect } = await fixture(t);
  await put("unused.css", String.raw`.rare{background:url("/src/icons/\6f bsolete.svg")}`);
  assert.ok((await inspect()).findings.risks.some((r) => r.reason === "unresolved-resource-url"));
  await put("unused.css", "");
  await put("index.html", "<button>Not the page</button>");
  assert.equal((await inspect()).plan, undefined);
  await put("index.html", "<script src='site.js'></script>");
  assert.equal((await inspect()).plan, undefined);
});
test("recovery binds the entire record and refuses a modified target before prompting", async (t) => {
  const { home, root, command } = await fixture(t);
  const { digest } = await import("../lib/coverage.mjs");
  const record = {
    schema: "governui.icon-backup/1",
    project: (await inventory(root)).project,
    name,
    hash: digest(svg),
    original: svg,
    mode: 420,
  };
  const id = ".govern-icon-" + digest(record);
  const folder = path.join(home, id),
    file = path.join(folder, "recovery.json");
  await mkdir(folder);
  await writeFile(file, JSON.stringify(record));
  assert.equal((await command(["status", id])).status, "present");
  await writeFile(file, JSON.stringify({ ...record, name: "src/icons/renamed.svg" }));
  await assert.rejects(
    command(["restore", id], async () => assert.fail()),
    /backup digest/,
  );
});
