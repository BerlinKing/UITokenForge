import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { pageId } from "../../dist/product.js";
import { chat } from "../../dist/agent.js";
const temp = await mkdtemp(path.join(os.tmpdir(), "page-browser-"));
const root = path.join(temp, "repo"),
  entry = "pages/desk.tsx",
  id = pageId(entry);
let visits = 0;
const server = createServer((req, res) => {
  visits++;
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><div id="role">Guest</div><div id="data">Empty</div>
 <button id="switch" onclick="document.querySelector('#role').textContent='Editor';document.querySelector('#save').disabled=false">Edit</button>
 <button id="load" onclick="document.querySelector('#data').textContent='Ready'">Load</button>
 <button id="save" disabled onclick="const out=document.querySelector('#result');out.textContent=document.querySelector('#data').textContent==='Ready'?'Saved':'Failed';out.style.color=out.textContent==='Saved'?'green':'red'">Save</button>
 <div id="result" style="color: black">Idle</div>`);
});
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await mkdir(path.join(root, "pages"), { recursive: true });
  const src =
    "export default function Desk(){return <button onClick={save} disabled={!isEditor}>Save</button>}";
  await writeFile(path.join(root, entry), src);
  const scenario = (state, steps, role, data, result, expected) => ({
    id: state,
    state,
    url: "http://127.0.0.1:" + server.address().port + "/desk",
    role,
    roleSelector: "#role",
    data,
    dataSelector: "#data",
    selector: "#result",
    assertVisible: "#result",
    result,
    expected,
    property: "color",
    locale: "en-US",
    theme: "light",
    viewport: { width: 640, height: 480 },
    steps: steps.map((selector) => ({ action: "click", selector })),
  });
  const cases = [
    scenario("role", ["#switch"], "Editor", "Empty", "Idle", "rgb(0, 0, 0)"),
    scenario("empty", [], "Guest", "Empty", "Idle", "rgb(0, 0, 0)"),
    scenario("success", ["#switch", "#load", "#save"], "Editor", "Ready", "Saved", "rgb(0, 128, 0)"),
    scenario("failure", ["#switch", "#save"], "Editor", "Empty", "Failed", "rgb(255, 0, 0)"),
    {
      ...scenario("success", ["#switch", "#load", "#save"], "Editor", "Ready", "Saved", "rgb(1, 1, 1)"),
      id: "wrong-color",
      theme: "dark",
    },
    { ...scenario("role", ["#switch"], "Owner", "Empty", "Idle", "rgb(0, 0, 0)"), id: "wrong-role" },
    {
      ...scenario("role", ["#load"], "Guest", "Ready", "Idle", "rgb(0, 0, 0)"),
      id: "no-transition",
    },
    {
      id: "no-tour",
      state: "onboarding",
      na: true,
      basis: "The test desk contains only load and save controls.",
    },
  ];
  await writeFile(path.join(root, "checks.json"), JSON.stringify({ entry, cases }));
  const verify = "/verify-page " + id + " checks.json";
  const commands = [
      "/knowledge desk",
      verify,
      "cancel",
      verify,
      "VERIFY",
      "/knowledge desk",
      "edit",
      "/exit",
    ],
    log = [];
  await chat(
    {
      root,
      model: "mock",
      allowNetwork: true,
      notice: (s) => log.push(s),
      prompt: async () => {
        const step = commands.shift();
        if (step === undefined) throw Error("unexpected prompt");
        if (step === "VERIFY") assert.equal(visits, 0);
        if (step === "edit") {
          await writeFile(path.join(root, entry), src + " // changed");
          return "/knowledge desk";
        }
        return step;
      },
    },
    (r) => log.push(r.message),
    {
      home: temp,
      env: { OPENAI_API_KEY: "fake" },
      provider: () => ({ generate: () => assert.fail("no model allowed") }),
    },
  );
  const output = log.join("\n");
  assert.match(output, /已取消本次页面验证/);
  assert.match(output, /状态清单 37 项 · 绿 4 · 黄 \d+ · 红 \d+ · 白 1/);
  assert.match(output, /Saved · color rgb\(0, 128, 0\) · 截图摘要 [a-f0-9]{64}/);
  assert.match(output, /no-transition .*未核实/);
  assert.match(output, /wrong-role .*未核实/);
  assert.match(output, /wrong-color .*未核实/);
  assert.match(output, /页面已变化，实景记录已停用/);
  assert.match(log.at(-1), /状态清单 34 项 · 绿 0/);
  console.log(
    "Page verification: cancellation, role, empty data, success, failure, wrong style/role, exemption and stale evidence passed.",
  );
} finally {
  server.close();
  await rm(temp, { recursive: true, force: true });
}
