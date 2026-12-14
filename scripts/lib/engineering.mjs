import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readSource } from "./product-map.mjs";
import { digest } from "./coverage.mjs";

// Commands come from a fixed list. A project script can still run arbitrary code.
// Ask separately, show lifecycle hooks and never capture its output in the report.
export async function engineering(inv, checks, approve, signal) {
  if (!checks?.length) return [];
  if (!Array.isArray(checks) || !checks.every((n) => ["test", "build", "type-check"].includes(n)))
    throw Error("Invalid checks");
  const pkg = inv.sources.get("package.json");
  if (!pkg) return [{ status: "missing-package" }];
  const scripts = JSON.parse(pkg).scripts ?? {};
  const results = [];
  for (const name of new Set(checks)) {
    if (!scripts[name]) {
      results.push({ name, status: "unavailable" });
      break;
    }
    const hooks = Object.fromEntries(["pre" + name, name, "post" + name].map((n) => [n, scripts[n]]));
    await approve("run project code locally", { root: inv.root, source: inv.source, name, hooks });
    if ((await readSource(inv.root, "package.json")) !== pkg) throw Error("Project scripts changed");
    const { PATH, HOME, TMPDIR } = process.env;
    try {
      await promisify(execFile)("npm", ["run", name], {
        cwd: inv.root,
        signal,
        env: { PATH, HOME, TMPDIR, CI: "true" },
        timeout: 120000,
        maxBuffer: 4 * 1024 * 1024,
        shell: false,
      });
      results.push({ name, status: "passed", scripts: digest(hooks) });
    } catch {
      results.push({ name, status: "failed", scripts: digest(hooks) });
      break;
    }
  }
  return results;
}
