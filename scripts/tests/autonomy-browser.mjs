import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { askAgent } from "../../dist/agent.js";
import { replay } from "../../dist/provider.js";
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
  assert.deepEqual(failed, ["1-dark"]);
  assert.deepEqual(gates, ["review plan and exemptions", "browser", "apply", "run project code locally"]);
  const after = css.replace("var(--old)", "var(--new)");
  assert.equal(await readFile(file, "utf8"), after);
  regression = false;
  const resume = () => recover(root, "resume", id, approve, dir);
  assert.equal((await resume()).status, "verified");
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
  assert.equal((await cleanup(approve)).status, "verified");
  assert.deepEqual(gates, ["review plan and exemptions", "isolated trial and local browser", "delete"]);
  await assert.rejects(readFile(icon), { code: "ENOENT" });
  console.log("Agent baseline, selective apply, dark regression, engineering, resume and rollback passed");
} finally {
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true });
}
