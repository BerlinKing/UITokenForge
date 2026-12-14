import path from "node:path";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { PNG } from "pngjs";
import { digest } from "./coverage.mjs";

export const imageHash = (bytes) => digest(bytes.toString("base64"));
export const pixelLimit = 4096 * 4096;
const safeId = (id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
function decode(bytes) {
  if (bytes.length > 16 * 1024 * 1024 || bytes.readUInt32BE(16) > 4096 || bytes.readUInt32BE(20) > 4096)
    throw Error("Screenshot limit");
  return PNG.sync.read(bytes);
}

// Unchanged migrations have zero tolerance. Missing pixels on either side
// count as changes, including transparent pixels at a resized edge.
export function pixelDiff(before, after) {
  const a = decode(before),
    b = decode(after);
  const width = Math.max(a.width, b.width),
    height = Math.max(a.height, b.height);
  const diff = new PNG({ width, height });
  let changed = 0,
    total = 0,
    x0 = width,
    y0 = height,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const left = x < a.width && y < a.height,
        right = x < b.width && y < b.height;
      if (!left && !right) continue;
      total++;
      const i = (y * a.width + x) * 4,
        j = (y * b.width + x) * 4,
        k = (y * width + x) * 4;
      if (left && right && a.data.readUInt32BE(i) === b.data.readUInt32BE(j)) {
        const gray = 190 + Math.round((a.data[i] + a.data[i + 1] + a.data[i + 2]) / 12);
        diff.data.fill(gray, k, k + 3);
        diff.data[k + 3] = 255;
      } else {
        diff.data.writeUInt32BE(0xe21b55ff, k);
        changed++;
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
      }
    }
  return {
    changed,
    total,
    bounds: changed ? { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } : null,
    png: changed ? PNG.sync.write(diff) : undefined,
  };
}

export function visualStore(journal) {
  const directory = journal + ".visual";
  function filename(hash) {
    if (!safeId(hash)) throw Error("Invalid screenshot digest");
    return path.join(directory, hash + ".png");
  }
  async function load(hash) {
    const file = filename(hash);
    if ((await realpath(file)) !== file) throw Error("Unsafe screenshot");
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) throw Error("Invalid screenshot");
    const bytes = await readFile(file);
    if (imageHash(bytes) !== hash) throw Error("Screenshot drift");
    return bytes;
  }
  async function put(hash, bytes) {
    if (!bytes || imageHash(bytes) !== hash) throw Error("Missing screenshot");
    await mkdir(directory, { mode: 0o700 }).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
    if ((await realpath(directory)) !== directory) throw Error("Unsafe screenshot directory");
    try {
      await writeFile(filename(hash), bytes, { flag: "wx", mode: 0o600 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    await load(hash);
  }
  async function report(data) {
    const html = visualHtml(data),
      file = path.join(directory, digest(html) + ".html");
    if ((await realpath(directory)) !== directory) throw Error("Unsafe screenshot directory");
    try {
      await writeFile(file, html, { flag: "wx", mode: 0o600 });
    } catch (e) {
      if (e.code !== "EEXIST" || (await realpath(file)) !== file || (await readFile(file, "utf8")) !== html)
        throw e;
    }
    return file;
  }
  return { directory, load, put, report };
}

export async function compareVisual(store, rows, baseline, observations, captures, applied, drift) {
  const cases = [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const [id, b] of baseline) {
    const row = byId.get(id),
      a = observations.get(id);
    const reasons = [];
    if (drift) reasons.push("source-drift");
    let pixels;
    if (!a) reasons.push("missing-observation");
    else {
      if (!a.linked) reasons.push("binding");
      if (a.computed !== b.computed || a.computed !== row.expected) reasons.push("computed-style");
      if (digest(a.environment ?? null) !== digest(b.environment ?? null)) reasons.push("environment");
      if (digest(a.box ?? null) !== digest(b.box ?? null)) reasons.push("layout");
      if (store) {
        const before = await store.load(b.image),
          after = captures.get(a.image);
        await store.put(a.image, after);
        const { png, ...stats } = pixelDiff(before, after);
        pixels = stats;
        if (png) {
          reasons.push("pixels");
          pixels.diff = imageHash(png);
          await store.put(pixels.diff, png);
        }
      } else if (a.image !== b.image) reasons.push("image-hash");
    }
    const target = applied.has(JSON.stringify([row.ref, row.offset]));
    cases.push({
      id,
      key: row.key,
      state: row.state,
      theme: row.theme,
      viewport: row.viewport,
      locale: row.locale,
      selector: row.selector,
      property: row.property,
      scope: target ? "changed" : "retained",
      roleChecked: !!row.roleSelector && !!a,
      dataChecked: !!row.dataSelector && !!a,
      token: row.token,
      expectedToken: target ? row.target : row.token,
      expected: row.expected,
      before: b.image,
      after: a?.image,
      beforeComputed: b.computed,
      afterComputed: a?.computed,
      beforeBox: b.box,
      afterBox: a?.box,
      environment: b.environment,
      afterEnvironment: a?.environment,
      masks: row.masks ?? [],
      pixels,
      reasons,
      status: !a || drift ? "unverified" : reasons.length ? "failed" : "passed",
    });
  }
  return {
    schema: "governui.visual/1",
    directory: store?.directory,
    tolerance: 0,
    policy: "unchanged",
    cases,
  };
}

// A local, script-free view. Only validated content hashes become image URLs.
// Do not embed source snippets, page text, selectors, credentials or requests.
export function visualHtml(report) {
  const esc = (value) =>
    String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  const image = (label, id, missing) =>
    "<figure><figcaption>" +
    label +
    "</figcaption>" +
    (safeId(id) ? '<img alt="' + label + '" src="' + id + '.png">' : missing) +
    "</figure>";
  const ok = report.cases.filter((c) => c.status === "passed").length;
  const reasons = {
    binding: "变量未生效",
    "computed-style": "计算样式改变",
    environment: "运行环境变化",
    layout: "位置或尺寸改变",
    pixels: "像素变化",
    "source-drift": "源码变化",
    "missing-observation": "未取得实景",
  };
  const box = (b) =>
    b
      ? [b.x, b.y].map(Math.round).join(", ") + " · " + Math.round(b.width) + "×" + Math.round(b.height)
      : "—";
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src \'self\' file:; style-src \'unsafe-inline\'; base-uri \'none\'"><title>Govern UI · 实景对照</title>' +
    "<style>body{margin:40px auto;padding:0 20px;max-width:1040px;font:15px/1.6 system-ui;color:#172036;background:#f5f6f9}article{background:white;padding:20px 24px;margin:18px 0;border-radius:12px;overflow-wrap:anywhere}h2{font-size:17px;margin:0}p,figcaption{color:#516174}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:10px}figure{margin:0;background:#f3f5f8;padding:12px;border-radius:6px}figcaption{font-size:13px;margin-bottom:12px}img{max-width:100%}strong{color:#076649}.warn{color:#ac263a}code{font-size:13px}</style><main><b>Govern UI</b><h1>实景对照 · " +
    ok +
    " / " +
    report.cases.length +
    " 项通过</h1><p>预期外观保持不变。逐像素比较控件截图，红色标出变化。位置与尺寸单独核对。此记录仅覆盖采集时的状态。</p>" +
    [...report.cases]
      .sort((a, b) => Number(a.status === "passed") - Number(b.status === "passed"))
      .map((c) => {
        const label = c.status === "passed" ? "通过" : c.status === "failed" ? "未通过" : "未验证";
        return (
          '<article><strong class="' +
          (c.status === "passed" ? "" : "warn") +
          '">' +
          label +
          " · " +
          (c.scope === "changed" ? "修改位置" : "保留位置") +
          " " +
          c.reasons.map((r) => reasons[r]).join("、") +
          "</strong><h2>" +
          esc(c.id) +
          " · " +
          (c.state === c.theme ? "" : esc(c.state) + " · ") +
          esc(c.theme) +
          " · " +
          esc(c.viewport.width) +
          "×" +
          esc(c.viewport.height) +
          " · " +
          esc(c.locale) +
          (c.environment?.motion === "reduce" ? " · 减少动态效果" : "") +
          "</h2><p><code>" +
          esc(c.property) +
          "　" +
          esc(c.beforeComputed) +
          " → " +
          esc(c.afterComputed ?? "—") +
          "</code><br>坐标与尺寸（约）　" +
          esc(box(c.beforeBox)) +
          " → " +
          esc(box(c.afterBox)) +
          "　额外遮罩 " +
          c.masks.length +
          " 处</p><section>" +
          image("写入前", c.before, "无基线") +
          image("写入后", c.after, "未采集") +
          image(
            c.pixels ? "变化 " + c.pixels.changed + " / " + c.pixels.total + " 像素" : "差异",
            c.pixels?.diff,
            c.pixels ? "无像素变化" : "无法比较",
          ) +
          "</section></article>"
        );
      })
      .join("") +
    "</main></html>"
  );
}
