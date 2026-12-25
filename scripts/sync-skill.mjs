#!/usr/bin/env node

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const ROOT_SKILL_PATH = path.join(root, "SKILL.md");
const PLUGIN_SKILL_PATH = path.join(root, "skills", "ui-token-forge", "SKILL.md");

const PLUGIN_RUNTIME_NOTE =
  "> **Plugin runtime setup:** The CLI scripts live at the plugin root (`<plugin-root>/scripts/govern.mjs`, which is `../../scripts/govern.mjs` relative to this `SKILL.md`). On first run after installing from Git, if `<plugin-root>/node_modules` does not exist yet, install production dependencies once with `npm ci --omit=dev --prefix <plugin-root>`.";

/**
 * Derive `skills/ui-token-forge/SKILL.md` deterministically from root `SKILL.md`.
 */
export function renderPluginSkill(rootSkillContent) {
  const normalized = rootSkillContent.replace(/\r\n/g, "\n");
  const headingMarker = "# UITokenForge\n";
  const headingIdx = normalized.indexOf(headingMarker);
  if (headingIdx === -1) {
    throw new Error("Root SKILL.md is missing '# UITokenForge' heading.");
  }

  let body =
    normalized.slice(0, headingIdx + headingMarker.length) +
    "\n" +
    PLUGIN_RUNTIME_NOTE +
    normalized.slice(headingIdx + headingMarker.length);

  body = body.replaceAll("<skill-dir>", "<plugin-root>");
  body = body.replace(/\]\((prompts|references|docs)\//g, "](../../$1/");
  return body;
}

async function main() {
  const checkOnly = process.argv.includes("--check");
  const rootContent = await readFile(ROOT_SKILL_PATH, "utf8");
  const expected = renderPluginSkill(rootContent);

  if (checkOnly) {
    let actual = "";
    try {
      actual = await readFile(PLUGIN_SKILL_PATH, "utf8");
    } catch {
      console.error("Missing skills/ui-token-forge/SKILL.md. Run `npm run sync:skill`.");
      process.exitCode = 1;
      return;
    }
    if (actual !== expected) {
      console.error("skills/ui-token-forge/SKILL.md is out of sync with SKILL.md. Run `npm run sync:skill`.");
      process.exitCode = 1;
      return;
    }
    console.log("skills/ui-token-forge/SKILL.md is in sync with SKILL.md.");
    return;
  }

  await mkdir(path.dirname(PLUGIN_SKILL_PATH), { recursive: true });
  await writeFile(PLUGIN_SKILL_PATH, expected, "utf8");
  console.log("Synced skills/ui-token-forge/SKILL.md from SKILL.md.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
