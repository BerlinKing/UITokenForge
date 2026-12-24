import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sweepRepository } from "../lib/sweep/engine.mjs";
import { SPEC_SCHEMA } from "../lib/sweep/schema.mjs";
import { formatVerifyCascadeTerminal, verifyCascadeForFile } from "../lib/sweep/tailwind-cascade.mjs";

const GOVERN_CLI = fileURLToPath(new URL("../govern.mjs", import.meta.url));

async function createTempRepo(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "uitokenforge-cascade-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return dir;
}

const BASE_SPEC = {
  schema: SPEC_SCHEMA,
  project: "cascade-test",
  version: "1.0",
  policies: {
    checkTailwindPalette: false,
    checkUnknownTailwindTokens: false,
    checkDarkTheme: false,
    checkTailwindCascade: true,
  },
};

test("T1 true positives: detects all 4 Tailwind 3 compile-time cascade traps accurately", async () => {
  const repo = await createTempRepo({
    "src/ContainerOrderBug.tsx": `
      export function GridLayout() {
        return (
          <div className="[@container_x_(min-width:768px)]:[--cols:2] [@container_x_(min-width:1440px)]:[--cols:4]">
            <section className="md:grid-cols-2 [@container_x_(min-width:1440px)]:grid-cols-4" />
          </div>
        );
      }
    `,
    "src/ShorthandResetBug.tsx": `
      export function MaskedCard() {
        return (
          <div className="after:[mask:linear-gradient(#fff_0_0)_content-box,linear-gradient(#fff_0_0)] after:[mask-composite:exclude]">
            <div className="[background:linear-gradient(red,blue)] [background-size:cover] [background-position:center]" />
            <div className="[animation:spin_1s_linear_infinite] [animation-delay:200ms]" />
            <div className="[border:1px_solid_currentColor] [border-color:var(--x)] border-2" />
          </div>
        );
      }
    `,
    "src/DescendantPseudoLeak.tsx": `
      export function InteractiveList() {
        return (
          <ul className="[&_.child]:hover:opacity-100 [&_.item]:focus-within:underline [&>button]:active:scale-95">
            <li className="child">Item</li>
          </ul>
        );
      }
    `,
    "src/InlineVarShadowing.tsx": `
      import type React from "react";

      function LocalCard({ className }: { className?: string }) {
        return <div className={className} style={{ "--card-pad": "12px" } as React.CSSProperties} />;
      }

      export function Wrapper() {
        return (
          <>
            <div
              style={{ "--foo": "10px" } as React.CSSProperties}
              className="md:[--foo:24px]"
            />
            <div className="[&_.slot]:[--bar:32px]">
              <div className="slot" style={{ "--bar": "16px" }} />
            </div>
            <LocalCard className="[--card-pad:24px]" />
          </>
        );
      }
    `,
  });

  try {
    const report = await sweepRepository(repo, { specObject: BASE_SPEC });
    const byRule = (ruleId) => report.findings.filter((f) => f.ruleId === ruleId);

    // 1. tailwind.container-media-order-inversion (P0)
    const containerBugs = byRule("tailwind.container-media-order-inversion");
    assert.equal(containerBugs.length, 2);
    assert.ok(containerBugs.every((f) => f.tier === "P0"));
    const overlapBug = containerBugs.find((f) => f.value.includes("768px") && f.value.includes("1440px"));
    assert.ok(overlapBug, "Expected overlapping @container 768px + 1440px finding");
    assert.match(overlapBug.suggestion, /min-width:768px and max-width:1439\.98px/);
    const mixedBug = containerBugs.find((f) => f.value.includes("md:grid-cols-2"));
    assert.ok(mixedBug, "Expected mixed @media + @container finding");

    // 2. tailwind.shorthand-resets-longhand (P0)
    const shorthandBugs = byRule("tailwind.shorthand-resets-longhand");
    assert.equal(shorthandBugs.length, 4);
    assert.ok(shorthandBugs.every((f) => f.tier === "P0"));
    assert.ok(shorthandBugs.some((f) => f.value.includes("after:[mask:") && f.value.includes("after:[mask-composite:exclude]")));
    assert.ok(shorthandBugs.some((f) => f.value.includes("[background:") && f.value.includes("[background-size:cover]")));
    assert.ok(shorthandBugs.some((f) => f.value.includes("[animation:") && f.value.includes("[animation-delay:200ms]")));
    assert.ok(shorthandBugs.some((f) => f.value.includes("[border:") && f.value.includes("[border-color:")));

    // 3. tailwind.descendant-pseudo-leak (T0)
    const leakBugs = byRule("tailwind.descendant-pseudo-leak");
    assert.equal(leakBugs.length, 3);
    assert.ok(leakBugs.every((f) => f.tier === "T0"));
    assert.ok(leakBugs.some((f) => f.suggestion.includes("[&_.child:hover]:opacity-100")));
    assert.ok(leakBugs.some((f) => f.suggestion.includes("[&_.item:focus-within]:underline")));
    assert.ok(leakBugs.some((f) => f.suggestion.includes("[&>button:active]:scale-95")));

    // 4. tailwind.inline-var-shadowing (T1)
    const shadowBugs = byRule("tailwind.inline-var-shadowing");
    assert.equal(shadowBugs.length, 3);
    assert.ok(shadowBugs.every((f) => f.tier === "T1"));
    assert.ok(shadowBugs.some((f) => f.value === "md:[--foo:24px]" && f.suggestion.includes("md:![--foo:24px]")));
    assert.ok(shadowBugs.some((f) => f.value === "[&_.slot]:[--bar:32px]"));
    assert.ok(shadowBugs.some((f) => f.value === "[--card-pad:24px]"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("T1 true negatives: mutually exclusive ranges, pure longhands, child-bound pseudos, and !important produce 0 false positives", async () => {
  const repo = await createTempRepo({
    "src/SafePatterns.tsx": `
      import { cn, cva } from "./utils";

      const cardVariants = cva("rounded", {
        variants: {
          mode: {
            solid: "[background:var(--surface)]",
            image: "[background-size:cover] [background-position:center]",
          },
        },
      });

      export function SafeComponent({ alt }: { alt: boolean }) {
        return (
          <div className="[@container_x_(min-width:768px)_and_(max-width:1439.98px)]:[--cols:2] [@container_x_(min-width:1440px)]:[--cols:4]">
            {/* Mutually exclusive range syntax */}
            <div className="[@container_x_(width<768px)]:grid-cols-1 [@container_x_(width>=768px)]:grid-cols-2" />

            {/* Standard Tailwind responsive breakpoints only */}
            <div className="sm:grid-cols-1 md:grid-cols-2 xl:grid-cols-4" />

            {/* Pure longhand mask & background & border */}
            <div className="after:[mask-image:linear-gradient(#fff_0_0),linear-gradient(#fff_0_0)] after:[mask-clip:content-box,border-box] after:[mask-origin:content-box,border-box] after:[mask-composite:exclude]" />
            <div className="bg-[linear-gradient(to_right,var(--a),var(--b))] bg-cover bg-center border border-2 border-solid" />

            {/* Different pseudo-elements do not collide */}
            <div className="before:[background:var(--a)] after:[background-size:cover]" />

            {/* Mutually exclusive ternary branches */}
            <div className={cn(alt ? "[background:var(--a)]" : "[background-size:cover]")} />

            {/* Correctly bound descendant hover and intentional parent hover */}
            <ul className="[&_.child:hover]:opacity-100 hover:[&_.child]:underline" />

            {/* Inline CSS variable overridden WITH !important */}
            <div style={{ "--foo": "10px" }} className="![--foo:24px] md:![--foo:32px]" />

            {/* Parent default var overridden by child inline style (without descendant selector) */}
            <div className="[--size:16px]">
              <span style={{ "--size": "24px" }} />
            </div>
          </div>
        );
      }
    `,
  });

  try {
    const report = await sweepRepository(repo, { specObject: BASE_SPEC });
    const cascadeFindings = report.findings.filter((f) => f.ruleId.startsWith("tailwind."));
    assert.deepEqual(cascadeFindings, []);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("T1 sweep verify-cascade CLI and API run cleanly with graceful fallback when tailwindcss is absent", async () => {
  const repo = await createTempRepo({
    "src/Bad.tsx": `
      export const Bad = () => (
        <div className="[@container_x_(min-width:768px)]:[--cols:2] [@container_x_(min-width:1440px)]:[--cols:4]" />
      );
    `,
    "src/Good.tsx": `
      export const Good = () => (
        <div className="[@container_x_(min-width:768px)_and_(max-width:1439.98px)]:[--cols:2] [@container_x_(min-width:1440px)]:[--cols:4]" />
      );
    `,
  });

  try {
    const badResult = await verifyCascadeForFile(path.join(repo, "src/Bad.tsx"), { cwd: repo, repoRoot: repo });
    assert.equal(badResult.passed, false);
    assert.equal(badResult.staticFindings.length, 1);
    assert.equal(badResult.staticFindings[0].ruleId, "tailwind.container-media-order-inversion");
    assert.match(formatVerifyCascadeTerminal(badResult), /FAIL/);

    const goodResult = await verifyCascadeForFile(path.join(repo, "src/Good.tsx"), { cwd: repo, repoRoot: repo });
    assert.equal(goodResult.passed, true);
    assert.equal(goodResult.staticFindings.length, 0);

    // CLI invocation check
    const badCli = spawnSync(
      process.execPath,
      [GOVERN_CLI, "sweep", "verify-cascade", path.join(repo, "src/Bad.tsx"), "--cwd", repo, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(badCli.status, 2);
    const parsedBad = JSON.parse(badCli.stdout);
    assert.equal(parsedBad.passed, false);

    const goodCli = spawnSync(
      process.execPath,
      [GOVERN_CLI, "sweep", "verify-cascade", path.join(repo, "src/Good.tsx"), "--cwd", repo, "--json"],
      { encoding: "utf8" }
    );
    assert.equal(goodCli.status, 0);
    const parsedGood = JSON.parse(goodCli.stdout);
    assert.equal(parsedGood.passed, true);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
