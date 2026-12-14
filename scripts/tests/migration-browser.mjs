import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import os from "node:os";
import { migration } from "../lib/migration.mjs";
import { recover } from "../lib/batch.mjs";
import { inventory, review, digest, checklist } from "../lib/coverage.mjs";
const home = await mkdtemp(path.join(os.tmpdir(), "migration-browser-"));
const root = path.join(home, "site");
const file = path.join(root, "app.css");
const css = ":root{--old:red;--next:red} #save{color:var(--old)} #keep{color:var(--old)}";
const html =
  '<link rel="stylesheet" href="/app.css"><button id="save">Save</button><button id="keep">Keep</button>';
const server = createServer(async (req, res) => {
  if (req.url === "/app.css")
    return res.writeHead(200, { "content-type": "text/css" }).end(await readFile(file));
  if (req.url === "/utility") {
    const code = await readFile(path.join(root, "Save.tsx"), "utf8");
    return res
      .writeHead(200, { "content-type": "text/html" })
      .end(
        "<!doctype html><style>" +
          (await readFile(file, "utf8")) +
          ".bg-old{background-color:var(--old)}.bg-next{background-color:var(--next)}</style>" +
          code.replaceAll("className", "class"),
      );
  }
  res.writeHead(200, { "content-type": "text/html" }).end(html);
});
try {
  await mkdir(root);
  await writeFile(file, css);
  await writeFile(path.join(root, "index.html"), html);
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const args = ["--old", "--next", "--url", url, "--only", "1", "--checks", "test"];
  const { id } = await migration(root, ["preview", ...args]);
  const gates = [];
  const applied = await migration(root, ["apply", ...args, "--plan", id], {
    home,
    approve: async (kind, details) => {
      gates.push(kind);
      if (kind === "apply") assert.equal(details.changes.length, 1);
      return kind !== "run project code locally";
    },
  });
  assert.equal(applied.status, "failed", JSON.stringify(applied));
  assert.equal(applied.recovery.lastStatus, "interrupted");
  assert.equal(applied.recovery.files[0].state, "after");
  const after = css.replace("var(--old)", "var(--next)");
  assert.equal(await readFile(file, "utf8"), after);
  const stamp = (await stat(file)).mtimeMs;
  const run = (action, approve = async () => true) => recover(root, action, id, approve, home);
  assert.equal((await run("status", async () => assert.fail())).status, "inspected");
  const resumed = await run("resume");
  assert.equal(resumed.status, "verified");
  assert.equal(resumed.verified, 14);
  assert.equal((await stat(file)).mtimeMs, stamp);
  assert.equal(resumed.remaining.length, 1);
  await writeFile(file, after + "/* user */");
  assert.equal((await run("status")).status, "conflict");
  await assert.rejects(run("rollback"), /drift/);
  await writeFile(file, after);
  const journal = path.join(home, ".govern-ui", "batches", (await inventory(root)).project, id + ".json");
  const data = await readFile(journal, "utf8");
  const record = JSON.parse(data);
  record.baseline = [];
  await writeFile(journal, JSON.stringify(record));
  await assert.rejects(run("resume"), /baseline/);
  record.files[0].before = "wrong";
  await writeFile(journal, JSON.stringify(record));
  await assert.rejects(run("rollback"), /journal|Replan/);
  await writeFile(journal, data);
  await writeFile(path.join(root, "extra.css"), "/* unrelated */");
  const rollback = await run("rollback", async (kind, details) => {
    assert.equal(kind, "rollback");
    assert.equal(details.changes[0].from, "--next");
    assert.equal(details.changes[0].to, "--old");
    return true;
  });
  assert.equal(rollback.status, "rolled-back");
  assert.equal(await readFile(file, "utf8"), css);
  assert.equal(await readFile(path.join(root, "extra.css"), "utf8"), "/* unrelated */");
  // Exercise the manifest-backed TSX adapter with same-line duplicate utilities.
  const code =
    '<button id="save" className="bg-old">Save</button><button id="keep" className="bg-old">Keep</button>';
  const tsx = "Save.tsx";
  const jsx = "<div>" + code + "</div>";
  await writeFile(path.join(root, tsx), jsx);
  await writeFile(file, ":root{--old:red;--next:red}");
  const inv = await inventory(root),
    role = "action";
  const spec = {
    schema: "uitokenforge.spec/2",
    project: inv.project,
    version: "1",
    canonicalTokens: { "--next": { role, property: "background" } },
    legacyTokens: { "bg-old": { role, tier: "T0", token: "--next", replacement: "bg-next" } },
    tailwindAllowedKeys: ["bg-next"],
  };
  const edits = [jsx.indexOf("bg-old"), jsx.lastIndexOf("bg-old")].map((offset) => ({
    file: tsx,
    offset,
    from: "bg-old",
    to: "bg-next",
    role,
    visual: "unchanged",
  }));
  const functions = edits.map(({ offset }, i) => ({
    page: "home",
    module: "controls",
    feature: i ? "Keep" : "Save",
    states: Object.values(checklist)
      .flat()
      .map((state) => ({
        id: i + "-" + state,
        state,
        reason: "static sample",
        ...(["light", "dark"].includes(state)
          ? {
              theme: state,
              selector: i ? "#keep" : "#save",
              role,
              file: tsx,
              line: 1,
              anchor: "bg-old",
              ref: tsx,
              offset,
              condition: "static",
              steps: [],
              viewport: { width: 500, height: 300 },
              locale: "en",
              data: "fixture",
              variant: "button",
              design: "action",
              url: url + "utility",
              property: "background-color",
              expected: "rgb(255, 0, 0)",
              token: "--old",
              target: "--next",
            }
          : { na: true, basis: "no application logic" }),
      })),
  }));
  const manifest = {
    schema: "governui.batch/1",
    project: inv.project,
    source: inv.source,
    token: "--old",
    spec,
    confirmed: digest(spec),
    origin: "fixture",
    edits,
    functions,
  };
  manifest.decisions = Object.fromEntries(
    review(inv, manifest).cards.map(({ scope }, i) => [
      scope,
      { choice: i ? "keep" : "change", reason: "fixture" },
    ]),
  );
  await writeFile(path.join(root, "review.json"), JSON.stringify(manifest));
  const params = ["--old", "--next", "--spec", "review.json"];
  const preview = await migration(root, ["preview", ...params]);
  assert.equal(preview.status, "preview", JSON.stringify(preview).slice(0, 600));
  assert.equal(preview.cards[1].choice, "keep");
  const result = await migration(root, ["apply", ...params, "--plan", preview.id], {
    approve: async () => true,
    home,
  });
  assert.equal(result.status, "verified", JSON.stringify(result).slice(0, 600));
  assert.equal(result.counts.verified, 4);
  assert.equal(await readFile(path.join(root, tsx), "utf8"), jsx.replace("bg-old", "bg-next"));
  assert.equal((await recover(root, "rollback", result.id, async () => true, home)).status, "rolled-back");
  assert.equal(await readFile(path.join(root, tsx), "utf8"), jsx);
  console.log(
    "Migration: selected CSS, refused checks, status, resume, journal drift, rollback and TSX passed",
  );
} finally {
  server.closeAllConnections();
  server.close();
  await rm(home, { recursive: true, force: true });
}
