import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { tokenImpact } from "../lib/token-impact.mjs";
import { pageId } from "../../dist/product.js";
import { chat } from "../../dist/agent.js";

const temp = await mkdtemp(path.join(os.tmpdir(), "govern-token-browser-")),
  root = path.join(temp, "app");
const css =
  ":root{--ink:red}.save{color:var(--ink)}@media(prefers-color-scheme:dark){:root{--ink:blue}}@media(max-width:500px){#save{color:red}}";
let requests = 0;
const server = createServer((req, res) => {
  requests++;
  res.setHeader("Content-Type", "text/html");
  res.end(
    "<!doctype html><style>" +
      css +
      '</style><span id="role">Editor</span><span id="data">Ready</span><button id="save" class="save">Save</button><button id="other">Save</button>',
  );
});
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await mkdir(path.join(root, "pages"), { recursive: true });
  const entry = "pages/desk.tsx";
  await writeFile(
    path.join(root, entry),
    'import "../styles.css";export default ()=> <button className="save" id="save">Save</button>',
  );
  await writeFile(path.join(root, "styles.css"), css);
  const report = await tokenImpact(root, "--ink");
  const tokenPath = report.paths[0].id;
  const scenario = (theme, width, expected, selector = "#save") => ({
    id: theme + width,
    state: theme,
    tokenPath,
    url: "http://127.0.0.1:" + server.address().port + "/desk",
    role: "Editor",
    roleSelector: "#role",
    data: "Ready",
    dataSelector: "#data",
    assertVisible: selector,
    selector,
    result: "Save",
    property: "color",
    expected,
    locale: "en-US",
    viewport: { width, height: 480 },
    theme,
    steps: [],
  });
  const cases = [
    scenario("light", 720, "rgb(255, 0, 0)"),
    scenario("dark", 720, "rgb(0, 0, 255)"),
    scenario("light", 360, "rgb(255, 0, 0)"),
    scenario("light", 640, "rgb(0, 0, 0)", "#other"),
  ];
  await writeFile(path.join(root, "checks.json"), JSON.stringify({ entry, token: "--ink", cases }));
  await writeFile(
    path.join(root, "wrong.json"),
    JSON.stringify({ entry, token: "--ink", cases: [{ ...cases[0], tokenPath: "bad" }] }),
  );
  const verify = "/verify-page " + pageId(entry) + " ";
  const commands = [
    "/knowledge desk",
    verify + "wrong.json",
    verify + "checks.json",
    "VERIFY",
    "/token --ink",
    "edit",
    "/exit",
  ];
  const log = [];
  await chat(
    {
      root,
      model: "test",
      allowNetwork: true,
      notice: (s) => log.push(s),
      prompt: async (label) => {
        const step = commands.shift();
        if (!step) throw Error("extra prompt");
        if (label.includes("VERIFY")) {
          assert.equal(step, "VERIFY");
          assert.equal(requests, 0);
        }
        if (step === "edit") {
          await writeFile(path.join(root, "styles.css"), css.replace("--ink:red", "--ink:black"));
          return "/token --ink";
        }
        return step;
      },
    },
    () => {},
    {
      env: { OPENAI_API_KEY: "fake" },
      home: temp,
      provider: () => ({
        generate() {
          assert.fail("No model requests");
        },
      }),
    },
  );
  const output = log.find((s) => s.includes("本次会话实景回执"));
  assert.ok(output, log.join("\n"));
  assert.match(output, /light720 .*变量生效.*rgb\(255, 0, 0\)/);
  assert.match(output, /dark720 .*变量生效.*rgb\(0, 0, 255\)/);
  assert.match(output, /light360 .*可能被覆盖/);
  assert.match(output, /light640 .*缺少绑定证据/);
  assert.match(log.at(-1), /旧 Token 实景证据已停用/);
  console.log(
    "Token browser checks passed: both themes, same-color override, wrong control, invalid path and stale version.",
  );
} finally {
  server.close();
  await rm(temp, { recursive: true, force: true });
}
