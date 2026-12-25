#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const version = pkg.version || "0.1.0";

const outBase = path.join(root, "dist-plugin");
const stageDir = path.join(outBase, "ui-token-forge");
const skillDir = path.join(stageDir, "skills", "ui-token-forge");
const pluginAssetsDir = path.join(stageDir, "assets");
const zipPath = path.join(outBase, `ui-token-forge-${version}.zip`);

await rm(stageDir, { recursive: true, force: true });
await rm(zipPath, { force: true });
await mkdir(skillDir, { recursive: true });
await mkdir(pluginAssetsDir, { recursive: true });

// 1. Copy plugin listing icons (512x512 PNG)
for (const file of ["icon.png", "icon-dark.png", "logo.png", "logo-dark.png"]) {
  await cp(path.join(root, "assets", "plugin", file), path.join(pluginAssetsDir, file));
}

// 2. Write portable Agent Plugins manifest (root plugin.json)
const manifest = {
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  name: "ui-token-forge",
  version,
  description:
    "Static UI governance for design tokens, component boundaries, and large-scale Tailwind CSS migrations.",
  author: {
    name: "Bailin Kang",
    email: "kangbailin@gmail.com",
    url: "https://kangbailin.com",
  },
  homepage: "https://github.com/BerlinKing/UITokenForge",
  repository: "https://github.com/BerlinKing/UITokenForge",
  license: "MIT",
  keywords: [
    "design-tokens",
    "design-system",
    "tailwind",
    "css",
    "ui-governance",
    "frontend",
    "static-analysis",
    "dark-mode",
  ],
  extensions: {
    "com.openai": {
      interface: {
        displayName: "UITokenForge",
        shortDescription: "Static UI & token governance",
        longDescription:
          "UITokenForge brings deterministic static UI governance to frontend repositories using TypeScript AST and PostCSS without executing target code. Map product modules, enforce canonical semantic tokens and .dark theme parity, guard Tailwind 3 compile-time cascade traps, block retired token resurrection and component boundary overrides, and lock per-module UI debt with ratchet.json PR baselines.",
        developerName: "Bailin Kang",
        category: "Developer Tools",
        capabilities: [
          "Static design token & dark-mode audit",
          "Tailwind 3 cascade trap verification",
          "Component boundary & retired token locks",
          "Per-module ratchet PR gate & offline HTML workbench",
        ],
        websiteURL: "https://kangbailin.com",
        supportURL: "https://github.com/BerlinKing/UITokenForge/issues",
        defaultPrompt: [
          "Audit design tokens and dark-mode parity in this repo.",
          "Check my recent git diff for UI token drift or cascade traps.",
          "Initialize a ratchet governance baseline for our frontend modules.",
        ],
        brandColor: "#C75C28",
        brandColorDark: "#E06D32",
        composerIcon: "./assets/icon.png",
        composerIconDark: "./assets/icon-dark.png",
        logo: "./assets/logo.png",
        logoDark: "./assets/logo-dark.png",
      },
      publication: {
        release_notes:
          "Initial public release of UITokenForge: static design token governance, Tailwind 3 cascade guards, component boundary checks, and per-module ratchet baselines.",
      },
    },
  },
};

// Sanity-check OpenAI public submission limits before packaging
const iface = manifest.extensions["com.openai"].interface;
if (manifest.name.length > 64) throw new Error("plugin name exceeds 64 chars");
if (iface.displayName.length > 30) throw new Error("displayName exceeds 30 chars");
if (iface.shortDescription.length > 30) {
  throw new Error(`shortDescription exceeds 30 chars (${iface.shortDescription.length})`);
}
for (const p of iface.defaultPrompt) {
  if (p.length > 128) throw new Error(`defaultPrompt exceeds 128 chars: ${p}`);
}

await writeFile(path.join(stageDir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);

// 3. Copy skill payload into skills/ui-token-forge/
const copyList = [
  "SKILL.md",
  "LICENSE",
  "package.json",
  "agents",
  "dist",
  "docs",
  "prompts",
  "references",
];

for (const entry of copyList) {
  await cp(path.join(root, entry), path.join(skillDir, entry), { recursive: true });
}

// Copy assets excluding assets/plugin (already at plugin root)
await cp(path.join(root, "assets"), path.join(skillDir, "assets"), {
  recursive: true,
  filter: (src) => !src.includes(`${path.sep}assets${path.sep}plugin`),
});

// Copy scripts excluding scripts/tests and build/sync helpers
await cp(path.join(root, "scripts"), path.join(skillDir, "scripts"), {
  recursive: true,
  filter: (src) =>
    !src.includes(`${path.sep}scripts${path.sep}tests`) &&
    !src.endsWith(`${path.sep}build-codex-plugin.mjs`) &&
    !src.endsWith(`${path.sep}sync-skill.mjs`),
});

// 4. Bundle pure-JS runtime dependencies so the plugin works out-of-the-box without npm install
const runtimeDeps = [
  "nanoid",
  "picocolors",
  "pngjs",
  "postcss",
  "re2js",
  "source-map-js",
  "typescript",
];

const skillNodeModules = path.join(skillDir, "node_modules");
await mkdir(skillNodeModules, { recursive: true });

for (const dep of runtimeDeps) {
  const srcDep = path.join(root, "node_modules", dep);
  const dstDep = path.join(skillNodeModules, dep);
  if (dep === "typescript") {
    // Keep only package.json, LICENSE, and lib/typescript.js (+ lib/lib.dom/es not needed for AST parse)
    await mkdir(path.join(dstDep, "lib"), { recursive: true });
    await cp(path.join(srcDep, "package.json"), path.join(dstDep, "package.json"));
    await cp(path.join(srcDep, "LICENSE.txt"), path.join(dstDep, "LICENSE.txt"));
    await cp(path.join(srcDep, "lib", "typescript.js"), path.join(dstDep, "lib", "typescript.js"));
  } else {
    await cp(srcDep, dstDep, { recursive: true });
  }
}

// 5. Create submission ZIP (files at ZIP root)
execFileSync("zip", ["-rq", zipPath, "."], { cwd: stageDir, stdio: "inherit" });

const zipStat = await stat(zipPath);
const mb = (zipStat.size / (1024 * 1024)).toFixed(2);
console.log(`Built Codex plugin package:`);
console.log(`  Directory: ${stageDir}`);
console.log(`  ZIP:       ${zipPath} (${mb} MiB)`);
