import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { migration } from "../lib/migration.mjs";
import { changes } from "../lib/batch.mjs";
import { chat } from "../../dist/agent.js";
const css = ":root{--old:red;--next:red} #save{color:var(--old)} #keep{color:var(--old)}";
const args = ["--old", "--next", "--serve-port", "3000", "--only", "1"];
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "migration-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "app.css");
  await writeFile(file, css);
  await writeFile(
    path.join(root, "index.html"),
    '<link rel="stylesheet" href="/app.css"><button id="save">Save</button><button id="keep">Keep</button>',
  );
  const run = (action, extra = args, approve) => migration(root, [action, ...extra], { approve });
  return { root, file, run };
}
test("same line positions have distinct selection, plan and consumer evidence", async (t) => {
  const { run, root } = await fixture(t);
  const p = await run("preview");
  assert.equal(p.status, "preview");
  assert.equal(p.authorized, false);
  assert.equal(p.changes.length, 1);
  assert.equal(p.changes[0].column, css.indexOf("var(") + 5);
  assert.equal(p.cards[1].choice, "keep");
  assert.equal(p.cards[1].consumers[0].module, "#keep");
  assert.equal(p.coverage.yellow, 14);
  const second = await run("preview", [...args.slice(0, -1), "2"]);
  assert.notEqual(second.id, p.id);
  assert.equal(second.changes[0].offset, css.lastIndexOf("--old"));
  assert.deepEqual((await readdir(root)).sort(), ["app.css", "index.html"]);
});
test("no approval, invalid choice, stale scope or different checks cannot write", async (t) => {
  const { run, file } = await fixture(t);
  const { id } = await run("preview");
  const req = [...args, "--plan", id];
  assert.equal((await run("apply", req)).status, "blocked");
  for (const bad of ["3", "1,1", "0", "1,2,"])
    await assert.rejects(run("preview", [...args.slice(0, -1), bad]));
  for (const bad of [args, [...req, "--write", "true"], [...req, "--only", "1"]])
    await assert.rejects(run("apply", bad));
  let seen = 0;
  const approve = async () => {
    seen++;
    return true;
  };
  for (const extra of [
    [...req, "--checks", "test"],
    [...args.slice(0, -1), "2", "--plan", id],
  ])
    assert.equal((await run("apply", extra, approve)).status, "blocked");
  await writeFile(file, css + " ");
  assert.equal((await run("apply", req, approve)).status, "blocked");
  assert.equal(seen, 0);
  assert.equal(await readFile(file, "utf8"), css + " ");
});
test("non-boolean approval, cancellation and expired review stop before launch", async (t) => {
  const { run, file, root } = await fixture(t);
  const { id } = await run("preview");
  const req = [...args, "--plan", id];
  const original = Date.now;
  for (const answer of [false, "yes", 1]) {
    let n = 0;
    const result = await run("apply", req, async () => {
      n++;
      return answer;
    });
    assert.equal(n, 1);
    assert.equal(result.status, "blocked");
  }
  try {
    const result = await run("apply", req, async () => {
      Date.now = () => original() + 301000;
      return true;
    });
    assert.equal(result.status, "blocked");
  } finally {
    Date.now = original;
  }
  const ctrl = new AbortController();
  const result = await migration(root, ["apply", ...req], {
    signal: ctrl.signal,
    approve: async () => {
      ctrl.abort();
      return true;
    },
  });
  assert.equal(result.status, "blocked");
  assert.equal(await readFile(file, "utf8"), css);
});
test("divergent or competing target declarations block automatic migration", async (t) => {
  const { run, file } = await fixture(t);
  for (const text of [css.replace("--next:red", "--next:#111111"), css + ".dark{--next:#222222}"]) {
    await writeFile(file, text);
    const p = await run("preview");
    assert.equal(p.status, "blocked");
    assert.ok(p.blocks.some((x) => x.includes("target binding")));
    assert.equal(p.investigation.comparison.authorized, false);
  }
});
test("rollback columns account for earlier replacements of unequal lengths", () => {
  const before = "a\n--a --b",
    after = "a\n--long --c";
  const file = {
    file: "a.css",
    before,
    after,
    edits: [
      { from: "--b", to: "--c", offset: 6 },
      { from: "--a", to: "--long", offset: 2 },
    ],
  };
  assert.deepEqual(
    changes([file], true).map((c) => [c.from, c.to, c.line, c.column]),
    [
      ["--long", "--a", 2, 1],
      ["--c", "--b", 2, 8],
    ],
  );
});
test("chat migration preview stays local and scoped sessions cannot expand", async (t) => {
  const { root } = await fixture(t);
  for (const scope of [".", "sub"]) {
    if (scope !== ".") await (await import("node:fs/promises")).mkdir(path.join(root, scope));
    const log = [],
      questions = ["/migrate preview " + args.join(" "), "/exit"];
    await chat(
      {
        root,
        scope,
        model: "mock",
        allowNetwork: true,
        notice: (v) => log.push(v),
        prompt: async () => questions.shift(),
      },
      () => {},
      {
        env: { OPENAI_API_KEY: "fake" },
        provider: () => ({
          generate() {
            assert.fail("no model");
          },
        }),
      },
    );
    assert.match(log.join("\n"), scope === "." ? /governui.migration/ : /完整项目范围/);
  }
});

test("explicit dark requirement, role, binding drift and locked rules block edits", async (t) => {
  const { root, run } = await fixture(t);
  const { propose } = await import("../lib/autonomy.mjs");
  const { plan } = await import("../lib/batch.mjs");
  const { inventory, review, digest } = await import("../lib/coverage.mjs");
  const { m } = await propose(root, "--old", { question: "--old --next", port: 3000 });
  const inv = await inventory(root);
  const original = m.spec.canonicalTokens["--next"];
  for (const extra of [
    { requireDark: true },
    { bindings: { light: "#000000" } },
    { locked: true },
    { role: "icon" },
    { property: "background" },
  ]) {
    m.spec.canonicalTokens["--next"] = { ...original, ...extra };
    m.confirmed = digest(m.spec);
    m.decisions = Object.fromEntries(
      review(inv, m).cards.map((c) => [c.scope, { choice: "change", reason: "test" }]),
    );
    const result = plan(inv, m);
    assert.ok(result.blocks.length || !result.files.length, JSON.stringify(extra));
  }
  await writeFile(path.join(root, "spec.json"), JSON.stringify(m.spec));
  assert.equal((await run("preview")).status, "blocked");
});

test("in-project reviewed batch binds the exact file, original sources and required checks", async (t) => {
  const { root, file } = await fixture(t);
  const { propose } = await import("../lib/autonomy.mjs");
  const { m } = await propose(root, "--old", {
    question: "--old --next",
    url: "http://localhost:3000/",
    checks: ["test"],
  });
  const manifest = path.join(root, "review.json");
  const args = ["--old", "--next", "--spec", "review.json", "--checks", "build"];
  await writeFile(manifest, JSON.stringify(m));
  const p = await migration(root, ["preview", ...args]);
  assert.equal(p.status, "preview");
  assert.deepEqual(p.checks, ["test", "build"]);
  await writeFile(manifest, JSON.stringify(m, null, 2));
  const stale = await migration(root, ["apply", ...args, "--plan", p.id], {
    approve: async () => assert.fail(),
  });
  assert.equal(stale.status, "blocked");
  assert.match(stale.blocks[0], /失效/);
  await writeFile(file, css + " ");
  await assert.rejects(migration(root, ["preview", ...args]), /Stale input/);
  await writeFile(file, css);
  await writeFile(manifest, JSON.stringify({ ...m, confirmed: null }));
  await assert.rejects(migration(root, ["preview", ...args]), /Invalid binding/);
});
