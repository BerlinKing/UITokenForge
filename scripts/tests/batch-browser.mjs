import { watch, writeFileSync, existsSync } from "node:fs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, readFile, mkdir, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assetCommand } from "../lib/asset-command.mjs";
import { batch } from "../lib/batch.mjs";
import { digest, inventory, review, checklist } from "../lib/coverage.mjs";
import { consumers } from "../lib/assets.mjs";

const dir = await mkdtemp(path.join(tmpdir(), "batch-"));
const root = path.join(dir, "site");
const css = ":root{--old:red;--new:red} button{color:var(--old)}";
const html = '<link rel="stylesheet" href="/app.css"><button>Save</button>';
const server = createServer(async (req, res) => {
  if (req.url === "/app.css")
    res.writeHead(200, { "content-type": "text/css" }).end(await readFile(path.join(root, "app.css")));
  else res.writeHead(200, { "content-type": "text/html" }).end(html);
});
try {
  await mkdir(path.join(root, "src/icons"), { recursive: true });
  const asset = "src/icons/obsolete.svg",
    icon = path.join(root, asset);
  await writeFile(icon, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const file = "app.css",
    src = path.join(root, file);
  await writeFile(src, css);
  await writeFile(path.join(root, "index.html"), html);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const inv = await inventory(root),
    role = "action",
    offset = css.lastIndexOf("--old");
  const spec = {
    schema: "uitokenforge.spec/2",
    project: inv.project,
    version: "1",
    canonicalTokens: { "--new": { role, property: "text" } },
    legacyTokens: { "--old": { replacement: "--new", tier: "T0", role } },
  };
  const states = Object.values(checklist)
    .flat()
    .map((state) =>
      ["light", "dark"].includes(state)
        ? {
            id: state,
            state,
            theme: state,
            selector: "button",
            role,
            file,
            line: 1,
            anchor: "button",
            ref: file,
            offset,
            condition: "static",
            steps: [],
            viewport: { width: 500, height: 300 },
            locale: "en",
            data: "fixture",
            variant: "save",
            design: "action text",
            url,
            property: "color",
            expected: "rgb(255, 0, 0)",
            token: "--old",
            target: "--new",
            reason: "verify both schemes",
          }
        : {
            id: state,
            state,
            na: true,
            basis: "fixture contract",
            reason: "static swatch, no application behavior",
          },
    );
  const m = {
    schema: "governui.batch/1",
    project: inv.project,
    source: inv.source,
    token: "--old",
    asset,
    functions: [{ page: "home", module: "demo", feature: "swatch", states }],
    spec,
    confirmed: digest(spec),
    origin: "test",
    edits: [{ file, offset, from: "--old", to: "--new", role, visual: "unchanged" }],
  };
  m.decisions = { [review(inv, m).cards[0].scope]: { choice: "change", reason: "fixture alias" } };
  const run = (op, approve = async () => true) => batch(op, root, m, approve, dir);
  assert.deepEqual((await run("preview")).blocks, []);
  await assert.rejects(run("apply", async () => false));
  assert.equal((await run("verify")).accepted, true);
  const dark = states.find((s) => s.id === "dark");
  dark.selector = "#missing";
  assert.equal((await run("apply")).status, "blocked");
  m.decisions[review(inv, m).cards[0].scope] = { choice: "change", reason: "test missing target" };
  assert.equal((await run("apply")).status, "baseline-blocked");
  dark.selector = "button";
  assert.equal(await readFile(src, "utf8"), css);
  const series = await batch("series", root, [m, { ...m, source: "stale" }], async () => true, dir);
  assert.equal(series.status, "blocked");
  assert.equal(series.completed.length, 1);
  assert.equal(series.completed[0].status, "verified");
  assert.equal((await run("apply")).status, "blocked");
  assert.equal((await run("resume")).status, "verified");
  const after = await readFile(src, "utf8");
  // Simulate a crash after journal creation and before the file rename.
  await writeFile(src, css);
  assert.equal((await run("resume")).status, "verified");
  assert.equal(await readFile(src, "utf8"), after);
  await writeFile(src, after + "/* user */");
  await assert.rejects(run("rollback"), /drift/);
  await writeFile(src, after);
  assert.equal((await run("rollback")).status, "rolled-back");
  assert.equal(await readFile(src, "utf8"), css);
  const dynamic = { ...inv, sources: new Map([["main.ts", "import.meta.glob('./icons/*.svg')"]]) };
  assert.equal(consumers(dynamic, asset).action, "investigate");
  assert.equal(consumers(inv, "--new").action, "retain");
  await assert.rejects(run("delete", async () => false));
  await assert.rejects(run("delete", async (kind) => kind !== "delete"));
  await access(icon);
  const page = path.join(root, "index.html");
  // Resolve encoded references before requesting any browser permission.
  await writeFile(page, html + '<img src="/src/icons/%6fbsolete.svg">');
  const changed = await inventory(root);
  assert.equal(
    (await batch("delete", root, { ...m, source: changed.source }, async () => assert.fail(), dir)).status,
    "blocked",
  );
  // A separate missing resource must still prevent deletion.
  await writeFile(page, html + '<img src="/missing.png">');
  await assert.rejects(
    batch("delete", root, { ...m, source: (await inventory(root)).source }, async () => true, dir),
    /Incomplete/,
  );
  await access(icon);
  await writeFile(page, html);
  // A concurrent project change during the final browser run invalidates the trial.
  const watcher = watch(path.dirname(icon), () => {
    if (!existsSync(icon)) writeFileSync(page, html + "<!-- drift -->");
  });
  try {
    assert.equal((await run("delete")).status, "restored");
    await access(icon);
  } finally {
    watcher.close();
  }
  await writeFile(page, html);
  const other = path.join(root, "src/icons/sibling.svg");
  await writeFile(other, '<svg id="sibling"/>');
  await assert.rejects(
    run("delete", async (kind) => {
      if (kind === "delete") await writeFile(other, '<svg id="updated"/>');
      return true;
    }),
    /Asset drift/,
  );
  await access(icon);
  let backupId;
  const receipt = await run("delete", async (kind, details) => {
    if (kind === "delete") backupId = details.backupId;
    return true;
  });
  assert.equal(receipt.id, backupId);
  assert.equal(receipt.status, "deleted");
  assert.equal(receipt.post, receipt.baseline);
  assert.equal(receipt.verified, 2);
  await assert.rejects(access(icon));
  assert.equal((await run("delete")).status, "blocked");
  const recover = (action, approve = async () => assert.fail()) =>
    assetCommand(root, [action, receipt.id], { home: dir, approve });
  assert.equal((await recover("status")).status, "missing");
  await assert.rejects(
    recover("restore", async () => false),
    /Cancelled/,
  );
  await assert.rejects(access(icon));
  await writeFile(icon, "user content");
  assert.equal((await recover("restore")).status, "conflict");
  assert.equal(await readFile(icon, "utf8"), "user content");
  await rm(icon);
  assert.equal((await recover("restore", async (kind) => kind === "restore icon")).status, "restored");
  assert.equal((await recover("restore")).status, "present");
  assert.equal(await readFile(icon, "utf8"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  console.log("Browser batch, resume, rollback, drift and isolated asset checks passed.");
} finally {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
