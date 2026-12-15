import { realpath, lstat } from "node:fs/promises";
import path from "node:path";
import { compareOccurrences } from "./baseline.mjs";
import { generatedAt, readJson, sha } from "./utils.mjs";

const schema = "governui.component-baseline/1";
const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
const hash = (value) => sha(canonical(value), 64);
const fatal = /^(parse|parse-failed|unreadable-or-oversize|package-metadata|missing-owned-style|.+-limit)$/;

export async function componentProject(root) {
  const dir = await realpath(root);
  const file = path.join(dir, "package.json");
  try {
    if (!(await lstat(file)).isFile()) throw Error("Invalid manifest");
    const { name } = await readJson(file);
    if (typeof name === "string" && name.trim()) return hash(["package", name]);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  return hash(["local", dir]);
}

// Only direct, unconditional consumer declarations under an explicit root
// ownership claim can block. A selector match alone cannot prove cascade.
function confirmed(site, b, contract) {
  return (
    b.rules.includes("C03") &&
    !b.selector &&
    !b.classProp &&
    !b.variable &&
    !b.condition &&
    b.branch == null &&
    !b.conditions?.length &&
    !site.chain.length &&
    !site.dynamic.some((k) => ["spread", "dynamic-class", "dynamic-style"].includes(k)) &&
    site.props.asChild !== "true" &&
    site.props.asChild !== "?" &&
    contract.states.includes(b.state) &&
    !/\[&|^group-|^peer-/.test(b.value) &&
    contract.claims.some((c) => c.part === b.part && c.owner === contract.id && c.owned.includes(b.property))
  );
}

export function componentSnapshot(report, project) {
  if (!report.contract || report.status !== "declared" || !report.selected)
    throw Error("Component check needs one declared owner and a valid contract");
  const failures = report.gaps.filter((g) => fatal.test(g.reason));
  if (failures.length) throw Error("Incomplete component scan: " + failures[0].reason);
  const identity = {
    project,
    scope: report.scope,
    component: report.selected.id,
    contract: report.contract.id,
  };
  const policy = hash(report.contract);
  const findings = [],
    review = [];
  for (const site of report.sites) {
    if (site.target !== report.selected.id) continue;
    for (const b of site.bindings) {
      const { file, owner, props, chain } = site;
      const {
        part,
        property,
        state,
        mode,
        conditions,
        selector,
        value,
        variable,
        branch,
        important,
        inline,
      } = b;
      const context = {
        classProp: b.classProp,
        file,
        owner,
        props,
        chain,
        part,
        property,
        state,
        mode,
        conditions,
        selector,
        value,
        variable,
        branch,
        important,
        inline,
        conditional: b.condition != null,
        declaration: b.file,
      };
      const item = {
        classProp: b.classProp,
        fingerprint: hash([identity, policy, context]),
        file,
        line: site.line,
        owner,
        part,
        property,
        state,
        declaration: b.file,
        sourceLine: b.line,
        value,
        rules: b.rules,
      };
      if (confirmed(site, b, report.contract)) findings.push(item);
      else review.push(item);
    }
  }
  for (const issue of report.findings) {
    if (issue.rules.some((rule) => ["C01", "C04", "C05", "C07"].includes(rule))) review.push(issue);
  }
  const baseline = { schema, identity, policy, version: report.version, acceptedAt: generatedAt(), findings };
  return {
    baseline: { ...baseline, checksum: hash(baseline) },
    review,
    gaps: [...new Map(report.gaps.map((g) => [canonical(g), g])).values()],
  };
}

// A refresh can retire resolved debt, never accept additions or exceptions.
export function pruneBaseline(current, previous) {
  const { unchanged } = compareComponents(current, previous);
  const { checksum, ...body } = current.baseline;
  body.findings = unchanged;
  return { ...body, checksum: hash(body) };
}

function checkExceptions(list, baseline, now) {
  const exceptions = new Map();
  if (!Array.isArray(list)) throw Error("Expected exception list");
  for (const x of list) {
    if (
      !x ||
      typeof x.fingerprint !== "string" ||
      typeof x.expiresAt !== "string" ||
      !/^[0-9a-f]{64}$/.test(x.fingerprint) ||
      exceptions.has(x.fingerprint) ||
      !Number.isSafeInteger(x.count) ||
      x.count < 1 ||
      ![x.reason, x.approvedBy, x.reviewWhen].every((v) => typeof v === "string" && v.trim()) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(x.expiresAt) ||
      !Number.isFinite(Date.parse(x.expiresAt)) ||
      new Date(x.expiresAt).toISOString() !== x.expiresAt.replace("Z", ".000Z") ||
      x.policy !== baseline.policy ||
      x.project !== baseline.identity.project
    )
      throw Error("Invalid or mismatched component exception");
    exceptions.set(x.fingerprint, { ...x, expired: Date.parse(x.expiresAt) <= now, used: 0 });
  }
  return exceptions;
}

export function compareComponents(current, previous, exceptions = [], now = Date.now()) {
  const { baseline, review, gaps } = current;
  if (previous?.schema !== schema || !Array.isArray(previous.findings))
    throw Error("Invalid component baseline");
  const { checksum, ...body } = previous;
  if (hash(body) !== checksum || hash(previous.identity) !== hash(baseline.identity))
    throw Error("Corrupt or mismatched component baseline");
  if (previous.policy !== baseline.policy)
    throw Error("Contract changed: review consumers and renew baseline");
  const grants = checkExceptions(exceptions, baseline, now);
  const { unchanged, added, stale } = compareOccurrences(baseline.findings, previous.findings);
  const blocked = [],
    exempt = [];
  for (const item of added) {
    const grant = grants.get(item.fingerprint);
    if (grant && !grant.expired && grant.used < grant.count) {
      grant.used++;
      exempt.push(item);
    } else blocked.push(item);
  }
  return {
    schema: "governui.component-check/1",
    identity: baseline.identity,
    policy: baseline.policy,
    version: baseline.version,
    baselineVersion: previous.version,
    status: blocked.length ? "violations" : review.length || gaps.length ? "review" : "clean",
    unchanged,
    new: added,
    stale,
    review,
    gaps,
    blocked,
    exempt,
    exceptions: [...grants.values()],
  };
}

export function formatCheck(result) {
  const { unchanged, new: added, stale, blocked, exempt, review, gaps, exceptions } = result;
  return [
    `存量 ${unchanged.length}，新增 ${added.length}，消除 ${stale.length}，例外 ${exempt.length}，新增未豁免 ${blocked.length}`,
    `待核实 ${review.length}，扫描缺口 ${gaps.length}，过期例外 ${exceptions.filter((x) => x.expired).length}`,
    ...blocked.map((x) => `${x.file}:${x.line} ${x.part} ${x.property} ${x.fingerprint}`),
  ].join("\n");
}
