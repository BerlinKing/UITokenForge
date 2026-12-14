import path from "node:path";
import { readJson } from "./utils.mjs";

export async function runLocal(args) {
  const [command, subcommand] = args;
  if (command !== "map" && command !== "changes") throw new Error("Expected map or changes");
  if (!subcommand || subcommand.startsWith("--")) throw new Error("Expected repository path");
  const flags = command === "map" ? ["--scope", "--recon", "--previous"] : ["--scope", "--base"];
  const seen = new Set();
  for (let i = 2; i < args.length; i++) {
    const key = args[i];
    if (seen.has(key)) throw new Error(`Duplicate option: ${key}`);
    seen.add(key);
    if (flags.includes(key)) {
      if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`${key} requires a value`);
      i++;
    } else if (key !== "--json" && !(command === "changes" && key === "--staged")) {
      throw new Error(`Unsupported read-only option: ${key}`);
    }
  }
  const value = key => seen.has(key) ? args[args.indexOf(key, 2) + 1] : null;
  const scope = value("--scope") ?? ".";
  if (command === "map") {
    const { productMap, formatMap } = await import("./product-map.mjs");
    const input = flag => seen.has(flag) ? readJson(path.resolve(value(flag))) : undefined;
    const map = await productMap(subcommand, { scope, previous: await input("--previous"), recon: await input("--recon") });
    if (seen.has("--json")) console.log(JSON.stringify(map, null, 2));
    else process.stdout.write(`${formatMap(map)}\n`);
  } else {
    const { checkChanges, formatChanges } = await import("./changes.mjs");
    const report = await checkChanges(subcommand, { scope, base: value("--base") ?? "HEAD", staged: seen.has("--staged") });
    if (seen.has("--json")) console.log(JSON.stringify(report, null, 2));
    else process.stdout.write(`${formatChanges(report)}\n`);
    if (report.status === "blocked") process.exitCode = 2;
  }
}
