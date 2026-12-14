import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { askAgent } from "../../dist/agent.js";
import { replay } from "../../dist/provider.js";
import { assetCommand } from "../lib/asset-command.mjs";
import { recover } from "../lib/batch.mjs";
const dir = await mkdtemp(path.join(tmpdir(), "agent-browser-"));
const root = path.join(dir, "site");
const file = path.join(root, "app.css");
const css = ":root{--old:#5144e9;--new:#5144e9} #save{color:var(--old)} #keep{color:var(--old)}";
const html =
  '<link rel="stylesheet" href="/app.css"><button id="save">Save</button><button id="keep">Keep</button>';
let regression = false;
const server = createServer(async (req, res) => {
  if (req.url === "/app.css") {
    const text = await readFile(file, "utf8");
    res
      .writeHead(200, { "content-type": "text/css" })
      .end(
        text +
          (regression && text.includes("var(--new)")
            ? "@media(prefers-color-scheme: dark){#save{padding:20px}}"
            : ""),
      );
  } else res.writeHead(200, { "content-type": "text/html" }).end(html);
});
const call = (name, args) => ({
  calls: [{ role: "call", id: name, name, arguments: JSON.stringify(args) }],
  text: "",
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
  const gates = [];
  const approve = async (kind) => {
    gates.push(kind);
    return true;
  };
  const run = async (extra = {}) =>
    askAgent({
      root,
      question: "迁移 --old 到 --new",
      notice() {},
      url,
      execute: "apply",
      checks: ["test"],
      approve,
      home: dir,
      session: {
        model: "fixture",
        provider: replay([call("preview", { token: "--old" }), call("execute", { action: "apply" })]),
      },
      ...extra,
    });
  const rejected = await run({ approve: async () => false });
  assert.equal(rejected.status, "blocked");
  await assert.rejects(run({ approve: undefined }));
  await assert.rejects(run({ question: "只读 --old 到 --new" }));
  const cards = rejected.observations[0].evidence.filter((e) => e.scope);
  assert.equal(cards.length, 2);
  const decisions = new Map([[cards[1].scope, { choice: "keep", reason: "secondary" }]]);
  regression = true;
  const r = await run({ decisions });
  assert.equal(r.status, "failed", JSON.stringify(r.observations.at(-1)).slice(0, 600));
  const { id, failed } = r.observations.at(-1).evidence[0];
  assert.deepEqual(failed, ["1-dark", "2-dark"]);
  const { visual } = r.observations.at(-1).evidence[0];
  const changed = visual.cases.find((c) => c.id === "1-dark"),
    shifted = visual.cases.find((c) => c.id === "2-dark");
  assert.ok(changed.pixels.changed > 0);
  assert.ok(changed.reasons.includes("pixels"));
  assert.equal(shifted.scope, "retained");
  assert.deepEqual(shifted.reasons, ["layout"]);
  assert.equal(shifted.pixels.changed, 0);
  assert.notEqual(shifted.beforeBox.x, shifted.afterBox.x);
  assert.match(await readFile(visual.report, "utf8"), /12 \/ 14 项通过/);
  const diff = await readFile(path.join(visual.directory, changed.pixels.diff + ".png"));
  assert.equal(diff.readUInt32BE(16), Math.ceil(changed.afterBox.width));
  assert.deepEqual(gates, ["review plan and exemptions", "browser", "apply", "run project code locally"]);
  const after = css.replace("var(--old)", "var(--new)");
  assert.equal(await readFile(file, "utf8"), after);
  regression = false;
  const resume = () => recover(root, "resume", id, approve, dir);
  const baselineFile = path.join(visual.directory, changed.before + ".png");
  const original = await readFile(baselineFile);
  await writeFile(baselineFile, "corrupt");
  await assert.rejects(resume(), /Screenshot drift/);
  await writeFile(baselineFile, original);
  assert.equal((await resume()).status, "verified");
  const status = await recover(root, "status", id, undefined, dir);
  assert.equal(status.previousVisual[0].report, visual.report);
  assert.notEqual(status.visual.report, visual.report);
  assert.equal(
    status.visual.cases.every((c) => c.status === "passed"),
    true,
  );
  assert.equal(await readFile(file, "utf8"), after);
  await writeFile(file, after + " ");
  await assert.rejects(resume(), /drift/);
  await writeFile(file, after);
  assert.equal((await recover(root, "rollback", id, approve, dir)).status, "rolled-back");
  assert.equal(await readFile(file, "utf8"), css);
  const port = server.address().port;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  gates.length = 0;
  const automatic = await run({ url: undefined, port, decisions, checks: [] });
  assert.equal(automatic.status, "verified");
  assert.deepEqual(gates, ["review plan and exemptions", "start static preview", "browser", "apply"]);
  assert.equal(await readFile(file, "utf8"), after);
  const rollback = await recover(
    root,
    "rollback",
    automatic.observations.at(-1).evidence[0].id,
    approve,
    dir,
  );
  assert.equal(rollback.status, "rolled-back");
  await rm(path.join(root, "package.json"));
  await mkdir(path.join(root, "src/icons"), { recursive: true });
  const icon = path.join(root, "src/icons/obsolete.svg");
  await writeFile(icon, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const cleanup = async (approve) =>
    run({
      question: "清理 obsolete.svg",
      execute: "delete",
      approve,
      session: {
        model: "fixture",
        provider: replay([call("assets", { name: "obsolete.svg" }), call("execute", { action: "delete" })]),
      },
    });
  assert.equal((await cleanup(async () => false)).status, "blocked");
  assert.ok(await readFile(icon, "utf8"));
  gates.length = 0;
  const deleted = await cleanup(approve);
  assert.equal(deleted.status, "verified");
  assert.deepEqual(gates, ["review plan and exemptions", "isolated trial and local browser", "delete"]);
  await assert.rejects(readFile(icon), { code: "ENOENT" });
  const backupId = deleted.observations.at(-1).evidence[0].id;
  assert.equal((await assetCommand(root, ["restore", backupId], { home: dir, approve })).status, "restored");
  const { plan } = await assetCommand(root, ["inspect", "obsolete.svg"]);
  const command = ["delete", "obsolete.svg", "--plan", plan];
  const receipt = await assetCommand(root, command, { home: dir, approve });
  assert.equal(receipt.status, "deleted");
  assert.equal(receipt.verified, 14);
  assert.equal(
    (await assetCommand(root, command, { home: dir, approve: async () => assert.fail() })).status,
    "blocked",
  );
  console.log("Agent baseline, selective apply, dark regression, engineering, resume and rollback passed");
} finally {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true });
}
