import { checklist } from "./coverage.mjs";
import { observe, validateProbe } from "./probe.mjs";
const states = new Set(Object.values(checklist).flat());
const filled = (v) => typeof v === "string" && v.trim() && v.length <= 300 && !/[\x00-\x1f\x7f-\x9f]/.test(v);
const requireValid = (ok) => {
  if (!ok) throw Error("Invalid page scenario");
};

// A manifest can request checks. It cannot supply verdicts or browser receipts.
export function pagePlan(page, manifest, impact) {
  if (manifest?.token !== undefined) requireValid(impact && impact.token === manifest.token);
  requireValid(
    page &&
      manifest?.entry === page.entry &&
      Array.isArray(manifest.cases) &&
      manifest.cases.length > 0 &&
      manifest.cases.length <= 64,
  );
  const ids = new Set(),
    conditions = new Set();
  return manifest.cases.map((r) => {
    requireValid(
      states.has(r.state) &&
        filled(r.id) &&
        !ids.has(r.id) &&
        !["status", "evidence", "key", "tokenProbe", "token"].some((k) => Object.hasOwn(r, k)),
    );
    ids.add(r.id);
    if (r.na === true) {
      requireValid(
        Object.keys(r).every((k) => ["state", "id", "basis", "na"].includes(k)) &&
          filled(r.basis) &&
          r.basis.trim().length >= 6 &&
          !/pending|unknown|blocked|not found|未查|未知|未检查|受阻|未找到|无结果|未搜索|无权限|无法登录|没有权限|没找到|无法访问|未验证|待查|暂无/i.test(
            r.basis,
          ),
      );
      requireValid(
        !page.checklist.find((c) => c.state === r.state).count &&
          manifest.cases.filter((c) => c.state === r.state).length === 1,
      );
      return { id: r.id, state: r.state, basis: r.basis, na: true };
    }
    requireValid(
      !r.na &&
        [
          r.url,
          r.selector,
          r.role,
          r.roleSelector,
          r.data,
          r.dataSelector,
          r.assertVisible,
          r.result,
          r.locale,
          r.expected,
        ].every(filled),
    );
    requireValid(
      Array.isArray(r.steps) &&
        r.steps.length <= 20 &&
        r.steps.every((s) => filled(s.selector) && filled(s.action)),
    );
    if (["role", "success", "failure", "retry", "confirm", "drag", "context-menu"].includes(r.state))
      requireValid(r.steps.length > 0);
    if (r.state === "context-menu") requireValid(r.steps.some((s) => s.action === "rightClick"));
    if (r.state === "active") requireValid(r.press === true);
    if (r.state === "drag") requireValid(r.steps.some((s) => s.action === "drag" && filled(s.to)));
    let tokenProbe;
    if (manifest.token !== undefined || r.tokenPath !== undefined) {
      const path = impact?.paths.find((p) => p.id === r.tokenPath);
      requireValid(path && path.page === page.entry && path.property === r.property);
      const ref = impact.references.find((x) => x.id === path.ref);
      // A perturbation at the element proves a direct CSS binding only.
      // An alias inherited from a different ancestor needs separate evidence.
      requireValid(
        ref &&
          ref.name === manifest.token &&
          (ref.selector || ref.inline) &&
          ref.value.replace(/\s/g, "") === "var(" + manifest.token + ")" &&
          ref.modes.includes(r.theme) &&
          (ref.state === "default" || ref.state === r.state),
      );
      tokenProbe = {
        name: manifest.token,
        path: path.id,
        selector: ref.selector,
        inline: !!ref.inline,
        revision: impact.revision,
        tag: path.control.tag,
        domId: path.control.domId,
      };
    }
    const condition = JSON.stringify([
      r.tokenPath,
      r.state,
      r.selector,
      r.role,
      r.data,
      r.theme,
      r.locale,
      r.motion ?? "no-preference",
      r.viewport?.width,
      r.viewport?.height,
    ]);
    requireValid(!conditions.has(condition));
    conditions.add(condition);
    const row = {
      ...r,
      tokenProbe,
      status: "yellow",
      variant: r.id,
      design: page.entry,
      key: [page.entry, page.revision, r.id],
    };
    const url = validateProbe(row, true);
    requireValid(url.port !== "8899");
    const literal = page.routes.map((r) => r.path).filter((p) => p.startsWith("/") && !/[:*$]/.test(p));
    if (literal.length === page.routes.length && literal.length) requireValid(literal.includes(url.pathname));
    return row;
  });
}
export async function verifyPage(page, plan, signal) {
  const rows = plan.filter((r) => !r.na);
  const observations = rows.length
    ? await observe({ source: page.revision }, rows, false, { pageChecks: true, signal })
    : new Map();
  const checklist = page.checklist.flatMap((item) => {
    const cases = plan.filter((r) => r.state === item.state);
    if (!cases.length) return [item];
    return cases.map((r) => {
      if (r.na) return { ...item, status: "white", detail: r.id + " · 依据 " + r.basis };
      const hit = observations.get(r.id);
      const steps = r.steps.map((s) => s.action + " " + s.selector + (s.to ? " → " + s.to : "")).join(" → ");
      const detail = [
        r.id,
        hit?.previous ? "操作前 " + hit.previous.slice(0, 100).replace(/[\x00-\x1f\x7f-\x9f]/g, " ") : "",
        r.role,
        r.data,
        r.theme,
        r.locale,
        r.motion ?? "no-preference",
        r.viewport.width + "×" + r.viewport.height,
        r.url,
        steps,
        r.selector,
        r.tokenProbe &&
          r.tokenProbe.name +
            " · " +
            r.tokenPath +
            " · " +
            (hit?.linked ? "变量生效" : hit ? "声明匹配但未生效，可能被覆盖" : "缺少绑定证据"),
        hit
          ? r.result + " · " + r.property + " " + hit.computed + " · 截图摘要 " + hit.image
          : "未核实角色、数据、结果或样式",
      ]
        .filter(Boolean)
        .join(" · ");
      return { ...item, status: hit && hit.linked !== false ? "green" : item.status, detail };
    });
  });
  return { revision: page.revision, checklist, observations };
}
