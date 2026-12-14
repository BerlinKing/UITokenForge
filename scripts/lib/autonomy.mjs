import { inventory, trace, draft, review, digest } from "./coverage.mjs";
import { investigate } from "./investigate.mjs";
import { scopePath } from "./product-map.mjs";
import { reviewAsset, assetSnapshot } from "./asset-review.mjs";
import { batch, recover } from "./batch.mjs";
import { withSite } from "./static-site.mjs";
import { validateProbe } from "./probe.mjs";

function rgb(value) {
  const hex = value === "red" ? "ff0000" : value?.match(/^#([0-9a-f]{6})$/i)?.[1];
  return (
    hex &&
    "rgb(" +
      hex
        .match(/../g)
        .map((x) => parseInt(x, 16))
        .join(", ") +
      ")"
  );
}

// The automatic adapter only knows plain HTML buttons. Unknown application
// states stay red. Exemptions here are proposals requiring a separate review.
function staticButton(inv, u) {
  const html = inv.sources.get("index.html") ?? "";
  if (
    inv.gaps.length ||
    [...inv.sources.keys()].some(
      (f) => !["index.html", "package.json"].includes(f) && !f.endsWith(".css") && !f.endsWith(".json"),
    ) ||
    !/^\s*<link rel="stylesheet" href="\/?[\w./-]+\.css">\s*(?:<button(?: id="[\w-]+")?>[^<>]+<\/button>\s*)+$/.test(
      html,
    ) ||
    (!html.includes('href="' + u.file + '"') && !html.includes('href="/' + u.file + '"')) ||
    !/^(?:button|#[\w-]+)$/.test(u.selector)
  )
    return;
  const buttons = [...html.matchAll(/<button(?: id="([\w-]+)")?>([^<>]+)<\/button>/g)].filter(
    (b) => u.selector === "button" || "#" + b[1] === u.selector,
  );
  const bindings = inv.definitions.filter((d) => d.name === u.name);
  if (
    buttons.length !== 1 ||
    bindings.length !== 1 ||
    bindings[0].selector !== ":root" ||
    !rgb(bindings[0].value)
  )
    return;
  return { label: buttons[0][2], expected: rgb(bindings[0].value) };
}

export async function propose(root, token, options) {
  if (options.port !== undefined) {
    if (options.url || !Number.isInteger(options.port) || options.port < 1024 || options.port > 65535)
      throw Error("Invalid port");
    options = { ...options, url: "http://127.0.0.1:" + options.port + "/" };
  }
  const inv = await inventory(root);
  const pages = await investigate(root, "map");
  const m = draft(inv, token);
  const uses = trace(inv, token).usages.filter((u) => !u.alias);
  const names = options.question.match(/--[\w-]+/g) ?? [];
  if (options.spec) {
    const file = scopePath(options.spec);
    if (!file.endsWith(".json") || !inv.sources.has(file)) throw Error("Invalid spec input");
    const input = JSON.parse(inv.sources.get(file));
    if (input.schema === "governui.batch/1") {
      if (
        input.token !== token ||
        (!options.confirmed && !options.batchOnly) ||
        input.confirmed !== digest(input.spec)
      )
        throw Error("Invalid binding");
      for (const k of [
        "spec",
        "confirmed",
        "checks",
        "framework",
        "registry",
        "previous",
        "origin",
        "functions",
        "edits",
        "decisions",
      ])
        if (input[k] != null) m[k] = input[k];
      if (input.project !== inv.project) throw Error("Stale input");
      if (input.source !== inv.source) {
        // A batch stored inside the project cannot hash its own contents.
        // Check its original scope first, then bind the preview (and any
        // decisions on the same edits) to the full current snapshot.
        const source = digest(
          [...inv.sources].filter(([name]) => name !== file).map(([name, text]) => [name, digest(text)]),
        );
        if (input.source !== source) throw Error("Stale input");
        const prior = review({ ...inv, source }, input);
        if (prior.errors.length) throw Error("Invalid binding");
        const current = review(inv, m);
        m.decisions = Object.fromEntries(
          prior.cards.flatMap((card, i) => (card.decision ? [[current.cards[i].scope, card.decision]] : [])),
        );
      }
    } else {
      if (options.batchOnly) throw Error("Expected reviewed batch");
      m.spec = input;
    }
    m.origin ||= options.spec;
    if (options.confirmed) m.confirmed = digest(m.spec);
  } else if (names.length === 2 && names[0] === token && names[1] !== token) {
    const role = "action";
    m.origin = "user goal, proposed button mapping";
    const properties = new Set(uses.map((u) => u.property));
    const property = new Map([
      ["color", "text"],
      ["background-color", "background"],
      ["border-top-color", "stroke"],
      ["fill", "icon"],
    ]).get(uses[0]?.property);
    if (properties.size === 1 && property) {
      m.spec.canonicalTokens[names[1]] = { role, property };
      m.spec.legacyTokens[token] = { replacement: names[1], tier: "T0", role };
    }
  }
  if (options.checks) m.checks = [...new Set([...(m.checks ?? []), ...options.checks])];
  m.port = options.port;
  let simple = !!uses.length && (!options.spec || m.functions[0]?.feature === "");
  if (!options.spec || m.functions[0]?.feature === "") {
    const seen = new Set();
    for (const [i, u] of uses.entries()) {
      const f = m.functions[i],
        button = staticButton(inv, u),
        rule = m.spec.legacyTokens?.[token];
      f.module = u.call?.tag || u.selector || u.file;
      f.feature = (button?.label || u.call?.tag || u.property || token) + " @" + u.offset + "-" + (i + 1);
      if (button) f.page = "index.html";
      simple &&= !!button;
      if (
        !seen.has(u.file + ":" + u.offset) &&
        u.name === token &&
        rule?.replacement &&
        u.file.endsWith(".css")
      ) {
        seen.add(u.file + ":" + u.offset);
        m.edits.push({
          file: u.file,
          offset: u.offset,
          from: token,
          to: rule.replacement,
          role: rule.role,
          visual: "unchanged",
        });
      }
      f.states = f.states.map((r) => {
        const common = {
          ...r,
          role: rule?.role ?? "action",
          target: rule?.replacement,
          design: m.origin || "static binding",
          variant: f.feature,
        };
        if (!button || !options.url)
          return r.state === "light"
            ? {
                ...common,
                condition: "static candidate",
                anchor: u.call?.tag ?? u.name,
                reason: "caller or CSS declaration",
              }
            : r;
        if (!["hover", "focus", "active", "light", "dark", "responsive", "locale"].includes(r.state))
          return {
            id: r.id,
            state: r.state,
            na: true,
            reason: "plain enabled button without application logic",
            basis: "index.html " + digest(inv.sources.get("index.html")),
          };
        const row = {
          ...common,
          anchor: u.name,
          condition: r.state,
          selector: u.selector,
          reason: "plain static button",
          url: options.url,
          expected: button.expected,
          press: r.state === "active",
          data: "static",
          locale: r.state === "locale" ? "zh-CN" : "en",
          viewport: r.state === "responsive" ? { width: 375, height: 720 } : r.viewport,
          steps: ["focus", "hover"].includes(r.state) ? [{ action: r.state, selector: u.selector }] : [],
        };
        validateProbe(row);
        return row;
      });
    }
  }
  const proposal = !options.spec && simple && !!m.edits.length;
  if (proposal) m.confirmed = digest(m.spec);
  const cards = review(inv, m).cards;
  const selected = options.only && new Set(options.only);
  if (
    selected &&
    (!selected.size ||
      selected.size !== options.only.length ||
      options.only.some((n) => !Number.isSafeInteger(n) || n < 1 || n > cards.length))
  )
    throw Error("Invalid selection");
  for (const [i, card] of cards.entries()) {
    if (selected && !selected.has(i + 1)) {
      m.decisions[card.scope] = { choice: "keep", reason: "outside selected positions" };
      continue;
    }
    const decision = options.decisions?.get(card.scope);
    if (decision) m.decisions[card.scope] = decision;
    else if (!card.decision && card.fixable && simple && m.confirmed)
      m.decisions[card.scope] = { choice: "change", reason: "proposed one-to-one static button rule" };
  }
  const p = await batch("preview", root, m);
  if (proposal) {
    if (inv.sources.has("spec.json")) {
      let rules;
      try {
        const input = JSON.parse(inv.sources.get("spec.json"));
        rules = input.schema === "governui.batch/1" ? input.spec : input;
      } catch {
        /* Invalid project metadata cannot establish a mapping. */
      }
      if (!rules || names.some((name) => rules.canonicalTokens?.[name] || rules.legacyTokens?.[name]))
        p.blocks.push("review project spec.json before automatic mapping");
    }
    const targets = inv.definitions.filter((d) => d.name === names[1]);
    if (
      targets.length !== 1 ||
      targets[0].selector !== ":root" ||
      !rgb(targets[0].value) ||
      rgb(targets[0].value) !== staticButton(inv, uses[0])?.expected
    )
      p.blocks.push("target binding missing, ambiguous or visually different");
  }
  if (selected && cards.some((card, i) => selected.has(i + 1) && p.skipped.includes(card.scope)))
    p.blocks.push("selected position not executable");
  const pending = proposal || m.functions.some((f) => f.states.some((s) => s.na));
  const rows = [
    ...inv.gaps,
    ...p.blocks,
    ...p.files,
    ...p.analysis.cards.map(({ scope, edit, decision, options }) => ({ scope, edit, decision, options })),
    ...m.functions.map(({ page, module, feature, states }) => ({
      page,
      module,
      feature,
      atom: states.find((s) => s.property)?.property,
      states: states.map((s) => s.state),
    })),
    ...pages.evidence,
  ];
  return {
    m,
    p,
    pending,
    observation: {
      tool: "preview",
      message:
        "候选清单，未授权。" + (pending ? "规范或不适用项须终端复核。" : "") + "回退使用批次号 " + p.id,
      status: p.blocks.length || !p.files.length ? "partial" : "static",
      counts: {
        ...p.map.counts,
        pages: pages.counts.pages,
        functions: m.functions.length,
        unowned: p.map.unowned.length,
        gaps: inv.gaps.length,
        files: p.files.length,
        blocked: p.blocks.length,
      },
      evidence: rows.slice(0, 50),
      omitted: Math.max(0, rows.length - 50),
    },
  };
}

export async function authorizePlan(root, proposal, approve) {
  const { p, m } = proposal;
  if (p.blocks.length || (!p.files.length && !proposal.asset) || !approve) return false;
  const ok = await approve("review plan and exemptions", {
    id: p.id,
    project: m.project,
    source: m.source,
    spec: m.spec,
    origin: m.origin,
    files: p.files,
    changes: p.changes,
    asset: m.asset,
    assetDigest: m.assetDigest,
    assetSnapshot: m.assetSnapshot,
    skipped: p.skipped,
    checks: m.checks,
    coverage: m.functions.map(({ page, module, feature, states }) => ({
      page,
      module,
      feature,
      required: states
        .filter((s) => !s.na)
        .map((s) => [s.state, s.selector, s.property, s.expected, s.theme]),
      exemptions: states.filter((s) => s.na).map((s) => [s.state, s.basis, s.reason]),
    })),
    recovery: proposal.asset ? "local SVG backup" : "govern-ui recover rollback " + p.id,
  });
  if (ok !== true || digest([m.project, m]) !== p.id) return false;
  const current = await inventory(root);
  return current.project === m.project && current.source === m.source && !current.gaps.length;
}

export async function executePlan(root, proposal, action, approve, signal, home) {
  const response = (status, message, data = {}) => ({
    tool: "execute",
    status,
    message,
    counts: {
      verified: data.verified ?? data.passed ?? 0,
      failed: data.failed?.length ?? data.failures ?? 0,
    },
    evidence: [data],
    omitted: 0,
  });
  const id = proposal?.p.id;
  const gate = async (kind, details) => {
    signal.throwIfAborted();
    const start = Date.now();
    return (await approve(kind, details, signal)) === true && !signal.aborted && Date.now() - start <= 300000;
  };
  try {
    if (
      !proposal ||
      !approve ||
      (proposal.asset ? action !== "delete" : !["verify", "apply"].includes(action)) ||
      !(await authorizePlan(root, proposal, gate))
    )
      return response("blocked", "没有可执行的已复核计划或授权已失效。");
    const result = await withSite(root, proposal.m, gate, () =>
      batch(action, root, proposal.m, gate, home, signal),
    );
    if (action === "delete")
      return response(
        result.status === "deleted" ? "verified" : "blocked",
        result.status === "deleted" ? "隔离试删、删除及复验通过。" : "删除未完成，请检查恢复记录。",
        result,
      );
    if (result.status === "baseline-blocked" || (action === "verify" && !result.accepted)) {
      const matrix = result.result ?? result;
      const failures = matrix.rows
        .filter((r) => !r.na && (r.status !== "green" || !r.evidence?.pass))
        .map((r) => r.id);
      return response("blocked", "写前验证未通过，源码保持不变。", {
        id,
        failed: failures,
        counts: matrix.counts,
        errors: matrix.errors,
      });
    }
    const ok = result.status === "verified" || result.accepted === true;
    return response(
      ok ? "verified" : result.status === "verification-failed" ? "failed" : "blocked",
      ok
        ? action === "verify"
          ? "写前验证通过，未修改源码。"
          : "已应用并复验批准的范围。"
        : "请检查失败状态与基线。写入后可用 recover resume 或 rollback 核对批次 " + id,
      result,
    );
  } catch (e) {
    const recovery =
      id && !proposal.asset
        ? await recover(root, "status", id, undefined, home).catch(() => undefined)
        : undefined;
    const applied = recovery?.files.some((f) => f.state === "after");
    return response(
      applied ? "failed" : "blocked",
      applied
        ? "源码已变更，复验未完成。请用 recover status 核对批次 " + id
        : "操作已停止。请核对授权、文件差异及已有批次记录。",
      {
        recovery,
        id,
        reason: /^(Cancelled|Expired|Source drift|Unexpected diff)/.test(e.message)
          ? e.message
          : "上次操作未完成",
      },
    );
  }
}

// An asset investigation never reuses a source-edit proposal. Bind the exact
// file contents and only offer a trial when a single static matrix is known.
export async function inspectAsset(root, name, options) {
  const inv = await inventory(root);
  if (!name || !options.question.includes(name)) throw Error("Name required");
  const findings = await reviewAsset(inv, name);
  if (findings.kind === "token") {
    const { tokenImpact } = await import("./token-impact.mjs");
    const impact = await tokenImpact(root, name, { signal: options.signal, to: findings.replacement?.name });
    if (impact.comparison?.decision === "retain") findings.action = "retain";
    findings.impact = {
      counts: impact.counts,
      decision: impact.decision,
      comparison: impact.comparison,
      paths: impact.paths
        .slice(0, 40)
        .map((p) => ({ page: p.page, module: p.module, feature: p.feature, states: p.states })),
    };
  }
  const item = findings.name;
  const matches = findings.matches ?? [item];
  let proposal;
  const tokens = [...new Set(inv.refs.filter((r) => !r.alias).map((r) => r.name))];
  if (
    !findings.blockers.length &&
    findings.action === "trial" &&
    tokens.length === 1 &&
    inv.icons.has(item) &&
    [...inv.sources.keys()].every((f) => /\.(html|css)$/.test(f))
  ) {
    const { m, p } = await propose(root, tokens[0], { question: "", url: "http://127.0.0.1/" });
    const map = p.map;
    if (
      !map.errors.length &&
      !map.gaps.length &&
      !map.unowned.length &&
      !map.counts.red &&
      map.counts.yellow
    ) {
      if (m.source !== inv.source || m.project !== inv.project) throw Error("Asset drift");
      m.asset = item;
      m.assetSnapshot = await assetSnapshot(inv);
      m.assetDigest = digest(inv.icons.get(item));
      proposal = { m, p: { ...p, id: digest([m.project, m]), files: [], blocks: [] }, asset: true };
    }
  }
  if (!proposal && !findings.blockers.length) {
    findings.action = "investigate";
    findings.reason = "incomplete-static-matrix";
    findings.blockers.push(findings.reason);
  }
  const labels = {
    retain: "保留",
    investigate: "待查",
    merge: "核对重复项，暂不合并",
    migrate: "迁移前保留",
    trial: proposal ? "可申请试删" : "待查",
  };
  return {
    proposal,
    observation: {
      tool: "assets",
      status: proposal || findings.action === "retain" ? "static" : "partial",
      message: "资产建议 " + labels[findings.action] + (proposal ? "，仅可请求隔离试删。" : "，保留原文件。"),
      counts: {
        matches: matches.length,
        trial: proposal ? 1 : 0,
        risks: findings.risks?.length ?? 0,
        references: findings.references?.length ?? findings.usages?.length ?? 0,
        duplicates: findings.duplicates.length,
        affected: findings.affected.length,
      },
      evidence: [findings],
      omitted: 0,
    },
  };
}
