import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceClassTokenInLine(lineText, oldToken, newToken) {
  const escaped = escapeRegExp(oldToken);
  // Match standalone Tailwind token bounded by whitespace, quotes, or backticks
  const regex = new RegExp(`(^|[\\s"'` + "`" + `])${escaped}(?=$|[\\s"'` + "`" + `])`, "g");
  let count = 0;
  let updated = lineText.replace(regex, (_, lead) => {
    count += 1;
    return newToken ? `${lead}${newToken}` : lead;
  });
  if (count > 0 && !newToken) {
    // Collapse redundant double spaces created by token deletion inside class strings
    updated = updated
      .replace(/(["'`])\s+/g, "$1")
      .replace(/\s+(["'`])/g, "$1")
      .replace(/ {2,}/g, " ");
  }
  return { updated, count };
}

function replaceCssVarInLine(lineText, oldVar, newVar) {
  const escaped = escapeRegExp(oldVar);
  const regex = new RegExp(`${escaped}(?![A-Za-z0-9_-])`, "g");
  let count = 0;
  const updated = lineText.replace(regex, () => {
    count += 1;
    return newVar;
  });
  return { updated, count };
}

function replaceRawLiteralInLine(lineText, oldVal, newVal) {
  const escaped = escapeRegExp(oldVal);
  const regex = new RegExp(escaped, "gi");
  let count = 0;
  const updated = lineText.replace(regex, () => {
    count += 1;
    return newVal;
  });
  return { updated, count };
}

export async function applySweepFixes(repoRoot, report, options = {}) {
  const root = path.resolve(repoRoot);
  const write = Boolean(options.write);
  const allowedTiers = new Set(
    (options.tiers ?? ["T0"]).map((t) => String(t).toUpperCase())
  );

  const candidates = report.findings.filter(
    (f) => f.autofixable && f.replacement !== null && allowedTiers.has(f.tier)
  );

  const byFile = new Map();
  for (const f of candidates) {
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push(f);
  }

  const diffs = [];
  let totalReplacements = 0;
  let filesChanged = 0;
  const skipped = [];

  for (const [relFile, fileFindings] of byFile.entries()) {
    const absPath = path.join(root, relFile);
    const original = await readFile(absPath, "utf8");
    const lines = original.split("\n");
    const fileChanges = [];

    for (const f of fileFindings) {
      const idx = (f.line ?? 1) - 1;
      if (idx < 0 || idx >= lines.length) {
        skipped.push({ id: f.id, file: relFile, line: f.line, reason: "Line out of range" });
        continue;
      }
      const before = lines[idx];
      let res;
      if (f.value.startsWith("--")) {
        res = replaceCssVarInLine(before, f.value, f.replacement);
      } else if (f.ruleId === "t1.pattern-matched-color") {
        res = replaceRawLiteralInLine(before, f.value, f.replacement);
      } else {
        res = replaceClassTokenInLine(before, f.value, f.replacement);
      }
      if (res.count === 1 && res.updated !== before) {
        lines[idx] = res.updated;
        totalReplacements += res.count;
        fileChanges.push({
          line: f.line,
          ruleId: f.ruleId,
          tier: f.tier,
          from: f.value,
          to: f.replacement,
          count: res.count,
        });
      } else {
        skipped.push({ id: f.id, file: relFile, line: f.line, value: f.value, reason: "Exact token not found on target line" });
      }
    }

    if (fileChanges.length > 0) {
      filesChanged += 1;
      const nextText = lines.join("\n");
      if (write) {
        await writeFile(absPath, nextText, "utf8");
      }
      diffs.push({
        file: relFile,
        changes: fileChanges,
      });
    }
  }

  return {
    schema: "uitokenforge.sweep-fix/2",
    write,
    tiers: [...allowedTiers],
    filesChanged,
    replacementsApplied: totalReplacements,
    skippedCount: skipped.length,
    diffs,
    skipped,
  };
}

import postcss from "postcss";
import ts from "typescript";

// Offsets are UTF-16 indices into the reviewed preimage, never a line-wide search.
export function exactEdit(file, text, {offset,from,to}) {
  if (!Number.isInteger(offset) || offset<0 || from===to || !text.startsWith(from,offset)) return false;
  let hit=false;
  if (file.endsWith(".css") && [from,to].every(v=>/^--[a-zA-Z0-9_-]+$/.test(v))) {
    postcss.parse(text,{map:false}).walkDecls(d=>{
      if (d.prop.startsWith("--") || d.raws.value?.raw || d.value!=="var("+from+")") return;
      hit ||= offset===d.source.start.offset+d.prop.length+d.raws.between.length+4;
    });
  } else if (/\.[jt]sx$/.test(file) && [from,to].every(v=>/^(?:[\w-]+:)*(?:bg|text|border)-[\w-]+$/.test(v)) &&
      from.slice(0,from.lastIndexOf(":")+1)===to.slice(0,to.lastIndexOf(":")+1)) {
    const sf=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
    if (sf.parseDiagnostics.length) return false;
    function visit(n) {
      if (ts.isJsxAttribute(n) && n.name.getText(sf)==="className" && n.initializer && ts.isStringLiteral(n.initializer)) {
        const raw=n.initializer.getText(sf).slice(1,-1);
        for (const m of raw.matchAll(/\S+/g)) if (m[0]===from && n.initializer.getStart(sf)+1+m.index===offset) hit=true;
      }
      ts.forEachChild(n,visit);
    }
    visit(sf);
  }
  return hit;
}
