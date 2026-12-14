import { execFileSync } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { discoverProject } from "./sweep/init.mjs";
import { validateSpec } from "./sweep/schema.mjs";
import { traceColor } from "./trace-color.mjs";

function capability(input, evidence, failure, stop, reads = []) {
  return { input, evidence, reads, writes: [], failure, stop };
}

export const capabilities = {
  trace: capability("TSX/JSX 调用点和属性", "元素、声明、覆盖顺序和主题绑定", "无法唯一定位时保留缺口", "解释颜色来源后结束", ["scope", "direct CSS imports"]),
  diagnose: capability("页面或模块", "按影响排序的发现、证据和建议", "无截图时仅做静态诊断", "回答诊断后结束"),
  changes: capability("Git 基准和范围", "新增、历史问题和未覆盖项", "无有效基准时停止比较", "不修复、不更新基线", ["Git revision"]),
  migrate: capability("范围和规范", "按根因分组的变更预览", "缺少有效规范时先核验来源", "预览后等待独立写入授权", ["spec candidate"]),
  establish: capability("项目或模块目录", "可编辑规范草案和使用说明", "未发现惯例时注明证据不足", "确认规范后结束，不迁移", ["directory", "CSS"]),
  optimize: capability("设计意图和锁定项", "同状态前后预览与方向取舍", "缺实景时仅提供示意", "预览后等待方向确认"),
  design: capability("目标、参考和约束", "标明提案的样式样本", "没有参考时说明设计假设", "不推断项目使用位置"),
  icons: capability("图标范围", "保留、合并候选和待核实清单", "动态或公共引用不明时保留", "不删除资产"),
  brands: capability("品牌范围", "共享边界及品牌差异表", "发布边界不清时分开记录", "跨品牌统一前等待确认"),
  regression: capability("历史基线与范围", "新增、复发、解决和不可比较项", "基线不兼容时停止比较", "不接受新基线"),
};

const routes = {
  trace: ["单点问题从调用处追踪", "定位元素和属性", "比较局部选择器和主题变量", "必要时检查计算样式"],
  diagnose: ["先判断问题所在层级", "定位页面和可见状态", "核对样式来源和截图", "按影响排序"],
  changes: ["增量检查需要可复现的比较对象", "核对比较基准", "检查暂存、未暂存和未跟踪差异", "追踪共享依赖并区分历史问题"],
  migrate: ["迁移须以确认规范为依据", "核验规范来源、主题绑定和历史决定", "局部 Sweep 并检查反例", "按根因预览影响与回退范围"],
  establish: ["从项目事实提炼规范", "核实目录候选与实际路由和共享定义", "对照主题惯例与语义冲突", "分开列出观察与建议"],
  optimize: ["用户希望改变视觉效果", "固定锁定项、代表页和状态", "诊断视觉层级", "隔离试验背景与描边"],
  design: ["从零提出样式方向", "明确目标和参考", "按约束制作可预览的样本"],
  icons: ["判断资产是否仍在使用", "核查静态、动态引用和公共导出", "检查构建和运行时证据"],
  brands: ["品牌之间可能有独立约束", "区分共享定义与品牌覆盖", "核实独立发布范围"],
  regression: ["退化判断需要同范围证据", "校验基线、规则、范围与决定", "复扫可比较问题"],
};

function normalize(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected task object");
  const task = {
    scope: ".", constraints: [], authorization: [], delivery: "summary",
    mode: ["design", "optimize"].includes(input.goal) ? "optimize" : "standardize",
    ...input,
  };
  const fields = ["goal", "scope", "intent", "mode", "delivery", "constraints", "authorization", "readOnly"];
  const extra = { trace: ["line", "property"], changes: ["base"], migrate: ["spec"] };
  if (typeof task.goal !== "string" || !Object.hasOwn(routes, task.goal)) throw new Error("Unknown goal");
  for (const key of Object.keys(task)) {
    if (![...fields, ...(extra[task.goal] ?? [])].includes(key)) throw new Error(`Unsupported task field: ${key}`);
  }
  for (const key of ["scope", "base", "spec", "intent"]) {
    if (key in task && (typeof task[key] !== "string" || !task[key].trim() || task[key].includes("\0"))) throw new Error(`Invalid ${key}`);
  }
  if (!["standardize", "optimize", "mixed"].includes(task.mode) ||
      !["summary", "json"].includes(task.delivery) ||
      ("readOnly" in task && typeof task.readOnly !== "boolean") ||
      !Array.isArray(task.constraints) || !task.constraints.every(s => typeof s === "string") ||
      !Array.isArray(task.authorization) || !task.authorization.every(a => ["source", "config", "decision", "baseline"].includes(a))) {
    throw new Error("Invalid mode, delivery, constraints or authorization");
  }
  if (task.goal === "trace") {
    task.property ??= "color";
    if (!["color", "background-color", "border-color"].includes(task.property) ||
        !Number.isSafeInteger(task.line) || task.line < 1 || !/\.[jt]sx$/i.test(task.scope)) {
      throw new Error("trace requires a JSX/TSX scope, positive line and supported color property");
    }
  }
  return task;
}

async function inside(root, relative) {
  if (path.isAbsolute(relative)) throw new Error("Expected project-relative path");
  const file = path.resolve(root, relative);
  function check(candidate) {
    const rel = path.relative(root, candidate);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error("Outside project");
  }
  check(file);
  check(await realpath(file));
  return file;
}

export function resolveBase(root, base) {
  const git = (...args) => execFileSync("git", ["--no-optional-locks", "rev-parse", ...args], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_DIR: undefined, GIT_WORK_TREE: undefined },
  }).trim();
  try {
    if (git("--is-inside-work-tree") !== "true") return null;
    return git("--verify", "--end-of-options", `${base}^{commit}`);
  } catch {
    return null;
  }
}

export async function planTask(repository, input, { checkRead } = {}) {
  const task = normalize(input);
  const root = await realpath(repository);
  if (!(await stat(root)).isDirectory()) throw new Error("Expected project directory");
  const scope = await inside(root, task.scope);
  const { goal } = task;
  const [reason, ...investigation] = routes[goal];
  const { evidence: expected, stop, failure } = capabilities[goal];
  const plan = {
    schema: "governui.plan/1", task, readOnly: true, status: "planned", reason, investigation,
    expected, stop, conclusion: reason, location: task.scope, impact: "仅规划指定范围，消费者待核实",
    evidence: [], limitations: ["未进行运行时或视觉验证"],
  };
  if (goal === "trace") {
    const read = async file => {
      const abs = await inside(root, file);
      if (checkRead) await checkRead(abs);
      if (!(await stat(abs)).isFile()) throw new Error("Expected regular file");
      return readFile(abs, "utf8");
    };
    return { ...plan, ...await traceColor(task, read) };
  }
  if (goal === "changes") {
    const base = task.base ?? "HEAD";
    const commit = resolveBase(root, base);
    plan.comparison = { base, commit, target: "工作区（含暂存、未暂存和未跟踪文件）" };
    if (!commit) {
      plan.status = "blocked";
      plan.conclusion = `无法解析 Git 基准 ${base}，${failure}`;
      plan.stop = failure;
      plan.investigation.splice(1);
    } else {
      plan.evidence.push({ base, commit });
      plan.conclusion = `拟比较 ${base} (${commit}) 与${plan.comparison.target}`;
    }
    plan.limitations.push("未扫描差异，不能判定新增问题");
  }
  if (goal === "establish") {
    if (!(await stat(scope)).isDirectory()) throw new Error("establish requires a directory");
    const { profile, spec } = await discoverProject(scope, { inventoryOnly: true });
    plan.evidence.push({ modules: spec.modules.map(m => m.name), themes: profile.themes.mechanisms, files: profile.tokenDefinitionFiles });
    plan.conclusion = `发现 ${profile.moduleCount} 个目录候选、${profile.detectedCanonicalColorTokens} 个颜色变量候选`;
    plan.limitations.push("未核实路由、适配器或规范，候选不能直接采纳");
  }
  if (goal === "migrate") {
    const file = task.spec ?? "spec.json";
    let valid = false;
    let issue = "无法读取项目内规范";
    try {
      if (!file.endsWith(".json")) throw new Error("Expected JSON");
      const abs = await inside(root, file);
      if ((await stat(abs)).isFile()) {
        const text = await readFile(abs, "utf8");
        issue = "规范格式无效或版本不兼容";
        valid = validateSpec(JSON.parse(text)).valid;
      }
    } catch (error) {
      if (error.code === "ENOENT") issue = "未找到规范文件";
    }
    plan.evidence.push({ file, valid, confirmed: false });
    if (!valid) {
      plan.status = "blocked";
      plan.investigation.splice(1);
      plan.expected = "规范缺口与核验建议";
      plan.conclusion = `${file} ${issue}`;
      plan.stop = failure;
    } else {
      plan.conclusion = "发现格式有效的规范候选，须核验确认记录与适用范围";
    }
    plan.limitations.push("未应用规则或执行迁移");
  }
  return plan;
}

export function formatPlan(p) {
  return [
    `结论（${p.status}） ${p.conclusion}`, `位置 ${p.location}`, `影响 ${p.impact}`,
    `只读 · ${p.task.mode} · ${p.reason}`, ...[p.task.intent, ...p.task.constraints].filter(Boolean),
    ...p.evidence.map(e => e.description ?? JSON.stringify(e)),
    `调查路径 ${p.investigation.join(" → ")}`, `预期交付 ${p.expected}`, `停止点 ${p.stop}`,
    `局限 ${p.limitations.join("，")}`,
  ].join("\n");
}
