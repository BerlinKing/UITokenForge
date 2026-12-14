import { createServer } from "node:http";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { observe } from "../lib/probe.mjs";
const server = createServer((req, res) => {
  res
    .writeHead(200, { "content-type": "text/html" })
    .end(
      '<!doctype html><style>:root{--ink:red}button{color:var(--ink);width:220px;height:42px}span{display:inline-block;width:60px;height:20px;background:lime}</style><b id="role">Editor</b><b id="data">Ready</b><button>Save <span data-govern-private>Private</span><span class="stamp">12:00</span></button>',
    );
});
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const row = {
    id: "base",
    key: ["home", "editor", "save"],
    role: "Editor",
    data: "Ready",
    roleSelector: "#role",
    dataSelector: "#data",
    selector: "button",
    token: "--ink",
    status: "yellow",
    theme: "light",
    state: "light",
    motion: "reduce",
    locale: "en-US",
    viewport: { width: 420, height: 360 },
    variant: "primary",
    design: "test",
    property: "color",
    expected: "rgb(255, 0, 0)",
    steps: [],
    url: "http://127.0.0.1:" + server.address().port + "/",
    masks: [{ selector: ".stamp", reason: "live time" }],
  };
  const captures = new Map();
  const results = await observe(
    { source: "sample" },
    [
      row,
      { ...row, id: "private", selector: "[data-govern-private]" },
      { ...row, id: "wrong-role", role: "Guest" },
      { ...row, id: "wrong-data", data: "Empty" },
      { ...row, id: "masked", masks: [{ selector: "button", reason: "hidden" }] },
    ],
    false,
    { captures },
  );
  assert.deepEqual([...results.keys()], ["base"]);
  const hit = results.get("base");
  assert.equal(hit.environment.motion, "reduce");
  assert.equal(hit.environment.scale, 1);
  assert.equal(captures.size, 1);
  const { data } = PNG.sync.read(captures.get(hit.image));
  let count = 0;
  for (let i = 0; i < data.length; i += 4) if (data.readUInt32BE(i) === 0x161616ff) count++;
  assert.ok(count >= 2400);
  console.log("Visual privacy, dynamic masks, motion, role and data checks passed.");
} finally {
  server.closeAllConnections();
  server.close();
}
