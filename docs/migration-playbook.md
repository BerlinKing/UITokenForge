# 大型前端仓设计系统迁移实战 Playbook

面向 React + Tailwind CSS（单仓或 Monorepo）的渐进式设计系统迁移剧本。基于多模块、数千 UI 文件、数十个 PR 并行落地的工程实践提炼，所有路径与示例均已脱敏，可直接配合 `UITokenForge` CLI / Skill 照抄落地。

核心原则：**保守静态证据 + 零误报红线 + 分阶段渐进门禁 + 双主题人工实景验收**。

---

## 一、9 阶段标准迁移剧本（P0 → P8）

```mermaid
flowchart LR
  P0["P0 基线勘察"] --> P1["P1 原子+隔离层"]
  P1 --> P2["P2 独立 v2 入口"]
  P2 --> P3["P3 样板间试点"]
  P3 --> P4["P4 自动化红线门禁"]
  P4 --> P5["P5 分域并行横扫"]
  P5 --> P6["P6 清退 v1/compat + 退场黑名单"]
  P6 --> P7["P7 拔除冻结 CSS + 单测收口"]
  P7 --> P8["P8 增量 CI 长期守线"]
```

### P0 · 基线勘察（只读零写入）
- **目标**：摸清全仓模块边界、Token 来源、历史样式表、脆弱源码单测与死 CSS 候选，不改一行产品代码。
- **关键命令**：
  ```bash
  node scripts/govern.mjs map . --json > /tmp/product-map.json
  node scripts/govern.mjs sweep init . --out governance/
  node scripts/govern.mjs dead-css . --json > /tmp/dead-css.json
  ```
- **验收**：确认 `governance/spec.json` 中的 `modules`、`tokenDefinitionFiles`、`tailwindConfigFiles` 与 `suggestedScopedDomains`；记录 `map` 报告中标出的 `fragile-source-test` 清单。

### P1 · 原子 Token 层 + 兼容隔离层
- **目标**：建立唯一的语义 Token 真相源（`:root` + `.dark`）与原始色阶 `primitives`，老变量集中收口到显式 `compat.css` / `legacyTokens` 映射，禁止在业务代码中直接消费原语。
- **关键命令**：
  ```bash
  node scripts/govern.mjs verify-contract . --spec governance/spec.json
  ```
- **验收**：`canonicalTokens` 与 `tokenDefinitionFiles` 双向 0 漂移；所有 `requireDark: true` Token 在 `.dark` 下覆盖完整。

### P2 · 独立 v2 组件入口与契约固化
- **目标**：在新入口导出标准化基础组件（如 `@acme/ui`），将组件外部覆写边界写入 `spec.json` 的 `components` 段（禁用外部 `className`/`style` 与 `{...rest}` 透传，仅开放受控 `layoutClassName`），同步维护机器可读契约 `design-system.json`。
- **关键命令**：
  ```bash
  node scripts/govern.mjs verify-contract . --spec governance/spec.json
  ```
- **验收**：组件入口实际导出与 `design-system.json` 完全一致。

### P3 · 样板间试点（1 个核心页面 / 1 个共享控件）
- **目标**：选 1 个高代表性页面跑通「Token 替换 → 标准组件接入 → 浅/深双主题目视与计算样式验收 → 沉淀首个 `ratchet.json` 基线」。
- **验收**：试点模块在 `sweep` 中清零并锁定为 `[CLEAN]`；验证团队熟悉回执格式与过渡态 `gaps` 登记流程。

### P4 · 自动化红线门禁上线（先试跑再强制）
- **目标**：在 PR CI 上线第一批零误报硬门禁，防止新代码一边迁移一边继续制造债：
  - `verify-contract`（契约防漂移）
  - `sweep check --baseline governance/ratchet.json`（模块只减不增 + 禁新增 `P0`）
  - 冻结巨型遗留样式表：在 `spec.json` 配置 `frozenStylesheets`（锁定 `allowedImporters`、`maxLines`、`forbidNewControlSelectors`）。
- **验收**：连续多个 PR 试跑 0 误报后切换为必填 Check。

### P5 · 分域并行横扫（配双主题人工验收节点）
- **目标**：按 `modules` 切分独立 PR 并行推进；每个模块执行「`T0` 确定性批量替换 → `T1` 模式聚类确认 → `T2` 语义决策入 `registry.json` → 缺失能力走合规过渡 `gaps`」。
- **关键命令**：
  ```bash
  node scripts/govern.mjs sweep . --spec governance/spec.json --registry governance/registry.json --scope apps/dashboard
  node scripts/govern.mjs sweep fix . --spec governance/spec.json --registry governance/registry.json --scope apps/dashboard --tiers T0
  node scripts/govern.mjs sweep verify-cascade apps/dashboard/src/Layout.tsx --cwd .
  ```
- **人工验收节点**：每完成 1 个业务域，必须在**浅色 + 深色**双主题下验收关键交互状态（默认、悬浮、聚焦、禁用、弹窗/浮层），再运行 `sweep accept` 锁死该模块为 `0`。

### P6 · 清退 v1 / `compat.css` 并锁定退场黑名单
- **目标**：确认全仓消费归零后，删除旧变量与兼容层，并立即将旧变量/旧类名写入 `spec.json` 的 `retiredTokens: [...]`。
- **防回流机制**：一旦进入 `retiredTokens`，老分支 rebase 带回任何已退场变量（无论在源码、CSS 还是 Tailwind 配置中）都会触发**不可豁免的 `P0`（`token.retired-resurrection`）**。

### P7 · 拔除冻结 CSS 与历史单测收口
- **目标**：
  1. 逐个移除 `frozenStylesheets[].allowedImporters` 中的引用；`sweep` 会在引用移除后提示 `stylesheet.frozen-stale-allowlist`（`T0`），推动白名单单调缩减直至 `[]`，最终删除遗留样式表。
  2. 运行 `govern.mjs dead-css .` 复核零引用选择器与孤立 `@keyframes`（带动态拼接风险的 `needs-review` 人工确认后再处理）。
  3. 将 `fragile-source-test` 预警命中的源码正则测试重构为行为测试，并利用 `govern.mjs sweep gaps .` 回流替换已补齐的标准组件。

### P8 · 增量 CI 长期守线
- **目标**：接入 [ojo-governance-pr-gate.yml](../examples/ci/ojo-governance-pr-gate.yml)，在每个 PR 上自动运行契约同步、增量影响检查、棘轮基线与燃尽报告输出，进入零新增债务的稳态维护。

---

## 二、Tailwind 3 迁移 4 大隐性陷阱速查表

> 传统 CSS 迁 Tailwind 3 时，TypeScript、ESLint、单测、色值门禁全绿，仍可能因 Tailwind 3 输出顺序与特异性产生严重视觉回归。可用 `govern.mjs sweep verify-cascade <file>` 做静态 + 真实编译顺序校验。

| # | 陷阱 | 规则 ID & 等级 | 错误写法（触发回归） | 正确写法（安全通过） | 根因说明 |
|---|---|---|---|---|---|
| 1 | 宽屏 `@container` 被窄屏反杀 / `@container` 与 `@media` 混用 | `tailwind.container-media-order-inversion` (`P0`) | `[@container_x_(min-width:768px)]:[--cols:2] [@container_x_(min-width:1440px)]:[--cols:4]` 或 `md:grid-cols-2 [@container_x_(min-width:1440px)]:grid-cols-4` | `[@container_x_(min-width:768px)_and_(max-width:1439.98px)]:[--cols:2] [@container_x_(min-width:1440px)]:[--cols:4]` | Tailwind 3 任意变体按字典序/扫描序输出（`'1440px' < '768px'`），导致窄断点排在宽断点后面将其覆盖 |
| 2 | 任意属性简写重置长属性 | `tailwind.shorthand-resets-longhand` (`P0`) | `after:[mask:linear-gradient(#fff_0_0)_content-box,linear-gradient(#fff_0_0)] after:[mask-composite:exclude]`、`[background:...] [background-size:cover]`、`[animation:...] [animation-delay:200ms]`、`[border:...] [border-color:...]` | 全量拆为独立长属性：`after:[mask-image:...] after:[mask-clip:content-box,border-box] after:[mask-origin:content-box,border-box] after:[mask-composite:exclude]` | 编译后简写若晚于长属性输出，会把 `mask-composite` / `background-size` / `animation-delay` 静默重置为初始值 |
| 3 | 后代选择器伪类泄漏到父容器 | `tailwind.descendant-pseudo-leak` (`T0`) | `[&_.child]:hover:opacity-100`、`[&_.item]:focus-within:underline`、`[&>button]:active:scale-95` | 绑定子元素写 `[&_.child:hover]:opacity-100`；若确需悬浮父容器控制子元素，显式写 `hover:[&_.child]:opacity-100` | `[&_.child]:hover:` 编译为 `&:hover .child`，鼠标悬停父容器任意区域就会误触发子元素态 |
| 4 | 内联 CSS 变量覆盖失败 | `tailwind.inline-var-shadowing` (`T1`) | `<div style={{ '--card-gap': '12px' }} className="md:[--card-gap:24px]" />` | 加重要标记 `md:![--card-gap:24px]`，或将默认值从 `style` 迁入基础类 `[--card-gap:12px] md:[--card-gap:24px]` | 内联 `style` 特异性高于普通类，非 `!important` 的任意变量类会被静默屏蔽 |

---

## 三、决策树：何时开二级域（`scopedDomains`）vs 何时走 `gaps` 过渡

```mermaid
flowchart TD
  Start["遇到全局标准体系无法直接覆盖的 UI 需求"] --> Q1{"是否属于长期独立视觉域？<br/>如商业化定价、会员权益、品牌营销特区"}
  Q1 -- "是" --> Q2{"是否有独立语义前缀与明确目录边界？"}
  Q2 -- "是" --> SD["配置 spec.json -> scopedDomains<br/>要求双主题完整 + 反向禁跨界泄漏"]
  Q2 -- "否" --> Clarify["先收口目录边界与命名规范，再开二级域"]
  Q1 -- "否（属于常规产品 UI）" --> Q3{"是否因为组件库尚未提供该标准组件/能力？"}
  Q3 -- "是" --> Gap["登记 registry.json -> gaps[] 合规过渡态<br/>采用 nearest-component 或 atomic-token-local<br/>仍必须遵守色值/双主题/焦点/禁魔改红线"]
  Q3 -- "否" --> Q4{"是否属于装饰插画、数据可视化或用户生成色？"}
  Q4 -- "是" --> Exc["登记 registry.json -> exceptions[]<br/>写明 paths、values、reason 与复核条件"]
  Q4 -- "否" --> Fix["使用全局 canonicalTokens 与标准组件修复"]
```

| 维度 | `scopedDomains`（二级业务域） | `gaps`（合规过渡态） | `exceptions`（永久/特例豁免） |
|---|---|---|---|
| **典型场景** | 商业化金色徽章（`--commerce-*`）、营销落地页（`--marketing-*`） | 组件库暂缺 `DateRangePicker` / `TreeSelect`，业务先用原子 Token 局部拼装 | 地图/图表色板、品牌插画、用户自定义画布色 |
| **生命周期** | 长期存在，随业务域维护 | **有明确终点**：组件库补齐后通过 `sweep gaps` 一键拉出清单回流替换 | 长期保留，需定期复审 |
| **红线约束** | 必须满足双主题（缺 `.dark` 报 `P0`），严禁泄漏到域外（报 `T0`） | **绝不豁免红线**：禁硬编码色值、禁魔改标准组件、必须满足双主题与焦点安全 | 仅豁免匹配 `paths + ruleIds + values` 的指定规则 |
| **统计口径** | 独立汇总于 `governance.scopedDomains` | 独立汇总于 `report.gaps`，**不计入 `completed`，也不计入 `exceptions`** | 汇总于 `suppressedByRegistry` |

---

## 四、源码正则测试改行为测试对照示例

`map` 与 `batch draft` 会自动扫描测试目录，将同时读取原始样式文件（`readFileSync` / `?raw`）并断言 CSS 文件名、类名或 Token 文本的测试标为 **`fragile-source-test`**。这类测试会在样式重构或 Tailwind 迁移时大量误报阻断，建议在 P7 收口前改造为行为或计算样式测试：

### 改造前（脆弱的源码正则测试 — 会触发 `fragile-source-test`）

```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("Theme styles", () => {
  it("defines primary button class and legacy token", () => {
    const css = readFileSync("src/styles/theme.css", "utf8");
    expect(css).toMatch(/\.legacy-btn-primary/);
    expect(css).toContain("--bg-primary");
  });
});
```

### 改造后（稳定的行为 / 语义可访问性测试）

```tsx
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SaveActionBar } from "../SaveActionBar";

describe("SaveActionBar", () => {
  it("renders an accessible primary action and invokes onSave", async () => {
    const onSave = vi.fn();
    render(<SaveActionBar onSave={onSave} />);

    const button = screen.getByRole("button", { name: /save/i });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
```

> 若确实需要验证某个主题 Token 生效，应优先使用 **契约守卫（`verify-contract`）** 校验 Token 定义存在性，并用 **双主题浏览器实景/计算样式校验** 验证最终渲染结果，而非在单元测试里正则匹配源码字符串。
