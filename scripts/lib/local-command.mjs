import path from "node:path";
import { readJson } from "./utils.mjs";

export async function runLocal(args) {
  const [command, subcommand] = args;
  if (!["components", "tailwind", "design", "map", "changes", "token"].includes(command))
    throw new Error("Unknown local command");
  if (!subcommand || subcommand.startsWith("--")) throw new Error("Expected repository path");
  const token = command === "token" ? args[2] : undefined;
  const reserved = ["--to", "--json", "--scope", "--spec"];
  if (command === "token" && (!token || reserved.includes(token))) throw Error("Expected CSS variable");
  const flags =
    command === "components"
      ? ["--scope", "--name", "--owner", "--contract", "--baseline", "--exceptions"]
      : command === "tailwind"
        ? ["--scope", "--tokens", "--preset"]
        : command === "token"
          ? ["--scope", "--spec", "--to"]
          : command === "design"
            ? ["--scope", "--spec", "--filter"]
            : command === "map"
              ? ["--scope", "--recon", "--previous"]
              : ["--scope", "--base"];
  const seen = new Set();
  for (let i = token ? 3 : 2; i < args.length; i++) {
    const key = args[i];
    if (seen.has(key)) throw new Error(`Duplicate option: ${key}`);
    seen.add(key);
    if (flags.includes(key)) {
      if (
        !args[i + 1] ||
        (args[i + 1].startsWith("--") &&
          key !== "--filter" &&
          !(key === "--to" && !reserved.includes(args[i + 1])))
      )
        throw new Error(`${key} requires a value`);
      i++;
    } else if (
      key !== "--json" &&
      !(command === "components" && ["--html", "--emit-baseline", "--enforce"].includes(key)) &&
      !(command === "tailwind" && ["--compiled-stdin", "--patch"].includes(key)) &&
      !(command === "changes" && key === "--staged")
    ) {
      throw new Error(`Unsupported read-only option: ${key}`);
    }
  }
  const value = (key) => (seen.has(key) ? args[args.indexOf(key, 2) + 1] : null);
  const scope = value("--scope") ?? ".";
  if (command === "components") {
    if (seen.has("--json") && seen.has("--html")) throw Error("Select one output format");
    const { componentReport, formatComponents } = await import("./component-ownership.mjs");
    const scan = () =>
      componentReport(subcommand, {
        scope,
        name: value("--name"),
        owner: value("--owner"),
        contract: value("--contract"),
      });
    if (["--baseline", "--exceptions", "--emit-baseline", "--enforce"].some((key) => seen.has(key))) {
      const emitting = seen.has("--emit-baseline");
      const enforcing = seen.has("--enforce");
      const json = seen.has("--json");
      if (
        !value("--contract") ||
        seen.has("--html") ||
        (emitting && (enforcing || value("--exceptions"))) ||
        (!emitting && !value("--baseline"))
      )
        throw Error("Invalid component check options");
      const { componentProject, componentSnapshot, compareComponents, formatCheck, pruneBaseline } =
        await import("./component-check.mjs");
      try {
        const project = await componentProject(subcommand);
        const snapshot = componentSnapshot(await scan(), project);
        if (emitting) {
          const next = value("--baseline")
            ? pruneBaseline(snapshot, await readJson(value("--baseline")))
            : snapshot.baseline;
          console.log(JSON.stringify(next, null, 2));
          return;
        }
        const previous = await readJson(value("--baseline"));
        const exceptions = value("--exceptions") ? await readJson(value("--exceptions")) : [];
        const result = compareComponents(snapshot, previous, exceptions);
        console.log(json ? JSON.stringify({ ...result, enforcing }) : formatCheck(result));
        if (enforcing && result.blocked.length) process.exitCode = 2;
      } catch (error) {
        const known = [
          "Component check needs",
          "Incomplete component scan",
          "Invalid component baseline",
          "Corrupt or mismatched",
          "Contract changed",
          "Expected exception list",
          "Invalid or mismatched component exception",
        ];
        const reason = known.some((s) => error.message?.startsWith(s))
          ? error.message
          : "Check source, contract, baseline and exceptions";
        if (json && !emitting) console.log(JSON.stringify({ status: "failed", reason }));
        else console.error("Component check failed: " + reason);
        process.exitCode = 1;
      }
      return;
    }
    const report = await scan();
    if (seen.has("--html")) {
      const { componentHtml } = await import("./component-report.mjs");
      console.log(componentHtml(report));
    } else console.log(seen.has("--json") ? JSON.stringify(report) : formatComponents(report));
    return;
  }
  if (command === "tailwind") {
    if (seen.has("--patch") && seen.has("--json")) throw Error("Select one output format");
    const { tailwindPlan, formatTailwind } = await import("./tailwind.mjs");
    const report = await tailwindPlan(subcommand, {
      scope,
      preset: value("--preset"),
      tokens: value("--tokens"),
      patch: seen.has("--patch"),
      compiled: seen.has("--compiled-stdin") ? process.stdin : undefined,
    });
    if (seen.has("--patch")) process.stdout.write(report);
    else console.log(seen.has("--json") ? JSON.stringify(report, null, 2) : formatTailwind(report));
    return;
  }
  if (command === "token") {
    const { tokenImpact, formatImpact } = await import("./token-impact.mjs");
    const report = await tokenImpact(subcommand, token, { scope, spec: value("--spec"), to: value("--to") });
    console.log(seen.has("--json") ? JSON.stringify(report, null, 2) : formatImpact(report));
    return;
  }
  if (command === "design") {
    const { designSystem, formatDesign, filterDesign } = await import("./design.mjs");
    const report = await designSystem(subcommand, { scope, spec: value("--spec") });
    const term = value("--filter") ?? "";
    console.log(
      seen.has("--json") ? JSON.stringify(filterDesign(report, term), null, 2) : formatDesign(report, term),
    );
    return;
  }
  if (command === "map") {
    const { productMap, formatMap } = await import("./product-map.mjs");
    const input = (flag) => (seen.has(flag) ? readJson(path.resolve(value(flag))) : undefined);
    const map = await productMap(subcommand, {
      scope,
      previous: await input("--previous"),
      recon: await input("--recon"),
    });
    if (seen.has("--json")) console.log(JSON.stringify(map, null, 2));
    else process.stdout.write(`${formatMap(map)}\n`);
  } else {
    const { checkChanges, formatChanges } = await import("./changes.mjs");
    const report = await checkChanges(subcommand, {
      scope,
      base: value("--base") ?? "HEAD",
      staged: seen.has("--staged"),
    });
    if (seen.has("--json")) console.log(JSON.stringify(report, null, 2));
    else process.stdout.write(`${formatChanges(report)}\n`);
    if (report.status === "blocked") process.exitCode = 2;
  }
}
