import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { coverage, inventory, draft } from "../lib/coverage.mjs";
import { observe } from "../lib/probe.mjs";

const root = await mkdtemp(path.join(tmpdir(), "consumer-"));
const css =
  ":root{--action:red;--alias:var(--action);--other:red}@media(prefers-color-scheme:dark){:root{--action:blue;--other:green}}.save{color:var(--alias)}.other{color:var(--other)}";
const button = '<button class="save">Save</button>';
const server = createServer((req, res) => {
  const modal = req.url === "/modal";
  res.setHeader("Content-Type", "text/html");
  res.end(
    "<style>" +
      css +
      '</style><button class="other">Cancel</button>' +
      (modal
        ? '<button id="open" onclick="document.querySelector(\'dialog\').showModal()">Edit</button><dialog>' +
          button +
          "</dialog>"
        : button),
  );
});
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeFile(path.join(root, "style.css"), css);
  await writeFile(path.join(root, "Button.tsx"), 'import "./style.css";export default ()=>' + button);
  for (const name of ["Home", "Modal"])
    await writeFile(
      path.join(root, name + ".tsx"),
      'import Button from "./Button";\nexport default ()=>' +
        (name === "Modal" ? "<dialog><Button/></dialog>" : "<Button/>"),
    );
  const inv = await inventory(root),
    m = draft(inv, "--action");
  assert.equal(m.functions.length, 2);
  for (const f of m.functions) {
    const modal = f.page === "Modal.tsx";
    f.feature = "Save";
    for (const s of f.states) {
      if (["light", "dark"].includes(s.state) || (modal && s.state === "dialog")) {
        Object.assign(s, {
          reason: "fixture",
          anchor: "<Button",
          condition: "enabled",
          role: "primary",
          variant: "default",
          selector: ".save",
          locale: "en",
          design: "save action",
          data: "local",
          expected: s.theme === "light" ? "rgb(255, 0, 0)" : "rgb(0, 0, 255)",
          url: "http://127.0.0.1:" + server.address().port + (modal ? "/modal" : "/"),
          steps: modal ? [{ action: "click", selector: "#open" }] : [],
          ...(modal ? { assertVisible: "dialog[open]" } : {}),
        });
      } else {
        const { state, id } = s;
        for (const key of Object.keys(s)) delete s[key];
        Object.assign(s, {
          id,
          state,
          na: true,
          reason: "fixture excludes this scenario",
          basis: "static two-route test",
        });
      }
    }
  }
  const states = coverage(inv, m).rows;
  const home = await observe(
    inv,
    states.filter((r) => r.file === "Home.tsx"),
  );
  const partial = coverage(inv, m, home);
  assert.equal(partial.counts.green, 2);
  assert.equal(partial.counts.yellow, 3);
  assert.equal(partial.rate, 0.4);
  const modal = await observe(
    inv,
    states.filter((r) => r.file === "Modal.tsx"),
  );
  const full = coverage(inv, m, new Map([...home, ...modal]));
  assert.equal(full.accepted, true, JSON.stringify([full.errors, full.counts, full.failures, full.unowned]));
  const example = states.find((s) => s.state === "light");
  const wrong = await observe(inv, [{ ...example, selector: ".other" }]);
  assert.equal(wrong.get(example.id).pass, false);
  console.log("Shared button, alias, dialog, independent themes and same-color counterexample passed.");
} finally {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
