import { test } from "node:test";
import assert from "node:assert/strict";
import {
  rm,
  readFile,
  writeFile,
  appendFile,
  symlink,
  readdir,
} from "node:fs/promises";
import path from "node:path";
import { PNG } from "pngjs";
import { sample, contract } from "./component-sample.mjs";
import { componentReport } from "../lib/component-ownership.mjs";
import { classify, exactRemoval } from "../lib/component-decisions.mjs";
import {
  createRehearsal,
  componentBatch,
  previewRehearsal,
} from "../lib/component-batch.mjs";

async function capture(root, spec) {
  const png = PNG.sync.write(new PNG({ width: 2, height: 2 }));
  return spec.scenarios.flatMap((scene) =>
    [...spec.targets, ...spec.retain].map((control) => ({
      scene,
      control,
      png,
      name: "Back",
      focused: scene.state === "focus-visible",
      clicks: 1,
      box: { x: 0, y: 0, width: 32, height: 32 },
      styles: { borderRadius: "9999px", color: "black" },
    })),
  );
}
const allow = { approve: async () => true, capture };
async function setup(t) {
  const { root, put } = await sample();
  t.after(() => rm(root, { recursive: true, force: true }));
  await put(
    "lib/Button.tsx",
    `const v=cva("inline-flex",{variants:{size:{sm:"rounded-full h-8",md:"rounded-8 h-9"}}});
 export function Button(p){return <button className={v(p)} {...p}/>}`,
  );
  const files = ["pages/A.tsx", "pages/B.tsx"];
  const original = `import {Button} from "../lib/Button";
 export function Screen(){return <Button size="sm" aria-label="Back" onClick={back} className="ml-auto rounded-full h-8"/>}`;
  for (const file of files) await put(file, original);
  await put(
    "pages/Dynamic.tsx",
    original.replace(
      '"ml-auto rounded-full h-8"',
      '{cn(active && "rounded-full")}',
    ),
  );
  await put(
    "contract.json",
    JSON.stringify({
      ...contract,
      axes: { size: ["sm", "md"] },
      combinations: [],
      styles: [],
    }),
  );
  const dir = await createRehearsal(root, [
    ...files,
    "pages/Dynamic.tsx",
    "lib/Button.tsx",
    "contract.json",
  ]);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const copy = path.join(dir, "copy");
  const r = await componentReport(copy, { contract: "contract.json" });
  const targets = files.map((file) => r.sites.find((s) => s.file === file).id);
  const spec = {
    contract: "contract.json",
    scope: files,
    targets,
    retain: ["other"],
    scenarios: ["light", "dark"].flatMap((theme) =>
      ["default", "focus-visible"].map((state) => ({
        theme,
        state,
        width: 390,
      })),
    ),
  };
  const preview = await previewRehearsal(dir, spec);
  const prepare = (opts) =>
    componentBatch(
      "prepare",
      dir,
      { spec, fingerprint: preview.fingerprint },
      opts ?? allow,
    );
  const read = async () =>
    Promise.all(files.map((f) => readFile(path.join(copy, f), "utf8")));
  return { root, dir, copy, original, files, read, spec, preview, prepare, r };
}

test("captures contextual styles and never removes radius based on size alone for these calls", async (t) => {
  const { copy, original, files, r } = await setup(t);
  const site = r.sites.find((item) => item.file === files[0]);
  assert.ok(exactRemoval(r, site, original));
  for (const [attribute, key, value] of [
    ['placement="mediaCard"', "placement", "mediaCard"],
    ['iconAction="add"', "iconAction", "add"],
    ["iconAction={deleting ? undefined : 'add'}", "iconAction", "?"],
    ["isLoading={pending}", "isLoading", "?"],
  ]) {
    const source = original.replace("<Button ", `<Button ${attribute} `);
    await writeFile(path.join(copy, files[0]), source);
    const report = await componentReport(copy, { contract: "contract.json" });
    const current = report.sites.find((item) => item.file === files[0]);
    assert.equal(current.props[key], value);
    assert.equal(current.dynamic.includes(key), value === "?");
    assert.equal(exactRemoval(report, current, source), undefined);
  }
});

test("six decisions preserve uncertainty and do not supply patches", () => {
  const selected = { id: "button" },
    site = {
      target: "button",
      props: { size: "sm" },
      dynamic: [],
      id: "i",
      bindings: [],
    };
  const bindings = ["rounded-full", "rounded-8", "w-10", "bg-red"].map(
    (value, i) => ({
      value,
      state: "default",
      property: i === 2 ? "width" : "color",
      rules: i === 3 ? ["C08"] : [],
    }),
  );
  const rows = classify({
    selected,
    sites: [
      { ...site, bindings },
      { ...site, prediction: "independent" },
      { ...site, dynamic: ["spread"] },
    ],
    native: [],
    standards: ["rounded-full", "rounded-8"].map((value, i) => ({
      value,
      axis: "size",
      kind: "utility",
      variant: i ? "md" : "sm",
    })),
  });
  assert.deepEqual(
    rows.map((x) => x.kind),
    ["remove", "map", "layout", "extend", "keep", "review"],
  );
  assert.ok(rows.every((x) => !x.edits));
});

test("OC5 only exact local literals, fresh contract and authorized scopes", async (t) => {
  const { dir, copy, files, read, spec, preview, prepare, r, original } =
    await setup(t);
  assert.deepEqual(
    preview.changes.map((c) => c.from),
    [" rounded-full", " rounded-full"],
  );
  await assert.rejects(
    previewRehearsal(dir, { ...spec, scope: files.slice(0, 1) }),
    /scope/,
  );
  const dynamic = {
    ...spec,
    scope: [...files, "pages/Dynamic.tsx"],
    targets: [r.sites.find((s) => s.file.endsWith("Dynamic.tsx")).id],
  };
  const d = await previewRehearsal(dir, dynamic);
  assert.equal(d.changes.length, 0);
  await assert.rejects(
    componentBatch(
      "prepare",
      dir,
      { spec: dynamic, fingerprint: d.fingerprint },
      allow,
    ),
    /dynamic/,
  );
  await assert.rejects(prepare({}), /Cancelled/);
  await assert.rejects(
    prepare({ ...allow, capture: async () => [] }),
    /Missing baseline/,
  );
  await assert.rejects(
    prepare({
      ...allow,
      capture: async (...a) =>
        (await capture(...a)).filter((x) => x.control !== "other"),
    }),
    /Missing baseline/,
  );
  await assert.rejects(
    componentBatch(
      "prepare",
      dir,
      {
        spec: { ...spec, retain: ["changed"] },
        fingerprint: preview.fingerprint,
      },
      allow,
    ),
    /Stale preview/,
  );
  const { id } = await prepare();
  await assert.rejects(
    componentBatch("apply", dir, id, {
      ...allow,
      approve: (kind) => kind === "browser",
    }),
    /Cancelled/,
  );
  await appendFile(path.join(copy, "contract.json"), " ");
  await assert.rejects(componentBatch("apply", dir, id, allow), /Stale/);
  await assert.rejects(prepare(), /Stale/);
  assert.deepEqual(await read(), [original, original]);
});

test("expired baseline and out-of-scope links are blocked before writing", async (t) => {
  const { dir, copy, root, prepare, read, original } = await setup(t);
  const { id } = await prepare();
  const now = Date.now;
  try {
    Date.now = () => now() + 301000;
    await assert.rejects(componentBatch("apply", dir, id, allow), /Stale/);
  } finally {
    Date.now = now;
  }
  await symlink(root, path.join(copy, "unsafe"));
  await assert.rejects(componentBatch("apply", dir, id, allow), /snapshot/);
  await assert.rejects(previewRehearsal(root, {}), /temporary/);
  await assert.rejects(
    createRehearsal(root, ["../outside.tsx"]),
    /project-relative/,
  );
  assert.deepEqual(await read(), [original, original]);
});

test("partial commit, targeted recovery and later edits", async (t) => {
  const { root, dir, copy, prepare, read, original, files, spec } =
    await setup(t);
  const { id } = await prepare();
  await assert.rejects(
    componentBatch("apply", dir, id, {
      ...allow,
      onProgress: () => {
        throw Error("interrupted");
      },
    }),
    /interrupted/,
  );
  assert.deepEqual(
    (await componentBatch("status", dir, id)).states.map((x) => x.state),
    ["after", "before"],
  );
  await assert.rejects(componentBatch("resume", dir, id, {}), /adapter/);
  const completed = await componentBatch("resume", dir, id, allow);
  assert.equal(completed.status, "verified");
  assert.deepEqual(completed.checks.remaining, []);
  assert.equal(completed.comparison.length, 12);
  const again = await previewRehearsal(dir, spec);
  assert.equal(again.changes.length, 0);
  assert.deepEqual(again.unchanged, spec.targets);
  assert.deepEqual(again.blocked, []);
  assert.equal(
    (
      await componentBatch("prepare", dir, {
        spec,
        fingerprint: again.fingerprint,
      })
    ).status,
    "unchanged",
  );
  const changed = original.replace(" rounded-full", "");
  assert.deepEqual(await read(), [changed, changed]);
  await assert.rejects(componentBatch("rollback", dir, id, {}), /Cancelled/);
  const edited = path.join(copy, files[0]);
  await appendFile(edited, "// manual");
  await assert.rejects(componentBatch("rollback", dir, id, allow), /drift/);
  assert.deepEqual(await read(), [changed + "// manual", changed]);
  await writeFile(edited, changed);
  assert.equal(
    (await componentBatch("rollback", dir, id, allow)).status,
    "rolled-back",
  );
  assert.deepEqual(await read(), [original, original]);
  assert.equal(await readFile(path.join(root, files[0]), "utf8"), original);
});

test("mismatched focus, pixels, styles and retained behavior fail independently", async (t) => {
  const { dir, prepare } = await setup(t);
  const { id } = await prepare();
  const result = await componentBatch("apply", dir, id, {
    ...allow,
    capture: async (...args) => {
      const rows = await capture(...args);
      rows[0].focused = true;
      rows[1].styles.borderRadius = "0px";
      rows[2].clicks = 0;
      const png = PNG.sync.read(rows[3].png);
      png.data[0] = 255;
      rows[3].png = PNG.sync.write(png);
      return rows;
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.comparison.filter((c) => !c.passed).length, 4);
  assert.equal(result.comparison.filter((c) => c.pixels).length, 1);
  assert.equal(
    (await componentBatch("rollback", dir, id, allow)).status,
    "rolled-back",
  );
});

test("drift during approval and lost baseline abort before first edit", async (t) => {
  const { dir, copy, original, read, prepare } = await setup(t);
  const { id } = await prepare();
  await assert.rejects(
    componentBatch("apply", dir, id, {
      ...allow,
      approve: async (kind) => {
        if (kind === "apply")
          await appendFile(path.join(copy, "lib/Button.tsx"), " ");
        return true;
      },
    }),
    /drift/,
  );
  const file = path.join(copy, "lib/Button.tsx");
  await writeFile(file, (await readFile(file, "utf8")).slice(0, -1));
  const batches = path.join(dir, ".govern-ui", "batches");
  const [project] = await readdir(batches);
  await rm(path.join(batches, project, "component.visual"), {
    recursive: true,
  });
  await assert.rejects(componentBatch("apply", dir, id, allow));
  assert.deepEqual(await read(), [original, original]);
});
