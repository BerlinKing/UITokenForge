import { createServer } from "node:http";
import { inventory } from "./coverage.mjs";
import { readSource } from "./product-map.mjs";

// Never run a repository's dev scripts or expose an arbitrary project tree.
export async function withSite(root, m, approve, run) {
  if (m.port === undefined) return run();
  const port = m.port;
  const origin = "http://127.0.0.1:" + port;
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    m.functions.some((f) => f.states.some((s) => !s.na && s.url !== origin + "/"))
  )
    throw Error("Invalid static entry");
  const inv = await inventory(root);
  const html = inv.sources.get("index.html") ?? "";
  const css = html.match(/^\s*<link rel="stylesheet" href="\/?([\w-]+\.css)">/)?.[1];
  if (!css || !inv.sources.has(css) || /<script|<iframe|\bon\w+\s*=/i.test(html))
    throw Error("Unsupported entry");
  const files = new Map([
    ["/", "index.html"],
    ["/" + css, css],
  ]);
  const start = Date.now();
  if (
    !(await approve("start static preview", {
      root: inv.root,
      origin,
      files: [...files.values()],
      source: inv.source,
    })) ||
    Date.now() - start > 300000
  )
    throw Error("Cancelled");
  const server = createServer(async (req, res) => {
    const name = files.get(req.url);
    if (!name || req.headers.host !== origin.slice(7) || req.method !== "GET")
      return res.writeHead(404).end();
    try {
      const data = await readSource(inv.root, name);
      res
        .writeHead(200, {
          "content-type": name === css ? "text/css" : "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
        })
        .end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  try {
    return await run();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
