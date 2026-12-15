# O5.5 · irise-web Button 分项验收

2026-12-15，按 [PRD 发布条件](PRD.md#button-试点与发布条件) 判定。O5.5 的交付物是验收结论，未通过项继续跟踪。

| 对象 | 结论 | 证据及边界 |
| --- | --- | --- |
| Govern UI 调查与隔离迁移 | OC1–OC5 在限定范围通过 | [OC1–OC4](agent-acceptance.md#oc1oc4) 和 [OC5](agent-acceptance.md#o4-隔离迁移与恢复) 有样本。此次重跑组件测试 16/16、OC4 浏览器对照通过。OC5 沿用历史版本隔离演练，未对已迁移的源码重复写入。OC6 增量门禁尚未验证，完整工具口径为 5/6。 |
| Dashboard 首批 | 已测样本通过，页面未全签收 | [O5.3](agent-acceptance.md#o53-dashboard-首批迁移) 和 [O5.4](agent-acceptance.md#o54-其余消费者迁移) 保留历史实景。本轮输入框添加 16/20 个适用状态通过，4 个禁用态未触达。登录态和页面完整场景清单仍有缺口。 |
| 全项目 Button | **未通过** | 有明确的组件外样式声明。另有适用性未决的同名实现、原生控件和未解析路径。标准复用率与全量场景通过率均未知。 |

## 版本和计数

Govern UI `6b0276e` 加本地改动。irise-web `codex/dashboard-token-governance`，HEAD `74b10da0c`，0 暂存、57 已跟踪文件有修改、1 个未跟踪文档。只读复扫前后 Git 状态清单相同。指定 `packages/components/src/components/Button.tsx#Button`，仓库根范围，报告指纹 `cede97c3798875bf50d200cc91118a1c` 与 O5.4 相同。扫描 4,905 个文件。依赖、构建、隐藏路径、符号链接和按规则排除的测试及夹具不在范围内，仍含示例及 tooling 子树。

| PRD 条件 | 本轮实数 | 判定 |
| --- | --- | --- |
| 标准定义和所有者各 1 | [标准](button-standard-draft.md)指定 1 个定义、1 个文件所有者。扫描发现 3 个同名来源，选中 1 个，报告状态 candidate | 规范已指定，项目唯一性未证实。页面仍在定义内部样式。 |
| 未授权覆盖 0 | 367 处共享 JSX 中 183 处命中至少一条 C02 或 C03，100 处关联选择器、109 处关联调用侧属性，交集 26 处。圆角静态预测 15 处覆盖、352 处未知 | 未通过。15 处需逐条判断，不能据此认定 15 个生效冲突。下表列出已核实的声明。 |
| 重复标准实现 0 | 另 2 个来源有 146 处调用，rrt-app 18、tooling 128 | 两者职责及治理边界未签定。不能合并为同一来源，也不能直接算重复。 |
| 废弃引用 0 | 0/367 直接引用 pill、mediaPill、canvasPill 或 floating。5 个动态尺寸已追到分支，未见旧值 | 仅共享 JSX 范围通过。atomic 显式出现 204/367，仍属兼容路径，不计作已废弃。 |
| 未登记变体 0 | 从 Button 源码读取 20 个 variant、31 个 size、16 个 placement。各轴显式静态值未命中定义数分别为 0/320、0/281、0/26 | 5 个动态 variant、5 个动态 size、2 个动态 placement 另查，已知分支均有源码定义。源码存在不代表设计登记完成。C07 仍有 17 对待判定，另需审查 spread。 |
| 未解决来源 0 | 513 处已识别同名 JSX 有来源。共享调用 28/367 无静态页面候选，其中 15 处是组件示例。43/367 含动态类、动态样式或 spread | 未闭合。扫描器全仓记录 6,147 条缺口，含 45 条未解析导入、10 条动态导入、1,008 条未解析 JSX。标签恰为 Button 的未解析 JSX 为 0，不能排除别名和动态路径。 |
| 标准复用率 100% | 已解析同名 JSX 中 367/513 指向指定来源。另有 616 个原生候选，其中 315 个在 tooling 下 | 适用且合规的调用数未知，全部适用调用数未知。此比例仅描述来源分布。原生候选和样式函数可能相交，禁止直接相加。 |
| 必验场景通过率 100% | 本轮限定矩阵 48/52，通过 48、失败 0、未验 4 | 全项目分子和分母未闭合。测试、截图和 JSX 调用点不可相加。 |

## 仍在组件外定义的样式

[35 个原始候选](button-radius-review.csv)已逐一核对，逐一检查 367 处共享 JSX，未发现直接写在 className 中的圆角工具类。下列间接来源解释了为什么仍不能签收。位置均相对 irise-web，声明存在与浏览器实际胜出分开判断。

| 路径与行号 | 证据 | 处置 |
| --- | --- | --- |
| apps/official/app/components/landingpage/OfficialWaitlistDialog.tsx 93、482、503、514，同目录 landingpage.css 1129 | 1 个常量携带 rounded-full，3 个主操作引用。CSS 又声明 999px !important 及颜色 | 已违反所有权，优先清理两条路径。待复验欢迎、下一步及完成态。 |
| apps/canvas/src/artist-demo/artist-demo.css 25、64、128 | 9 处调用涉及 7px、8px 或 6px 声明，包含邀请区祖先规则、积分提示和操作按钮 | 已确认组件外声明。重叠规则、断点和实际胜出值待实景核实。 |
| apps/canvas/src/index.css 820、896、959 | 2 处候选，导航 hover 和工具栏分组选择器。TopBar/index.tsx 862 还通过父级覆盖子按钮边框、底色及阴影 | 分开验证浮动工具栏、移动壳与 portal。匹配条件不成立的选择器应排除。 |
| apps/canvas/src/product-acceptance/ProductAcceptance.tsx 335 | 1 处演练按钮的 demo-plan-button 对应 24px。gate.ts 限定 mock、本地主机和指定查询参数 | 单列演练入口，不推断访客订阅页也有该问题。 |
| apps/canvas/src/components/connectors/GitHubExportDialog.tsx 1779 | 直接调用 buttonVariants 给链接传入 rounded-lg、高度及内边距，位于 367 处 JSX 之外 | 明确的调用侧声明。补查同类函数用法，包括 MembershipPlanCards.tsx 353、364，不能按链接数重复计数。 |

## 本轮浏览器矩阵

复用 localhost 3000，Chromium，访客数据，减少动画。三条路径分别设置本地浅深主题并核验根元素，视口 1440×900 和 390×900。每个控件检查默认、悬停、按下、键盘焦点、禁用、加载共六态。通过条件包括实际状态成立、控件在视口内、圆角 8px 和键盘焦点环。对 Add 与 Pricing 另查悬停和按下计算色。按下后移开再释放，未提交表单。

| 路径及控件 | 绿 | 黄 | 红 | 白 | 依据 |
| --- | ---: | ---: | ---: | ---: | --- |
| /dashboard?dashboardPreview=1 · Add | 16 | 4 | 0 | 4 | CommonChatInput.tsx 2286–2297 传入 disabled，当前预览未触发。没有传入加载状态。 |
| /dashboard/skills · Pricing | 16 | 0 | 0 | 8 | MembershipPricingButton.tsx 19–24 无禁用或加载输入。另验证设置菜单打开与 Escape 关闭。 |
| /subscribe · Monthly | 16 | 0 | 0 | 8 | SubscribePage.tsx 3668 的周期选项无禁用或加载输入。另用 Enter 切换年付与月付，核对 aria-pressed。 |

仅本矩阵覆盖率为 48/(48+4+0) = 92.3%，白色 20 项有调用依据。绿色 48 项均通过所列断言。Add 和 Pricing 的悬停、按下分别为浅色黑色 7%、10%，深色白色 12%、16%。Monthly 是分段选择，不套用 Ghost 颜色。未验证完整键盘路径、所有组合的视觉对比、真实上传、支付、登录态 Editor、Settings 或边界断点，不能据此给全项目分配四档总数。

## 后续执行

1. 对官网弹窗、Artist、GitHub 导出链接先保留基线，再按共享规格迁移并实测。复核工具栏 CSS、剩余属性候选和动态样式。已知问题不得仅靠录入基线视为解决。
2. 逐项决定 tooling、rrt-app、演练页及原生控件适用性。补齐正式契约、调用链和状态路径，再计算复用率。
3. O6.1 可并行开发增量检查。OC6 未通过前不启用目标仓库阻断。保留 O5.4 记录的存量回归失败。

本地证据位于本次工作目录 O5/signoff。Button.json 为原始报告，sites.csv 为逐调用清单，radius.csv 为 15 处候选的 24 条关联，matrix.csv 关联状态与截图。私有源码、完整报告和截图不纳入 Govern UI 仓库。
