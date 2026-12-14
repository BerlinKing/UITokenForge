import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile, symlink, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { pixelDiff, visualStore, imageHash, compareVisual, visualHtml } from "../lib/visual.mjs";
import { validateProbe } from "../lib/probe.mjs";

function png(w, h, i) {
  const image = new PNG({ width: w, height: h });
  image.data.fill(255);
  if (i !== undefined) image.data[i * 4 + 3] = 0;
  return PNG.sync.write(image);
}
test("exact RGBA comparison marks one pixel and handles non-overlapping edges", () => {
  const a = png(3, 2);
  assert.deepEqual(pixelDiff(a, a), { changed: 0, total: 6, bounds: null, png: undefined });
  const diff = pixelDiff(a, png(3, 2, 4));
  assert.equal(diff.changed, 1);
  assert.deepEqual(diff.bounds, { x: 1, y: 1, width: 1, height: 1 });
  assert.equal(PNG.sync.read(diff.png).data.readUInt32BE(16), 0xe21b55ff);
  const edge = pixelDiff(a, png(2, 3));
  assert.equal(edge.changed, 4);
  assert.equal(edge.total, 8);
});
test("local evidence is content-addressed, private, immutable and rejects linked directories", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "p5-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = visualStore(path.join(root, "batch"));
  const bytes = png(2, 2),
    hash = imageHash(bytes);
  await store.put(hash, bytes);
  await store.put(hash, bytes);
  const file = path.join(store.directory, hash + ".png");
  assert.equal((await stat(file)).mode & 0o077, 0);
  await writeFile(file, "wrong");
  await assert.rejects(store.load(hash), /drift/);
  await assert.rejects(store.put(hash, bytes), /drift/);
  await assert.rejects(store.load("../abc"), /digest/);
  const other = visualStore(path.join(root, "unsafe"));
  await symlink(root, other.directory);
  await assert.rejects(other.put(hash, bytes), /Unsafe/);
});
test("unavailable evidence, environment drift and overridden bindings never count as passed", async () => {
  const row = {
    id: "one",
    key: ["page", "module", "feature"],
    property: "color",
    expected: "red",
    viewport: { width: 400, height: 600 },
  };
  const data = { image: "abc", computed: "red", environment: { browser: "old" }, linked: true };
  const run = (after, drift = false) =>
    compareVisual(undefined, [row], [["one", data]], new Map([["one", after]]), null, new Set(), drift).then(
      (r) => r.cases[0],
    );
  assert.equal((await run(undefined)).status, "unverified");
  assert.equal((await run(data, true)).status, "unverified");
  assert.deepEqual((await run({ ...data, environment: { browser: "new" } })).reasons, ["environment"]);
  assert.deepEqual((await run({ ...data, linked: false })).reasons, ["binding"]);
  assert.deepEqual((await run({ ...data, computed: "blue" })).reasons, ["computed-style"]);
});
test("offline report escapes labels and includes neither raw selector nor user text", () => {
  const html = visualHtml({
    cases: [
      {
        id: "<script>alert(1)</script>",
        selector: "SECRET",
        viewport: { width: 400, height: 600 },
        before: '"><img src="https://invalid">',
        masks: [],
        reasons: [],
        status: "passed",
        scope: "changed",
      },
    ],
  });
  assert.doesNotMatch(html, /SECRET|<script|https:\/\//);
  assert.match(html, /&lt;script&gt;/);
});
test("masking requires reasons and valid motion settings", () => {
  const r = {
    url: "http://127.0.0.1:3000",
    theme: "dark",
    state: "dark",
    selector: "button",
    data: "fixture",
    locale: "en",
    variant: "primary",
    design: "color",
    expected: "red",
    property: "color",
    viewport: { width: 400, height: 600 },
    steps: [],
  };
  validateProbe({ ...r, motion: "reduce", masks: [{ selector: ".time", reason: "clock" }] });
  for (const input of [
    { motion: "skip" },
    { masks: [{ selector: ".time" }] },
    { url: "http://localhost:8899/" },
  ])
    assert.throws(() => validateProbe({ ...r, ...input }));
});
