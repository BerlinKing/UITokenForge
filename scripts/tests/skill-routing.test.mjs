import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderPluginSkill } from "../sync-skill.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

function headingToAnchor(headingText) {
  return headingText
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function extractAnchors(markdown) {
  const anchors = new Set();
  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/^#{1,6}\s+(.+)$/);
    if (match) {
      anchors.add(headingToAnchor(match[1]));
    }
  }
  return anchors;
}

function extractLocalLinks(markdown) {
  const links = [];
  const pattern = /\[[^\]]+\]\(([^)]+)\)/g;
  for (const match of markdown.matchAll(pattern)) {
    const target = match[1].trim();
    if (!target || /^(https?:|mailto:|#)/i.test(target)) continue;
    links.push(target);
  }
  return links;
}

test("skills/ui-token-forge/SKILL.md stays strictly synced with root SKILL.md", async () => {
  const rootSkill = await readFile(path.join(root, "SKILL.md"), "utf8");
  const pluginSkill = await readFile(path.join(root, "skills", "ui-token-forge", "SKILL.md"), "utf8");
  assert.equal(
    pluginSkill,
    renderPluginSkill(rootSkill),
    "skills/ui-token-forge/SKILL.md drifted from SKILL.md; run `npm run sync:skill`",
  );
});

test("L0 SKILL.md and L1 route playbooks stay within size budgets and keep core guardrails", async () => {
  const rootSkill = await readFile(path.join(root, "SKILL.md"), "utf8");
  const pluginSkill = await readFile(path.join(root, "skills", "ui-token-forge", "SKILL.md"), "utf8");
  const optionalWorkflows = await readFile(path.join(root, "references", "optional-workflows.md"), "utf8");

  assert.ok(Buffer.byteLength(rootSkill, "utf8") <= 5000, "Root SKILL.md exceeded 5 KB L0 budget");
  assert.ok(Buffer.byteLength(pluginSkill, "utf8") <= 5500, "Plugin SKILL.md exceeded 5.5 KB L0 budget");
  assert.ok(
    Buffer.byteLength(optionalWorkflows, "utf8") <= 8000,
    "references/optional-workflows.md exceeded 8 KB budget",
  );

  // Core safety guardrails must remain pinned in L0 SKILL.md
  for (const required of [
    "prompts/system.md",
    "second model session",
    "Read-only by default",
    "confirmation codes",
    "legacy write flags",
    "registry.json",
    "gaps",
    "Cross-Route Escalation",
  ]) {
    assert.ok(rootSkill.includes(required), `Root SKILL.md is missing core guardrail: ${required}`);
  }

  const routesDir = path.join(root, "references", "routes");
  const routeFiles = (await readdir(routesDir)).filter((f) => f.endsWith(".md")).sort();
  assert.ok(routeFiles.length >= 5, "Expected at least 5 L1 route playbooks");

  for (const file of routeFiles) {
    const content = await readFile(path.join(routesDir, file), "utf8");
    const bytes = Buffer.byteLength(content, "utf8");
    assert.ok(bytes <= 5000, `Route playbook references/routes/${file} exceeded 5 KB budget (${bytes} B)`);
    assert.ok(
      rootSkill.includes(`references/routes/${file}`),
      `Orphan route playbook not linked from SKILL.md: references/routes/${file}`,
    );
    assert.ok(
      pluginSkill.includes(`../../references/routes/${file}`),
      `Orphan route playbook not linked from skills/ui-token-forge/SKILL.md: ${file}`,
    );
  }
});

test("all local markdown links and anchors in SKILL.md and route playbooks resolve", async () => {
  const routesDir = path.join(root, "references", "routes");
  const routeFiles = (await readdir(routesDir))
    .filter((f) => f.endsWith(".md"))
    .map((f) => path.join(routesDir, f));

  const filesToCheck = [
    path.join(root, "SKILL.md"),
    path.join(root, "skills", "ui-token-forge", "SKILL.md"),
    path.join(root, "references", "optional-workflows.md"),
    path.join(root, "references", "artifact-contracts.md"),
    path.join(root, "references", "asset-deprecation.md"),
    ...routeFiles,
  ];

  const anchorCache = new Map();

  for (const sourceFile of filesToCheck) {
    const content = await readFile(sourceFile, "utf8");
    const links = extractLocalLinks(content);
    for (const rawTarget of links) {
      const [filePart, anchorPart] = rawTarget.split("#");
      const resolved = path.resolve(path.dirname(sourceFile), filePart);
      await assert.doesNotReject(
        () => access(resolved),
        `Broken link in ${path.relative(root, sourceFile)}: ${rawTarget} -> ${path.relative(root, resolved)}`,
      );
      if (anchorPart) {
        if (!anchorCache.has(resolved)) {
          anchorCache.set(resolved, extractAnchors(await readFile(resolved, "utf8")));
        }
        const anchors = anchorCache.get(resolved);
        const normalizedAnchor = decodeURIComponent(anchorPart).toLowerCase();
        assert.ok(
          anchors.has(normalizedAnchor),
          `Broken anchor in ${path.relative(root, sourceFile)}: ${rawTarget} (missing #${normalizedAnchor})`,
        );
      }
    }
  }
});
